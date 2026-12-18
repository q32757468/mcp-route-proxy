import { parseArgs } from 'node:util';
import type {
  DownstreamTargetConfig,
  HttpTransportPreference,
  ProxyConfig
} from './types.js';

export const DEFAULT_PORT = 3100;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_MCP_PATH = '/mcp';
export const DEFAULT_SSE_PATH = '/sse';
export const DEFAULT_MESSAGES_PATH = '/messages';
export const DEFAULT_ROUTE_PARAM = 'mcp_instance_id';
export const DEFAULT_TIMEOUT_MS = 30_000;

const ROUTE_PARAM_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const TARGET_ID_REGEX = /^[^\s=]+$/;

export function getHelpText(): string {
  return `Usage: mcp-route-proxy [options]

Unified MCP proxy server that converges multiple homogeneous HTTP/SSE MCP instances
behind one fixed MCP URL and routes tool calls via an injected required parameter.

Options:
  -t, --target <id=url>        Downstream target mapping (repeatable; <id> cannot contain spaces or "=")
                               Optional prefix: sse+http(s)://... or streamable+http(s)://... (default: auto)
      --targets <json>         JSON object ({"id":"url"}) or array:
                               [{"id":"...","url":"...","transport":"auto|streamable-http|sse"}]
  -p, --port <number>          HTTP listen port (default: ${DEFAULT_PORT})
  -H, --host <host>            HTTP bind host (default: ${DEFAULT_HOST})
      --path <path>            Streamable HTTP endpoint path (default: ${DEFAULT_MCP_PATH})
      --sse-path <path>        Legacy SSE endpoint path (default: ${DEFAULT_SSE_PATH})
      --messages-path <path>   Legacy SSE POST messages path (default: ${DEFAULT_MESSAGES_PATH})
      --no-sse                 Disable legacy SSE transport endpoints
      --stateless              Run Streamable HTTP in stateless mode
      --param <name>           Injected required routing parameter name (default: ${DEFAULT_ROUTE_PARAM})
      --param-description <d>  Custom description for the injected routing parameter
      --allowed-hosts <csv>    Allowed Host header values (recommended when binding 0.0.0.0/::;
                               also overrides automatic localhost Host header validation)
      --timeout <ms>           Downstream connect/request timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
      --eager                  Connect to all downstream targets eagerly at startup (default: lazy)
  -h, --help                   Show this help message
  -v, --version                Show version

Endpoints (once listening):
  Streamable HTTP:             http://<host>:<port>${DEFAULT_MCP_PATH} (POST/GET/DELETE; override with --path)
  Legacy SSE:                  GET http://<host>:<port>${DEFAULT_SSE_PATH} + POST ${DEFAULT_MESSAGES_PATH} (omit with --no-sse)
  Health check:                GET http://<host>:<port>/health -> { status, routeParam, targets, streamableHttp, sse }

Notes for Agents & Operators:
  - Downstream targets must expose identical tool schemas over http:// or https:// (stdio not supported).
  - Tool definitions are fetched once from the first reachable target and cached (retried lazily if unavailable).
  - Every tool gains required string parameter <routeParam> (no enum); invalid/missing values return available IDs.
  - Exits non-zero on invalid CLI arguments or when --param collides with an existing tool parameter.

Examples:
  npx mcp-route-proxy -t prod=http://127.0.0.1:4001/mcp -t staging=http://127.0.0.1:4002/mcp
  npx mcp-route-proxy -p 3200 --param target_id -t a=sse+http://localhost:4001/sse -t b=http://localhost:4002/mcp
  npx mcp-route-proxy --targets '[{"id":"a","url":"http://127.0.0.1:4001/mcp","transport":"streamable-http"}]'
  npx mcp-route-proxy -H 0.0.0.0 --allowed-hosts localhost,host.docker.internal -t a=http://127.0.0.1:4001/mcp
`;
}

export class CliArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliArgumentError';
  }
}

export type CliParseOutcome =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'run'; config: ProxyConfig };

