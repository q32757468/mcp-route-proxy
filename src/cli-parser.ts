import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type * as z from 'zod/v4';
import {
  DEFAULT_HOST,
  DEFAULT_MCP_PATH,
  DEFAULT_OAUTH_TOKEN_PATH,
  DEFAULT_OAUTH_TOKEN_TTL_SECONDS,
  DEFAULT_PORT,
  DEFAULT_ROUTE_PARAM,
  DEFAULT_ROUTE_PARAM_DESCRIPTION,
  DEFAULT_TIMEOUT_MS,
  normalizeEndpointPath,
  normalizeTargetList,
  OAUTH_CLIENT_ID_REGEX,
  ProxyConfigFileSchema,
  ROUTE_PARAM_REGEX,
  TARGET_ID_REGEX,
  TargetEntrySchema,
  TargetsRecordSchema,
  validateFinalProxyConfig,
  validateHttpUrl,
  type ParsedProxyConfigFile
} from './config-schema.js';
import type {
  DownstreamTargetConfig,
  OAuthAuthConfig,
  OAuthClientConfig,
  ProxyConfig
} from './types.js';

export {
  DEFAULT_HOST,
  DEFAULT_MCP_PATH,
  DEFAULT_OAUTH_TOKEN_PATH,
  DEFAULT_OAUTH_TOKEN_TTL_SECONDS,
  DEFAULT_PORT,
  DEFAULT_ROUTE_PARAM,
  DEFAULT_ROUTE_PARAM_DESCRIPTION,
  DEFAULT_TIMEOUT_MS
};

