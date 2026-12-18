import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CompatibilityCallToolResultSchema,
  ErrorCode,
  McpError,
  type CallToolResult,
  type Tool
} from '@modelcontextprotocol/sdk/types.js';
import type { DownstreamClient, HttpDownstreamTargetConfig } from '../types.js';

const CLIENT_INFO = {
  name: 'mcp-route-proxy-client',
  version: '0.1.0'
};

function normalizeCallToolResult(
  raw: Awaited<ReturnType<Client['callTool']>>
): CallToolResult {
  if ('content' in raw && Array.isArray(raw.content)) {
    return raw as CallToolResult;
  }
  const legacyText =
    'toolResult' in raw
      ? typeof raw.toolResult === 'string'
        ? raw.toolResult
        : JSON.stringify(raw.toolResult)
      : JSON.stringify(raw);

  return {
    content: [{ type: 'text', text: legacyText }]
  };
}

class HttpDownstreamClientImpl implements DownstreamClient {
  readonly id: string;
  private readonly client: Client;
  private readonly transport: Transport;
  private closed = false;

  constructor(
    id: string,
    client: Client,
    transport: Transport
  ) {
    this.id = id;
    this.client = client;
    this.transport = transport;

    const prevOnClose = this.client.onclose;
    this.client.onclose = () => {
      this.closed = true;
      prevOnClose?.();
    };

    const prevOnError = this.client.onerror;
    this.client.onerror = (error) => {
      if (error instanceof StreamableHTTPError && error.code === 404) {
        // Close stale client immediately so the router establishes a clean session on next call.
        void this.close();
      }
      prevOnError?.(error);
    };
  }

  isClosed(): boolean {
    return this.closed;
  }

  async listTools(timeoutMs?: number): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;

    do {
      const result = await this.client.listTools(
        cursor ? { cursor } : undefined,
        timeoutMs ? { timeout: timeoutMs } : undefined
      );
      tools.push(...result.tools);
      cursor = result.nextCursor;
    } while (cursor);

    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<CallToolResult> {
    const result = await this.client.callTool(
      { name, arguments: args },
      CompatibilityCallToolResultSchema,
      timeoutMs ? { timeout: timeoutMs } : undefined
    );
    return normalizeCallToolResult(result);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await Promise.allSettled([this.client.close(), this.transport.close()]);
  }
}

export async function connectHttpDownstream(
  target: HttpDownstreamTargetConfig,
  timeoutMs: number
): Promise<DownstreamClient> {
  const client = new Client(CLIENT_INFO);
  const url = new URL(target.url);
  const transport = new StreamableHTTPClientTransport(url);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const connectPromise = client.connect(transport, { timeout: timeoutMs });
  // Prevent unhandled rejection if timeoutPromise wins the race and connectPromise settles later.
  connectPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new McpError(
          ErrorCode.RequestTimeout,
          `Connection to "${target.id}" timed out after ${timeoutMs}ms`
        )
      );
    }, timeoutMs);
  });

  try {
    await Promise.race([connectPromise, timeoutPromise]);
    return new HttpDownstreamClientImpl(target.id, client, transport);
  } catch (error) {
    await Promise.allSettled([client.close(), transport.close()]);
    throw error;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