function normalizeUrlAndTransport(
  rawUrl: string,
  explicitTransport?: HttpTransportPreference
): { url: string; httpTransport: HttpTransportPreference } {
  let prefixTransport: HttpTransportPreference | undefined;
  let urlStr = rawUrl.trim();

  if (urlStr.startsWith('sse+')) {
    prefixTransport = 'sse';
    urlStr = urlStr.slice('sse+'.length);
  } else if (urlStr.startsWith('streamable+')) {
    prefixTransport = 'streamable-http';
    urlStr = urlStr.slice('streamable+'.length);
  } else if (urlStr.startsWith('http+http://') || urlStr.startsWith('http+https://')) {
    prefixTransport = 'streamable-http';
    urlStr = urlStr.slice('http+'.length);
  }

  if (
    explicitTransport &&
    explicitTransport !== 'auto' &&
    prefixTransport &&
    explicitTransport !== prefixTransport
  ) {
    throw new CliArgumentError(
      `Conflicting transport "${explicitTransport}" for URL "${rawUrl}"`
    );
  }

  const httpTransport: HttpTransportPreference =
    explicitTransport && explicitTransport !== 'auto'
      ? explicitTransport
      : (prefixTransport ?? explicitTransport ?? 'auto');

  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new CliArgumentError(`Invalid target URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliArgumentError(
      `Unsupported URL protocol "${parsed.protocol}" in "${rawUrl}". Only http:// and https:// are supported.`
    );
  }

  return {
    url: parsed.toString(),
    httpTransport
  };
}

export function parseTargetSpec(spec: string): DownstreamTargetConfig {
  const eqIndex = spec.indexOf('=');
  if (eqIndex <= 0) {
    throw new CliArgumentError(
      `Invalid --target "${spec}". Expected format: <id>=<url>`
    );
  }

  const id = spec.slice(0, eqIndex).trim();
  const rawUrl = spec.slice(eqIndex + 1).trim();

  if (!TARGET_ID_REGEX.test(id)) {
    throw new CliArgumentError(
      `Invalid target id "${id}" in "${spec}". IDs cannot contain whitespace or "=".`
    );
  }
  if (!rawUrl) {
    throw new CliArgumentError(`Missing URL for target "${id}"`);
  }

  const { url, httpTransport } = normalizeUrlAndTransport(rawUrl);
  return {
    id,
    transportType: 'http',
    url,
    httpTransport
  };
}

