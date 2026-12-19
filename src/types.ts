import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

export interface HttpDownstreamTargetConfig {
  id: string;
  transportType: 'http';
  url: string;
}

/**
 * Union kept extensible so future transports (e.g. stdio) can be added cleanly.
 */
export type DownstreamTargetConfig = HttpDownstreamTargetConfig;

export type TargetsMode = 'static' | 'dynamic';

export interface TargetRuntimeStatus {
  id: string;
  transportType: 'http';
  url: string;
  connected: boolean;
  lastError?: string;
}

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  description?: string;
  scopes?: string[];
}

export interface OAuthAuthConfig {
  tokenPath: string;
  tokenTtlSeconds: number;
  issuer?: string;
  signingSecret?: string;
  requiredScopes?: string[];
  clients: OAuthClientConfig[];
}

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
  stateless: boolean;
  routeParamName: string;
  routeParamDescription: string;
  allowedHosts?: string[];
  timeoutMs: number;
  eagerConnect: boolean;
  targetsFile?: string;
  targets: DownstreamTargetConfig[];
  auth?: OAuthAuthConfig;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