export function getHelpText(): string {
  return `Usage: mcp-route-proxy [options]

Unified Streamable HTTP MCP proxy server that converges multiple homogeneous MCP instances
behind one fixed MCP URL, routes tool calls via an injected required parameter, and supports
optional self-issued OAuth 2.0 (client_credentials) authentication.

Options:
  -c, --config <path>            Path to JSON config file (validated against mcp-route-proxy.schema.json)
  -t, --target <id=url>          Downstream Streamable HTTP target mapping (repeatable; <id> has no spaces or "=")
      --targets <json>           JSON object ({"id":"url"}) or array ([{"id":"...","url":"..."}])
  -p, --port <number>            HTTP listen port (default: ${DEFAULT_PORT})
  -H, --host <host>              HTTP bind host (default: ${DEFAULT_HOST})
      --path <path>              Streamable HTTP MCP endpoint path (default: ${DEFAULT_MCP_PATH})
      --stateless                Run Streamable HTTP in stateless mode
      --param <name>             Injected required routing parameter name (default: ${DEFAULT_ROUTE_PARAM})
      --param-description <text> Custom description for the injected routing parameter
      --allowed-hosts <csv>      Allowed Host header values (recommended when binding 0.0.0.0/::;
                                 also overrides automatic localhost Host header validation)
      --timeout <ms>             Downstream connect/request timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
      --eager                    Connect to all downstream targets eagerly at startup (default: lazy)
      --oauth-client <id:sec>    Authorized OAuth 2.0 client_id:client_secret pair (repeatable)
      --oauth-token-path <path>  Self-issued OAuth 2.0 token endpoint path (default: ${DEFAULT_OAUTH_TOKEN_PATH})
      --oauth-token-ttl <sec>    Issued Bearer token lifetime in seconds (default: ${DEFAULT_OAUTH_TOKEN_TTL_SECONDS})
      --oauth-issuer <url>       Explicit OAuth issuer URL (defaults to incoming request origin)
      --oauth-signing-secret <s> HMAC-SHA256 secret (>= 16 chars) for signing JWT access tokens
      --oauth-scope <scope>      Required OAuth scope on incoming Bearer tokens (repeatable)
      --no-auth                  Disable OAuth authentication even if enabled in --config
  -h, --help                     Show help message
  -v, --version                  Show version

Endpoints (once listening):
  Streamable HTTP:               http://<host>:<port>${DEFAULT_MCP_PATH} (POST/GET/DELETE; override with --path)
  OAuth Token (when enabled):    POST http://<host>:<port>${DEFAULT_OAUTH_TOKEN_PATH} (grant_type=client_credentials)
  Health check:                  GET http://<host>:<port>/health

Notes for Agents & Operators:
  - Downstream targets must expose identical tool schemas over Streamable HTTP (http:// or https://).
  - Tool definitions are fetched once from the first reachable target and cached (retried lazily if unavailable).
  - Every tool gains required string parameter <routeParam> (no enum); invalid/missing values return available IDs.
  - CLI options override values loaded from --config.
  - Exits non-zero on invalid config/arguments or when --param collides with an existing tool parameter.

Examples:
  npx mcp-route-proxy -c ./mcp-route-proxy.config.json
  npx mcp-route-proxy -t prod=http://127.0.0.1:4001/mcp -t staging=http://127.0.0.1:4002/mcp
  npx mcp-route-proxy -t prod=http://127.0.0.1:4001/mcp --oauth-client agent=super-secret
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

function formatZodIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `${pathStr}: ${issue.message}`;
    })
    .join('; ');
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

  try {
    return {
      id,
      transportType: 'http',
      url: validateHttpUrl(rawUrl, `target "${id}"`)
    };
  } catch (error) {
    throw new CliArgumentError(error instanceof Error ? error.message : String(error));
  }
}

export function parseOAuthClientSpec(spec: string): OAuthClientConfig {
  const colonIndex = spec.indexOf(':');
  if (colonIndex <= 0) {
    throw new CliArgumentError(
      `Invalid --oauth-client "${spec}". Expected format: <clientId>:<clientSecret>`
    );
  }

  const clientId = spec.slice(0, colonIndex).trim();
  const clientSecret = spec.slice(colonIndex + 1);

  if (!OAUTH_CLIENT_ID_REGEX.test(clientId)) {
    throw new CliArgumentError(
      `Invalid OAuth clientId "${clientId}". Must be non-empty and must not contain ":" or whitespace.`
    );
  }
  if (!clientSecret) {
    throw new CliArgumentError(`Missing clientSecret for OAuth client "${clientId}"`);
  }

  return { clientId, clientSecret };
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

  if (Array.isArray(parsed)) {
    const validated = TargetEntrySchema.array().safeParse(parsed);
    if (!validated.success) {
      throw new CliArgumentError(
        `Invalid --targets array: ${formatZodIssues(validated.error.issues)}`
      );
    }
    try {
      return normalizeTargetList(validated.data);
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  if (parsed && typeof parsed === 'object') {
    const validated = TargetsRecordSchema.safeParse(parsed);
    if (!validated.success) {
      throw new CliArgumentError(
        `Invalid --targets object: ${formatZodIssues(validated.error.issues)}`
      );
    }
    try {
      return normalizeTargetList(validated.data);
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  throw new CliArgumentError('--targets must be a JSON object or array.');
}

function loadConfigFile(rawPath: string, cwd: string): ParsedProxyConfigFile {
  const resolvedPath = path.resolve(cwd, rawPath);
  let rawContent: string;
  try {
    rawContent = readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    throw new CliArgumentError(
      `Failed to read config file "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawContent);
  } catch (error) {
    throw new CliArgumentError(
      `Invalid JSON in config file "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const validated = ProxyConfigFileSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new CliArgumentError(
      `Invalid config file "${resolvedPath}": ${formatZodIssues(validated.error.issues)}`
    );
  }

  return validated.data;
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

export function parseCliArgs(
  argv: string[],
  options: { cwd?: string } = {}
): CliParseOutcome {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        config: { type: 'string', short: 'c' },
        target: { type: 'string', short: 't', multiple: true },
        targets: { type: 'string' },
        port: { type: 'string', short: 'p' },
        host: { type: 'string', short: 'H' },
        path: { type: 'string' },
        stateless: { type: 'boolean' },
        param: { type: 'string' },
        'param-description': { type: 'string' },
        'allowed-hosts': { type: 'string' },
        timeout: { type: 'string' },
        eager: { type: 'boolean' },
        'oauth-client': { type: 'string', multiple: true },
        'oauth-token-path': { type: 'string' },
        'oauth-token-ttl': { type: 'string' },
        'oauth-issuer': { type: 'string' },
        'oauth-signing-secret': { type: 'string' },
        'oauth-scope': { type: 'string', multiple: true },
        'no-auth': { type: 'boolean' },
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

  const fileConfig =
    typeof values.config === 'string'
      ? loadConfigFile(values.config, options.cwd ?? process.cwd())
      : undefined;

  const hasCliTargets =
    typeof values.targets === 'string' ||
    (Array.isArray(values.target) && values.target.length > 0);

  let targetList: DownstreamTargetConfig[] = [];
  if (hasCliTargets) {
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
  } else if (fileConfig?.targets) {
    try {
      targetList = normalizeTargetList(fileConfig.targets);
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  const port =
    typeof values.port === 'string'
      ? parsePositiveInt(values.port, '--port', 65535)
      : (fileConfig?.port ?? DEFAULT_PORT);

  const host =
    typeof values.host === 'string'
      ? values.host.trim()
      : (fileConfig?.host ?? DEFAULT_HOST);
  if (host.length === 0) {
    throw new CliArgumentError('--host must not be empty.');
  }

  let mcpPath: string;
  try {
    mcpPath = normalizeEndpointPath(
      typeof values.path === 'string'
        ? values.path
        : (fileConfig?.mcpPath ?? DEFAULT_MCP_PATH),
      '--path'
    );
  } catch (error) {
    throw new CliArgumentError(error instanceof Error ? error.message : String(error));
  }

  const routeParamName =
    typeof values.param === 'string'
      ? values.param.trim()
      : (fileConfig?.routeParamName ?? DEFAULT_ROUTE_PARAM);
  if (!ROUTE_PARAM_REGEX.test(routeParamName)) {
    throw new CliArgumentError(
      `Invalid --param "${routeParamName}". Must start with a letter and contain only [a-zA-Z0-9_-] (max 64 chars).`
    );
  }

  const routeParamDescription =
    typeof values['param-description'] === 'string' &&
    values['param-description'].trim().length > 0
      ? values['param-description'].trim()
      : (fileConfig?.routeParamDescription ?? DEFAULT_ROUTE_PARAM_DESCRIPTION);

  const allowedHosts =
    typeof values['allowed-hosts'] === 'string'
      ? values['allowed-hosts']
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : fileConfig?.allowedHosts;

  const timeoutMs =
    typeof values.timeout === 'string'
      ? parsePositiveInt(values.timeout, '--timeout')
      : (fileConfig?.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const stateless =
    values.stateless === true ? true : (fileConfig?.stateless ?? false);
  const eagerConnect =
    values.eager === true ? true : (fileConfig?.eagerConnect ?? false);

  const cliOAuthClients: OAuthClientConfig[] = Array.isArray(values['oauth-client'])
    ? values['oauth-client']
        .filter((spec): spec is string => typeof spec === 'string')
        .map(parseOAuthClientSpec)
    : [];

  const cliOAuthScopes = Array.isArray(values['oauth-scope'])
    ? values['oauth-scope']
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : undefined;

  const hasAnyCliOAuthOption =
    cliOAuthClients.length > 0 ||
    typeof values['oauth-token-path'] === 'string' ||
    typeof values['oauth-token-ttl'] === 'string' ||
    typeof values['oauth-issuer'] === 'string' ||
    typeof values['oauth-signing-secret'] === 'string' ||
    (cliOAuthScopes !== undefined && cliOAuthScopes.length > 0);

  if (values['no-auth'] === true && hasAnyCliOAuthOption) {
    throw new CliArgumentError('Cannot combine --no-auth with --oauth-* options.');
  }

  let auth: OAuthAuthConfig | undefined;
  const authEnabled =
    values['no-auth'] === true
      ? false
      : hasAnyCliOAuthOption
        ? true
        : (fileConfig?.auth?.enabled ?? false);

  if (authEnabled) {
    const fileAuth = fileConfig?.auth;
    const tokenPath =
      typeof values['oauth-token-path'] === 'string'
        ? values['oauth-token-path']
        : (fileAuth?.tokenPath ?? DEFAULT_OAUTH_TOKEN_PATH);

    const tokenTtlSeconds =
      typeof values['oauth-token-ttl'] === 'string'
        ? parsePositiveInt(values['oauth-token-ttl'], '--oauth-token-ttl')
        : (fileAuth?.tokenTtlSeconds ?? DEFAULT_OAUTH_TOKEN_TTL_SECONDS);

    const issuer =
      typeof values['oauth-issuer'] === 'string'
        ? values['oauth-issuer']
        : fileAuth?.issuer;

    const signingSecret =
      typeof values['oauth-signing-secret'] === 'string'
        ? values['oauth-signing-secret']
        : fileAuth?.signingSecret;

    const requiredScopes =
      cliOAuthScopes && cliOAuthScopes.length > 0
        ? cliOAuthScopes
        : fileAuth?.requiredScopes;

    const clients =
      cliOAuthClients.length > 0 ? cliOAuthClients : (fileAuth?.clients ?? []);

    auth = {
      tokenPath,
      tokenTtlSeconds,
      ...(issuer !== undefined ? { issuer } : {}),
      ...(signingSecret !== undefined ? { signingSecret } : {}),
      ...(requiredScopes && requiredScopes.length > 0 ? { requiredScopes } : {}),
      clients
    };
  }

  let finalConfig: ProxyConfig;
  try {
    finalConfig = validateFinalProxyConfig({
      host,
      port,
      mcpPath,
      stateless,
      routeParamName,
      routeParamDescription,
      allowedHosts: allowedHosts && allowedHosts.length > 0 ? allowedHosts : undefined,
      timeoutMs,
      eagerConnect,
      targets: targetList,
      ...(auth ? { auth } : {})
    });
  } catch (error) {
    throw new CliArgumentError(error instanceof Error ? error.message : String(error));
  }

  return {
    kind: 'run',
    config: finalConfig
  };
}