function parseTargetsJson(rawJson: string): DownstreamTargetConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new CliArgumentError(
      `Invalid --targets JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const results: DownstreamTargetConfig[] = [];

  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new CliArgumentError('Each item in --targets array must be an object.');
      }
      const record = entry as Record<string, unknown>;
      if (typeof record.id !== 'string' || typeof record.url !== 'string') {
        throw new CliArgumentError(
          'Each item in --targets array must have string "id" and "url" fields.'
        );
      }
      const id = record.id.trim();
      if (!TARGET_ID_REGEX.test(id)) {
        throw new CliArgumentError(`Invalid target id "${id}" in --targets`);
      }
      const transport = record.transport;
      if (
        transport !== undefined &&
        transport !== 'auto' &&
        transport !== 'streamable-http' &&
        transport !== 'sse'
      ) {
        throw new CliArgumentError(
          `Invalid transport "${String(transport)}" for target "${id}". Use "auto", "streamable-http", or "sse".`
        );
      }
      const normalized = normalizeUrlAndTransport(record.url, transport);
      results.push({
        id,
        transportType: 'http',
        url: normalized.url,
        httpTransport: normalized.httpTransport
      });
    }
    return results;
  }

  if (parsed && typeof parsed === 'object') {
    for (const [rawId, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
      const id = rawId.trim();
      if (!TARGET_ID_REGEX.test(id)) {
        throw new CliArgumentError(`Invalid target id "${id}" in --targets`);
      }
      if (typeof rawVal !== 'string') {
        throw new CliArgumentError(
          `Value for target "${id}" in --targets object must be a URL string.`
        );
      }
      const normalized = normalizeUrlAndTransport(rawVal);
      results.push({
        id,
        transportType: 'http',
        url: normalized.url,
        httpTransport: normalized.httpTransport
      });
    }
    return results;
  }

  throw new CliArgumentError('--targets must be a JSON object or array.');
}

function normalizePath(value: string, flagName: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('/')) {
    throw new CliArgumentError(`${flagName} must start with "/", got "${value}"`);
  }
  return trimmed.length > 1 && trimmed.endsWith('/')
    ? trimmed.slice(0, -1)
    : trimmed;
}

function parsePositiveInt(value: string, flagName: string, max?: number): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new CliArgumentError(`${flagName} must be an integer, got "${value}"`);
  }
  const num = Number.parseInt(value.trim(), 10);
  if (num < 1 || (max !== undefined && num > max)) {
    throw new CliArgumentError(
      max !== undefined
        ? `${flagName} must be between 1 and ${max}, got ${num}`
        : `${flagName} must be >= 1, got ${num}`
    );
  }
  return num;
}

export function parseCliArgs(argv: string[]): CliParseOutcome {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        target: { type: 'string', short: 't', multiple: true },
        targets: { type: 'string' },
        port: { type: 'string', short: 'p' },
        host: { type: 'string', short: 'H' },
        path: { type: 'string' },
        'sse-path': { type: 'string' },
        'messages-path': { type: 'string' },
        'no-sse': { type: 'boolean' },
        stateless: { type: 'boolean' },
        param: { type: 'string' },
        'param-description': { type: 'string' },
        'allowed-hosts': { type: 'string' },
        timeout: { type: 'string' },
        eager: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' }
      }
    });
  } catch (error) {
    throw new CliArgumentError(
      error instanceof Error ? error.message : String(error)
    );
  }

  const values = parsed.values;
  if (values.help) {
    return { kind: 'help' };
  }
  if (values.version) {
    return { kind: 'version' };
  }

  const targetList: DownstreamTargetConfig[] = [];
  const seenIds = new Set<string>();

  const addTarget = (target: DownstreamTargetConfig) => {
    if (seenIds.has(target.id)) {
      throw new CliArgumentError(`Duplicate target id "${target.id}"`);
    }
    seenIds.add(target.id);
    targetList.push(target);
  };

  if (typeof values.targets === 'string') {
    for (const target of parseTargetsJson(values.targets)) {
      addTarget(target);
    }
  }

  if (Array.isArray(values.target)) {
    for (const spec of values.target) {
      if (typeof spec === 'string') {
        addTarget(parseTargetSpec(spec));
      }
    }
  }

  if (targetList.length === 0) {
    throw new CliArgumentError(
      'At least one downstream target is required. Pass --target <id>=<url> (or --targets <json>).'
    );
  }

  const port =
    typeof values.port === 'string'
      ? parsePositiveInt(values.port, '--port', 65535)
      : DEFAULT_PORT;

  const host =
    typeof values.host === 'string' && values.host.trim().length > 0
      ? values.host.trim()
      : DEFAULT_HOST;

  const mcpPath = normalizePath(
    typeof values.path === 'string' ? values.path : DEFAULT_MCP_PATH,
    '--path'
  );
  const ssePath = normalizePath(
    typeof values['sse-path'] === 'string' ? values['sse-path'] : DEFAULT_SSE_PATH,
    '--sse-path'
  );
  const messagesPath = normalizePath(
    typeof values['messages-path'] === 'string'
      ? values['messages-path']
      : DEFAULT_MESSAGES_PATH,
    '--messages-path'
  );

  const enableSse = values['no-sse'] !== true;
  if (enableSse) {
    const distinct = new Set([mcpPath, ssePath, messagesPath]);
    if (distinct.size < 3) {
      throw new CliArgumentError(
        `Endpoint paths must be distinct: --path (${mcpPath}), --sse-path (${ssePath}), --messages-path (${messagesPath})`
      );
    }
  }

  const routeParamName =
    typeof values.param === 'string' ? values.param.trim() : DEFAULT_ROUTE_PARAM;
  if (!ROUTE_PARAM_REGEX.test(routeParamName)) {
    throw new CliArgumentError(
      `Invalid --param "${routeParamName}". Must start with a letter and contain only [a-zA-Z0-9_-] (max 64 chars).`
    );
  }

  const routeParamDescription =
    typeof values['param-description'] === 'string' &&
    values['param-description'].trim().length > 0
      ? values['param-description'].trim()
      : `Target MCP instance ID specified in the current task context for routing.`;

  const allowedHosts =
    typeof values['allowed-hosts'] === 'string'
      ? values['allowed-hosts']
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : undefined;

  const timeoutMs =
    typeof values.timeout === 'string'
      ? parsePositiveInt(values.timeout, '--timeout')
      : DEFAULT_TIMEOUT_MS;

  return {
    kind: 'run',
    config: {
      host,
      port,
      mcpPath,
      ssePath,
      messagesPath,
      enableSse,
      stateless: values.stateless === true,
      routeParamName,
      routeParamDescription,
      allowedHosts: allowedHosts && allowedHosts.length > 0 ? allowedHosts : undefined,
      timeoutMs,
      eagerConnect: values.eager === true,
      targets: targetList
    }
  };
}
