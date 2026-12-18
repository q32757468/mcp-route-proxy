import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError, ErrorCode, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { connectHttpDownstream } from './downstream/http-client.js';
import {
  extractAndStripRouteParam,
  injectRouteParam,
  RouteParamConflictError
} from './schema.js';
import type {
  DownstreamClient,
  DownstreamTargetConfig,
  Logger,
  ProxyConfig
} from './types.js';

export type DownstreamConnector = (
  target: DownstreamTargetConfig,
  timeoutMs: number
) => Promise<DownstreamClient>;

function defaultConnector(
  target: DownstreamTargetConfig,
  timeoutMs: number
): Promise<DownstreamClient> {
  switch (target.transportType) {
    case 'http':
      return connectHttpDownstream(target, timeoutMs);
  }
}

function isSessionExpiredOrClosedError(error: unknown): boolean {
  if (error instanceof StreamableHTTPError && error.code === 404) {
    return true;
  }
  if (error instanceof SseError && error.code === 404) {
    return true;
  }
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) {
    return true;
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes('not connected') ||
      msg.includes('connection closed') ||
      msg.includes('session not found') ||
      msg.includes('(http 404)')
    );
  }
  return false;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class TargetRouter {
  private readonly targets = new Map<string, DownstreamTargetConfig>();
  private readonly knownIds: ReadonlySet<string>;
  private readonly clients = new Map<string, DownstreamClient>();
  private readonly inFlightConnects = new Map<string, Promise<DownstreamClient>>();
  private cachedTools: Tool[] | null = null;
  private inFlightToolsFetch: Promise<Tool[]> | null = null;

  private readonly routeParamName: string;
  private readonly routeParamDescription: string;
  private readonly timeoutMs: number;
  private readonly eagerConnect: boolean;
  private readonly logger: Logger;
  private readonly connector: DownstreamConnector;
  private closed = false;

  constructor(
    config: Pick<
      ProxyConfig,
      'targets' | 'routeParamName' | 'routeParamDescription' | 'timeoutMs' | 'eagerConnect'
    >,
    logger: Logger,
    connector: DownstreamConnector = defaultConnector
  ) {
    for (const target of config.targets) {
      this.targets.set(target.id, target);
    }
    this.knownIds = new Set(this.targets.keys());
    this.routeParamName = config.routeParamName;
    this.routeParamDescription = config.routeParamDescription;
    this.timeoutMs = config.timeoutMs;
    this.eagerConnect = config.eagerConnect;
    this.logger = logger;
    this.connector = connector;
  }

  get targetIds(): string[] {
    return Array.from(this.targets.keys());
  }

  async initialize(): Promise<void> {
    if (this.eagerConnect) {
      const results = await Promise.allSettled(
        this.targetIds.map((id) => this.getOrConnectClient(id))
      );
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          this.logger.warn(
            `Downstream "${this.targetIds[idx]}" failed to connect eagerly: ${formatError(result.reason)}`
          );
        }
      });
    }

    try {
      await this.getInjectedTools();
    } catch (error) {
      if (error instanceof RouteParamConflictError) {
        throw error;
      }
      this.logger.warn(
        `Could not preload tool schema from downstream targets on startup (will retry lazily on tools/list): ${formatError(error)}`
      );
    }
  }

  async getInjectedTools(): Promise<Tool[]> {
    if (this.closed) {
      throw new Error('Router is closed');
    }
    if (this.cachedTools !== null) {
      return this.cachedTools;
    }
    if (this.inFlightToolsFetch) {
      return this.inFlightToolsFetch;
    }

    this.inFlightToolsFetch = this.fetchAndCacheTools().finally(() => {
      this.inFlightToolsFetch = null;
    });
    return this.inFlightToolsFetch;
  }

  private async fetchAndCacheTools(): Promise<Tool[]> {
    const errors: string[] = [];

    for (const id of this.targetIds) {
      let client: DownstreamClient;
      try {
        client = await this.getOrConnectClient(id);
      } catch (error) {
        errors.push(`${id}: ${formatError(error)}`);
        continue;
      }

      let rawTools: Tool[];
      try {
        rawTools = await client.listTools(this.timeoutMs);
      } catch (error) {
        await this.evictClient(id, client);
        errors.push(`${id}: ${formatError(error)}`);
        continue;
      }

      const injected = injectRouteParam(
        rawTools,
        this.routeParamName,
        this.routeParamDescription
      );
      this.cachedTools = injected;
      this.logger.info(
        `Loaded ${injected.length} tool(s) from downstream target "${id}" (injected required "${this.routeParamName}").`
      );
      return injected;
    }

    throw new Error(
      `No downstream target is available to fetch tool definitions (${errors.join('; ')})`
    );
  }

  async routeToolCall(toolName: string, rawArgs: unknown): Promise<CallToolResult> {
    const extracted = extractAndStripRouteParam(
      rawArgs,
      this.routeParamName,
      this.knownIds
    );
    if (!extracted.ok) {
      return extracted.errorResult;
    }

    const { instanceId, forwardArgs } = extracted;

    let client: DownstreamClient;
    try {
      client = await this.getOrConnectClient(instanceId);
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Failed to connect to downstream instance "${instanceId}": ${formatError(error)}`
          }
        ]
      };
    }

    try {
      return await client.callTool(toolName, forwardArgs, this.timeoutMs);
    } catch (error) {
      if (client.isClosed() || isSessionExpiredOrClosedError(error)) {
        await this.evictClient(instanceId, client);
        try {
          const freshClient = await this.getOrConnectClient(instanceId);
          return await freshClient.callTool(toolName, forwardArgs, this.timeoutMs);
        } catch (retryError) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Tool "${toolName}" failed on instance "${instanceId}" after reconnect: ${formatError(retryError)}`
              }
            ]
          };
        }
      }

      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Tool "${toolName}" failed on instance "${instanceId}": ${formatError(error)}`
          }
        ]
      };
    }
  }

  private async getOrConnectClient(id: string): Promise<DownstreamClient> {
    if (this.closed) {
      throw new Error('Router is closed');
    }

    const existing = this.clients.get(id);
    if (existing && !existing.isClosed()) {
      return existing;
    }
    if (existing) {
      this.clients.delete(id);
    }

    const pending = this.inFlightConnects.get(id);
    if (pending) {
      return pending;
    }

    const target = this.targets.get(id);
    if (!target) {
      throw new Error(`Unknown downstream target "${id}"`);
    }

    const connectPromise = this.connector(target, this.timeoutMs)
      .then((client) => {
        if (this.closed) {
          void client.close();
          throw new Error('Router closed during connection');
        }
        this.clients.set(id, client);
        return client;
      })
      .finally(() => {
        this.inFlightConnects.delete(id);
      });

    this.inFlightConnects.set(id, connectPromise);
    return connectPromise;
  }

  private async evictClient(id: string, client: DownstreamClient): Promise<void> {
    if (this.clients.get(id) === client) {
      this.clients.delete(id);
    }
    await client.close().catch(() => {});
  }

  async close(): Promise<void> {
    this.closed = true;
    const toClose = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.allSettled(toClose.map((client) => client.close()));
  }
}
