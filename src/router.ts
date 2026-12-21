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
  ProxyConfig,
  TargetRuntimeStatus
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
  private readonly knownIds = new Set<string>();
  private readonly clients = new Map<string, DownstreamClient>();
  private readonly inFlightConnects = new Map<string, Promise<DownstreamClient>>();
  private readonly lastErrors = new Map<string, string>();
  private cachedTools: Tool[] | null = null;
  private inFlightToolsFetch: Promise<Tool[]> | null = null;
  private toolsEpoch = 0;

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
      for (const existing of this.targets.values()) {
        if (existing.id !== target.id && existing.url === target.url) {
          throw new Error(
            `Duplicate target url "${target.url}" (already used by target "${existing.id}")`
          );
        }
      }
      this.targets.set(target.id, target);
      this.knownIds.add(target.id);
    }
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

  getTargetsConfig(): DownstreamTargetConfig[] {
    return Array.from(this.targets.values()).map((target) => ({ ...target }));
  }

  getTarget(id: string): TargetRuntimeStatus | undefined {
    const target = this.targets.get(id);
    if (!target) {
      return undefined;
    }
    const client = this.clients.get(id);
    const lastError = this.lastErrors.get(id);
    return {
      id: target.id,
      transportType: target.transportType,
      url: target.url,
      connected: Boolean(client && !client.isClosed()),
      ...(lastError !== undefined ? { lastError } : {})
    };
  }

  listTargets(): TargetRuntimeStatus[] {
    return this.targetIds
      .map((id) => this.getTarget(id))
      .filter((item): item is TargetRuntimeStatus => item !== undefined);
  }

  async initialize(): Promise<void> {
    if (this.targets.size === 0) {
      return;
    }

    if (this.eagerConnect) {
      const ids = this.targetIds;
      const results = await Promise.allSettled(
        ids.map((id) => this.getOrConnectClient(id))
      );
      results.forEach((result, idx) => {
        if (result.status === 'rejected') {
          this.logger.warn(
            `Downstream "${ids[idx]}" failed to connect eagerly: ${formatError(result.reason)}`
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
    return this.getInjectedToolsInternal(true);
  }

  private async getInjectedToolsInternal(allowEpochRetry: boolean): Promise<Tool[]> {
    if (this.closed) {
      throw new Error('Router is closed');
    }
    if (this.targets.size === 0) {
      return [];
    }
    if (this.cachedTools !== null) {
      return this.cachedTools;
    }
    if (this.inFlightToolsFetch) {
      return this.inFlightToolsFetch;
    }

    const expectedEpoch = this.toolsEpoch;
    let fetchPromise!: Promise<Tool[]>;
    fetchPromise = this.fetchAndCacheTools(
      expectedEpoch,
      allowEpochRetry,
      () => fetchPromise
    ).finally(() => {
      if (this.inFlightToolsFetch === fetchPromise) {
        this.inFlightToolsFetch = null;
      }
    });
    this.inFlightToolsFetch = fetchPromise;
    return fetchPromise;
  }

  private async fetchAndCacheTools(
    expectedEpoch: number,
    allowEpochRetry: boolean,
    getSelfPromise: () => Promise<Tool[]>
  ): Promise<Tool[]> {
    const ids = this.targetIds;
    if (ids.length === 0) {
      return [];
    }

    const errors: string[] = [];

    for (const id of ids) {
      const targetAtAttempt = this.targets.get(id);
      if (!targetAtAttempt) {
        continue;
      }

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
        if (this.targets.get(id) === targetAtAttempt) {
          this.lastErrors.set(id, formatError(error));
        }
        await this.evictClient(id, client);
        errors.push(`${id}: ${formatError(error)}`);
        continue;
      }

      if (this.targets.get(id) === targetAtAttempt) {
        this.lastErrors.delete(id);
      }

      const injected = injectRouteParam(
        rawTools,
        this.routeParamName,
        this.routeParamDescription
      );
      if (
        this.targets.get(id) === targetAtAttempt &&
        this.targets.size > 0 &&
        this.cachedTools === null
      ) {
        this.cachedTools = injected;
      }
      this.logger.info(
        `Loaded ${injected.length} tool(s) from downstream target "${id}" (injected required "${this.routeParamName}").`
      );
      return injected;
    }

    if (this.targets.size === 0) {
      return [];
    }
    if (this.cachedTools !== null) {
      return this.cachedTools;
    }
    if (allowEpochRetry && this.toolsEpoch !== expectedEpoch) {
      if (this.inFlightToolsFetch === getSelfPromise()) {
        this.inFlightToolsFetch = null;
      }
      return this.getInjectedToolsInternal(false);
    }

    throw new Error(
      `No downstream target is available to fetch tool definitions (${errors.join('; ')})`
    );
  }

  async upsertTarget(
    target: DownstreamTargetConfig,
    options: { replaceUrlConflict?: boolean } = {}
  ): Promise<{
    action: 'created' | 'unchanged' | 'updated';
    toolsAvailabilityChanged: boolean;
    replacedIds?: string[];
  }> {
    if (this.closed) {
      throw new Error('Router is closed');
    }

    const prevCount = this.targets.size;
    const existing = this.targets.get(target.id);
    if (
      existing &&
      existing.transportType === target.transportType &&
      existing.url === target.url
    ) {
      return {
        action: 'unchanged',
        toolsAvailabilityChanged: false
      };
    }

    const urlConflicts: DownstreamTargetConfig[] = [];
    for (const other of this.targets.values()) {
      if (other.id !== target.id && other.url === target.url) {
        if (!options.replaceUrlConflict) {
          throw new Error(
            `Duplicate target url "${target.url}" (already used by target "${other.id}")`
          );
        }
        urlConflicts.push(other);
      }
    }

    const clientsToEvict: Array<{ id: string; client: DownstreamClient }> = [];
    const replacedIds: string[] = [];
    for (const conflict of urlConflicts) {
      replacedIds.push(conflict.id);
      this.targets.delete(conflict.id);
      this.knownIds.delete(conflict.id);
      this.lastErrors.delete(conflict.id);
      this.inFlightConnects.delete(conflict.id);
      const conflictClient = this.clients.get(conflict.id);
      if (conflictClient) {
        clientsToEvict.push({ id: conflict.id, client: conflictClient });
      }
    }

    this.targets.set(target.id, target);
    this.knownIds.add(target.id);
    this.lastErrors.delete(target.id);
    this.inFlightConnects.delete(target.id);

    const oldClient = this.clients.get(target.id);
    if (oldClient) {
      clientsToEvict.push({ id: target.id, client: oldClient });
    }

    if (this.cachedTools === null) {
      this.toolsEpoch += 1;
      this.inFlightToolsFetch = null;
    }

    if (clientsToEvict.length > 0) {
      await Promise.all(
        clientsToEvict.map(({ id, client }) => this.evictClient(id, client))
      );
    }

    return {
      action: existing ? 'updated' : 'created',
      toolsAvailabilityChanged: prevCount === 0,
      ...(replacedIds.length > 0 ? { replacedIds } : {})
    };
  }

  async removeTarget(id: string): Promise<{
    removed: boolean;
    toolsAvailabilityChanged: boolean;
  }> {
    if (this.closed) {
      throw new Error('Router is closed');
    }

    const existing = this.targets.get(id);
    if (!existing) {
      return {
        removed: false,
        toolsAvailabilityChanged: false
      };
    }

    this.targets.delete(id);
    this.knownIds.delete(id);
    this.lastErrors.delete(id);
    this.inFlightConnects.delete(id);

    const oldClient = this.clients.get(id);
    if (oldClient) {
      await this.evictClient(id, oldClient);
    }

    let toolsAvailabilityChanged = false;
    if (this.targets.size === 0) {
      this.toolsEpoch += 1;
      this.cachedTools = null;
      this.inFlightToolsFetch = null;
      toolsAvailabilityChanged = true;
    } else if (this.cachedTools === null) {
      this.toolsEpoch += 1;
      this.inFlightToolsFetch = null;
    }

    return {
      removed: true,
      toolsAvailabilityChanged
    };
  }

  async reconnectTarget(id: string): Promise<TargetRuntimeStatus> {
    if (this.closed) {
      throw new Error('Router is closed');
    }

    const target = this.targets.get(id);
    if (!target) {
      throw new Error(`Unknown downstream target "${id}"`);
    }

    this.inFlightConnects.delete(id);
    this.lastErrors.delete(id);
    const oldClient = this.clients.get(id);
    if (oldClient) {
      await this.evictClient(id, oldClient);
    }

    const client = await this.getOrConnectClient(id);
    try {
      const rawTools = await client.listTools(this.timeoutMs);
      if (this.targets.get(id) === target) {
        this.lastErrors.delete(id);
        if (this.cachedTools === null && this.targets.size > 0) {
          this.cachedTools = injectRouteParam(
            rawTools,
            this.routeParamName,
            this.routeParamDescription
          );
        }
      }
    } catch (error) {
      if (this.targets.get(id) === target) {
        this.lastErrors.set(id, formatError(error));
      }
      await this.evictClient(id, client);
      throw error;
    }

    const status = this.getTarget(id);
    if (!status) {
      throw new Error(`Downstream target "${id}" was removed during reconnect`);
    }
    return status;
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
    const targetAtCall = this.targets.get(instanceId);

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
      const result = await client.callTool(toolName, forwardArgs, this.timeoutMs);
      if (this.targets.get(instanceId) === targetAtCall) {
        this.lastErrors.delete(instanceId);
      }
      return result;
    } catch (error) {
      if (
        (client.isClosed() || isSessionExpiredOrClosedError(error)) &&
        this.targets.get(instanceId) === targetAtCall
      ) {
        await this.evictClient(instanceId, client);
        try {
          const freshClient = await this.getOrConnectClient(instanceId);
          const retryResult = await freshClient.callTool(
            toolName,
            forwardArgs,
            this.timeoutMs
          );
          if (this.targets.get(instanceId) === targetAtCall) {
            this.lastErrors.delete(instanceId);
          }
          return retryResult;
        } catch (retryError) {
          if (this.targets.get(instanceId) === targetAtCall) {
            this.lastErrors.set(instanceId, formatError(retryError));
          }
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

      if (this.targets.get(instanceId) === targetAtCall) {
        this.lastErrors.set(instanceId, formatError(error));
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

    const target = this.targets.get(id);
    if (!target) {
      throw new Error(`Unknown downstream target "${id}"`);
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

    const connectPromise = this.connector(target, this.timeoutMs)
      .then(
        (client) => {
          if (this.closed || this.targets.get(id) !== target) {
            void client.close().catch(() => {});
            throw new Error(
              this.closed
                ? 'Router closed during connection'
                : `Downstream target "${id}" was removed or updated during connection`
            );
          }
          this.lastErrors.delete(id);
          this.clients.set(id, client);
          return client;
        },
        (error) => {
          if (!this.closed && this.targets.get(id) === target) {
            this.lastErrors.set(id, formatError(error));
          }
          throw error;
        }
      )
      .finally(() => {
        if (this.inFlightConnects.get(id) === connectPromise) {
          this.inFlightConnects.delete(id);
        }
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
    this.inFlightConnects.clear();
    this.lastErrors.clear();
    const toClose = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.allSettled(toClose.map((client) => client.close()));
  }
}
