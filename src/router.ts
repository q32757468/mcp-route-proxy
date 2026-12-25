import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError, ErrorCode, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { connectHttpDownstream } from './downstream/http-client.js';
import {
  canonicalizeJson,
  extractAndStripRouteParam,
  mergeToolsAcrossTargets,
  RouteParamConflictError,
  validateNoRouteParamConflict,
  type TargetToolSnapshot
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

export interface ProbedTarget {
  client: DownstreamClient;
  tools: Tool[];
}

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

const TRANSPORT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT'
]);

function isTransportDisconnectedError(error: unknown): boolean {
  if (error instanceof McpError) {
    return error.code === ErrorCode.ConnectionClosed;
  }
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && TRANSPORT_ERROR_CODES.has(code)) {
      return true;
    }
    const cause = (error as { cause?: unknown }).cause;
    if (cause && typeof cause === 'object') {
      const causeCode = (cause as { code?: unknown }).code;
      if (typeof causeCode === 'string' && TRANSPORT_ERROR_CODES.has(causeCode)) {
        return true;
      }
    }
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    return (
      msg.includes('fetch failed') ||
      msg.includes('econnrefused') ||
      msg.includes('econnreset') ||
      msg.includes('socket hang up')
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
  private readonly targetTools = new Map<string, Tool[]>();
  private readonly targetEpochs = new Map<string, number>();
  private cachedTools: Tool[] | null = null;
  private cachedToolsSignature = '[]';
  private inFlightToolsFetch: Promise<Tool[]> | null = null;
  private toolsEpoch = 0;

  private readonly routeParamName: string;
  private readonly routeParamDescription: string;
  private readonly timeoutMs: number;
  private readonly logger: Logger;
  private readonly connector: DownstreamConnector;
  private closed = false;

  constructor(
    config: Pick<
      ProxyConfig,
      'targets' | 'routeParamName' | 'routeParamDescription' | 'timeoutMs'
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
    this.logger = logger;
    this.connector = connector;
  }

  get targetIds(): string[] {
    return Array.from(this.targets.keys());
  }

  getToolsSignature(): string {
    return this.cachedToolsSignature;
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

  /**
   * Probes a candidate downstream target without registering it or modifying router state.
   * Closes the underlying client if connection, listTools, or route param validation fails.
   */
  async probeTarget(target: DownstreamTargetConfig): Promise<ProbedTarget> {
    if (this.closed) {
      throw new Error('Router is closed');
    }

    const client = await this.connector(target, this.timeoutMs);
    try {
      if (this.closed) {
        throw new Error('Router closed during target probe');
      }
      const tools = await client.listTools(this.timeoutMs);
      if (this.closed) {
        throw new Error('Router closed during target probe');
      }
      validateNoRouteParamConflict(tools, this.routeParamName);
      return { client, tools };
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  async initialize(): Promise<void> {
    if (this.targets.size === 0) {
      this.recomputeMergedTools();
      return;
    }

    const ids = this.targetIds;
    const results = await Promise.allSettled(
      ids.map((id) => this.probeExistingTarget(id))
    );

    const errors: string[] = [];
    let conflictError: RouteParamConflictError | undefined;
    results.forEach((result, idx) => {
      if (result.status === 'rejected') {
        if (result.reason instanceof RouteParamConflictError && !conflictError) {
          conflictError = result.reason;
        }
        const message = formatError(result.reason);
        errors.push(`${ids[idx]}: ${message}`);
        this.logger.warn(
          `Downstream "${ids[idx]}" failed to probe on startup: ${message}`
        );
      }
    });

    if (conflictError) {
      throw conflictError;
    }

    this.recomputeMergedTools();
    if (this.targetTools.size === 0) {
      this.logger.warn(
        `Could not preload tool schema from downstream targets on startup (will retry lazily on tools/list): ${errors.join('; ')}`
      );
    } else {
      this.logger.info(
        `Merged ${this.cachedTools?.length ?? 0} tool(s) from ${this.targetTools.size}/${this.targets.size} probed target(s) (injected required "${this.routeParamName}").`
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

    const results = await Promise.allSettled(
      ids.map((id) => this.probeExistingTarget(id))
    );

    const errors: string[] = [];
    let conflictError: RouteParamConflictError | undefined;
    results.forEach((result, idx) => {
      if (result.status === 'rejected') {
        if (result.reason instanceof RouteParamConflictError && !conflictError) {
          conflictError = result.reason;
        }
        errors.push(`${ids[idx]}: ${formatError(result.reason)}`);
      }
    });

    if (conflictError) {
      throw conflictError;
    }

    if (this.targets.size === 0) {
      return [];
    }

    this.recomputeMergedTools();
    if (this.cachedTools !== null) {
      this.logger.info(
        `Merged ${this.cachedTools.length} tool(s) from ${this.targetTools.size}/${this.targets.size} probed target(s) (injected required "${this.routeParamName}").`
      );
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

  private bumpTargetEpoch(id: string): number {
    const next = (this.targetEpochs.get(id) ?? 0) + 1;
    this.targetEpochs.set(id, next);
    return next;
  }

  private async probeExistingTarget(id: string): Promise<void> {
    if (this.closed) {
      throw new Error('Router is closed');
    }

    const target = this.targets.get(id);
    if (!target) {
      throw new Error(`Unknown downstream target "${id}"`);
    }

    const expectedEpoch = this.targetEpochs.get(id) ?? 0;
    let probed: ProbedTarget;
    try {
      probed = await this.probeTarget(target);
    } catch (error) {
      if (
        !this.closed &&
        this.targets.get(id) === target &&
        (this.targetEpochs.get(id) ?? 0) === expectedEpoch
      ) {
        this.lastErrors.set(id, formatError(error));
      }
      throw error;
    }

    if (
      this.closed ||
      this.targets.get(id) !== target ||
      (this.targetEpochs.get(id) ?? 0) !== expectedEpoch
    ) {
      await probed.client.close().catch(() => {});
      throw new Error(
        this.closed
          ? 'Router closed during target probe'
          : `Downstream target "${id}" was removed or updated during probe`
      );
    }

    // Invalidate any stale in-flight connect and replace any superseded live client only after probe succeeds.
    this.inFlightConnects.delete(id);
    const prevClient = this.clients.get(id);
    this.clients.set(id, probed.client);
    this.lastErrors.delete(id);
    this.targetTools.set(id, probed.tools);
    if (prevClient && prevClient !== probed.client) {
      await prevClient.close().catch(() => {});
    }
  }

  private recomputeMergedTools(): boolean {
    const prevSignature = this.cachedToolsSignature;

    if (this.targets.size === 0) {
      this.cachedTools = [];
      this.cachedToolsSignature = '[]';
      return prevSignature !== this.cachedToolsSignature;
    }

    const snapshots: TargetToolSnapshot[] = [];
    for (const id of this.targets.keys()) {
      const tools = this.targetTools.get(id);
      if (tools !== undefined) {
        snapshots.push({ id, tools });
      }
    }

    if (snapshots.length === 0) {
      this.cachedTools = null;
      this.cachedToolsSignature = '[]';
      return prevSignature !== this.cachedToolsSignature;
    }

    const merged = mergeToolsAcrossTargets(
      snapshots,
      this.targetIds,
      this.routeParamName,
      this.routeParamDescription
    );
    const nextSignature = canonicalizeJson(merged);
    this.cachedTools = merged;
    this.cachedToolsSignature = nextSignature;
    return prevSignature !== nextSignature;
  }

  async upsertTarget(
    target: DownstreamTargetConfig,
    options: { replaceUrlConflict?: boolean; probed?: ProbedTarget } = {}
  ): Promise<{
    action: 'created' | 'unchanged' | 'updated';
    toolsAvailabilityChanged: boolean;
    replacedIds?: string[];
  }> {
    if (this.closed) {
      if (options.probed) {
        await options.probed.client.close().catch(() => {});
      }
      throw new Error('Router is closed');
    }

    if (options.probed) {
      try {
        validateNoRouteParamConflict(options.probed.tools, this.routeParamName);
      } catch (error) {
        await options.probed.client.close().catch(() => {});
        throw error;
      }
    }

    const prevCount = this.targets.size;
    const existing = this.targets.get(target.id);
    if (
      existing &&
      existing.transportType === target.transportType &&
      existing.url === target.url
    ) {
      if (options.probed) {
        await options.probed.client.close().catch(() => {});
      }
      return {
        action: 'unchanged',
        toolsAvailabilityChanged: false
      };
    }

    const urlConflicts: DownstreamTargetConfig[] = [];
    for (const other of this.targets.values()) {
      if (other.id !== target.id && other.url === target.url) {
        if (!options.replaceUrlConflict) {
          if (options.probed) {
            await options.probed.client.close().catch(() => {});
          }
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
      this.targetTools.delete(conflict.id);
      this.bumpTargetEpoch(conflict.id);
      const conflictClient = this.clients.get(conflict.id);
      if (conflictClient) {
        clientsToEvict.push({ id: conflict.id, client: conflictClient });
      }
    }

    this.targets.set(target.id, target);
    this.knownIds.add(target.id);
    this.lastErrors.delete(target.id);
    this.inFlightConnects.delete(target.id);
    this.bumpTargetEpoch(target.id);

    const oldClient = this.clients.get(target.id);
    if (oldClient && oldClient !== options.probed?.client) {
      clientsToEvict.push({ id: target.id, client: oldClient });
    }

    if (options.probed) {
      this.clients.set(target.id, options.probed.client);
      this.targetTools.set(target.id, options.probed.tools);
    } else {
      this.targetTools.delete(target.id);
    }

    const mergedChanged = this.recomputeMergedTools();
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
      toolsAvailabilityChanged:
        mergedChanged || (!options.probed && prevCount === 0),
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
    this.targetTools.delete(id);
    this.bumpTargetEpoch(id);

    const oldClient = this.clients.get(id);
    if (oldClient) {
      await this.evictClient(id, oldClient);
    }

    const mergedChanged = this.recomputeMergedTools();
    if (this.targets.size === 0 || this.cachedTools === null) {
      this.toolsEpoch += 1;
      this.inFlightToolsFetch = null;
    }

    return {
      removed: true,
      toolsAvailabilityChanged: mergedChanged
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
    this.bumpTargetEpoch(id);
    const oldClient = this.clients.get(id);
    if (oldClient) {
      await this.evictClient(id, oldClient);
    }

    await this.probeExistingTarget(id);
    this.recomputeMergedTools();

    const status = this.getTarget(id);
    if (!status) {
      throw new Error(`Downstream target "${id}" was removed during reconnect`);
    }
    return status;
  }

  private withSoftOwnershipHint(
    result: CallToolResult,
    toolName: string,
    instanceId: string
  ): CallToolResult {
    if (!result.isError) {
      return result;
    }

    const instanceTools = this.targetTools.get(instanceId);
    if (!instanceTools || instanceTools.some((tool) => tool.name === toolName)) {
      return result;
    }

    const availableIds: string[] = [];
    const unprobedIds: string[] = [];
    for (const id of this.targets.keys()) {
      const snapshot = this.targetTools.get(id);
      if (!snapshot) {
        unprobedIds.push(id);
        continue;
      }
      if (snapshot.some((tool) => tool.name === toolName)) {
        availableIds.push(id);
      }
    }

    if (availableIds.length === 0) {
      return result;
    }

    const unprobedSuffix =
      unprobedIds.length > 0 ? ` (Not yet probed: ${unprobedIds.join(', ')}.)` : '';
    const hint = `Hint: tool "${toolName}" is not listed on instance "${instanceId}". Known available instance(s): ${availableIds.join(', ')}.${unprobedSuffix}`;

    return {
      ...result,
      content: [...(result.content ?? []), { type: 'text', text: hint }]
    };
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
      return this.withSoftOwnershipHint(
        {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Failed to connect to downstream instance "${instanceId}": ${formatError(error)}`
            }
          ]
        },
        toolName,
        instanceId
      );
    }

    try {
      const result = await client.callTool(toolName, forwardArgs, this.timeoutMs);
      if (this.targets.get(instanceId) === targetAtCall) {
        this.lastErrors.delete(instanceId);
      }
      return this.withSoftOwnershipHint(result, toolName, instanceId);
    } catch (error) {
      if (
        (client.isClosed() || isSessionExpiredOrClosedError(error)) &&
        this.targets.get(instanceId) === targetAtCall
      ) {
        await this.evictClient(instanceId, client);
        let freshClient: DownstreamClient | undefined;
        try {
          freshClient = await this.getOrConnectClient(instanceId);
          const retryResult = await freshClient.callTool(
            toolName,
            forwardArgs,
            this.timeoutMs
          );
          if (this.targets.get(instanceId) === targetAtCall) {
            this.lastErrors.delete(instanceId);
          }
          return this.withSoftOwnershipHint(retryResult, toolName, instanceId);
        } catch (retryError) {
          if (this.targets.get(instanceId) === targetAtCall) {
            this.lastErrors.set(instanceId, formatError(retryError));
          }
          if (
            freshClient &&
            (freshClient.isClosed() ||
              isSessionExpiredOrClosedError(retryError) ||
              isTransportDisconnectedError(retryError))
          ) {
            await this.evictClient(instanceId, freshClient);
          }
          return this.withSoftOwnershipHint(
            {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: `Tool "${toolName}" failed on instance "${instanceId}" after reconnect: ${formatError(retryError)}`
                }
              ]
            },
            toolName,
            instanceId
          );
        }
      }

      if (this.targets.get(instanceId) === targetAtCall) {
        this.lastErrors.set(instanceId, formatError(error));
      }
      if (isTransportDisconnectedError(error)) {
        await this.evictClient(instanceId, client);
      }

      return this.withSoftOwnershipHint(
        {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Tool "${toolName}" failed on instance "${instanceId}": ${formatError(error)}`
            }
          ]
        },
        toolName,
        instanceId
      );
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
          if (
            this.closed ||
            this.targets.get(id) !== target ||
            this.inFlightConnects.get(id) !== connectPromise
          ) {
            void client.close().catch(() => {});
            throw new Error(
              this.closed
                ? 'Router closed during connection'
                : `Downstream target "${id}" was removed, replaced, or reconnected during connection`
            );
          }
          this.lastErrors.delete(id);
          this.clients.set(id, client);
          return client;
        },
        (error) => {
          if (
            !this.closed &&
            this.targets.get(id) === target &&
            this.inFlightConnects.get(id) === connectPromise
          ) {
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
    this.targetTools.clear();
    const toClose = Array.from(this.clients.values());
    this.clients.clear();
    await Promise.allSettled(toClose.map((client) => client.close()));
  }
}
