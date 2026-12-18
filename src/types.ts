import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

export type HttpTransportPreference = 'auto' | 'streamable-http' | 'sse';

export interface HttpDownstreamTargetConfig {
  id: string;
  transportType: 'http';
  url: string;
  httpTransport: HttpTransportPreference;
}

/**
 * Union kept extensible so future transports (e.g. stdio) can be added cleanly.
 */
export type DownstreamTargetConfig = HttpDownstreamTargetConfig;

export interface DownstreamClient {
  readonly id: string;
  isClosed(): boolean;
  listTools(timeoutMs?: number): Promise<Tool[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<CallToolResult>;
  close(): Promise<void>;
}

export interface ProxyConfig {
  host: string;
  port: number;
  mcpPath: string;
  ssePath: string;
  messagesPath: string;
  enableSse: boolean;
  stateless: boolean;
  routeParamName: string;
  routeParamDescription: string;
  allowedHosts?: string[];
  timeoutMs: number;
  eagerConnect: boolean;
  targets: DownstreamTargetConfig[];
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
