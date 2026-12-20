import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  API_TARGETS_PATH,
  CONFIG_SCHEMA_URL,
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_HOST,
  DEFAULT_MCP_PATH,
  DEFAULT_OAUTH_TOKEN_PATH,
  DEFAULT_OAUTH_TOKEN_TTL_SECONDS,
  DEFAULT_PORT,
  DEFAULT_ROUTE_PARAM,
  DEFAULT_ROUTE_PARAM_DESCRIPTION,
  DEFAULT_TARGETS_FILENAME,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_CONFIG_DIRNAME,
  formatZodIssues,
  normalizeEndpointPath,
  normalizeTargetList,
  OAUTH_CLIENT_ID_REGEX,
  OAuthClientFileSchema,
  ProxyConfigFileSchema,
  ROUTE_PARAM_REGEX,
  TARGET_ID_REGEX,
  TARGETS_SCHEMA_URL,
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
  ProxyConfig,
  TargetsMode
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
  return `Usage: mcp-route-proxy [command] [options]

Unified Streamable HTTP MCP proxy server that converges multiple homogeneous MCP instances
behind one fixed MCP URL, routes tool calls via an injected required parameter, and supports
optional self-issued OAuth 2.0 (client_credentials) authentication.

Commands:
  mcp-route-proxy [options]                    Start the MCP proxy server
  mcp-route-proxy init-config [path] [--force] Generate a default JSON config file
                                               (default: ~/${DEFAULT_USER_CONFIG_DIRNAME}/${DEFAULT_CONFIG_FILENAME})
  mcp-route-proxy config path [-c <path>]      Print resolved config file path
  mcp-route-proxy config show [options]        Print effective merged config (JSON, secrets redacted)
  mcp-route-proxy config schema                Print full main config JSON Schema to stdout
  mcp-route-proxy config targets-schema        Print dynamic targets JSON Schema to stdout
  mcp-route-proxy config validate [path]       Validate a JSON config file

Options:
  -c, --config <path>            Path to JSON config file (overrides automatic discovery)
      --targets-file <path>      Path to standalone dynamic targets JSON file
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
      --no-auth                  Disable OAuth authentication even if enabled in config/env
      --show-secrets             (config show only) Include unredacted secrets in output
  -h, --help                     Show help message
  -v, --version                  Show version

Config Discovery & Precedence:
  1. -c / --config <path>
  2. MCP_ROUTE_PROXY_CONFIG environment variable
  3. ./${DEFAULT_CONFIG_FILENAME} (current working directory)
  4. ~/${DEFAULT_USER_CONFIG_DIRNAME}/${DEFAULT_CONFIG_FILENAME} (user home directory)
  Overrides: defaults < config file < MCP_ROUTE_PROXY_* env vars < CLI options.
  Dynamic targets store (when no static targets are configured):
    --targets-file > MCP_ROUTE_PROXY_TARGETS_FILE > config.targetsFile >
    <config-dir>/${DEFAULT_TARGETS_FILENAME} > ~/${DEFAULT_USER_CONFIG_DIRNAME}/${DEFAULT_TARGETS_FILENAME}.
  JSON Schemas:
    Config:  ${CONFIG_SCHEMA_URL}
    Targets: ${TARGETS_SCHEMA_URL}

Environment Variables (optional overrides):
  MCP_ROUTE_PROXY_CONFIG, MCP_ROUTE_PROXY_TARGETS_FILE,
  MCP_ROUTE_PROXY_HOST, MCP_ROUTE_PROXY_PORT,
  MCP_ROUTE_PROXY_PATH, MCP_ROUTE_PROXY_STATELESS, MCP_ROUTE_PROXY_PARAM,
  MCP_ROUTE_PROXY_PARAM_DESCRIPTION, MCP_ROUTE_PROXY_ALLOWED_HOSTS,
  MCP_ROUTE_PROXY_TIMEOUT, MCP_ROUTE_PROXY_EAGER, MCP_ROUTE_PROXY_TARGETS,
  MCP_ROUTE_PROXY_OAUTH_CLIENTS, MCP_ROUTE_PROXY_OAUTH_TOKEN_PATH,
  MCP_ROUTE_PROXY_OAUTH_TOKEN_TTL, MCP_ROUTE_PROXY_OAUTH_ISSUER,
  MCP_ROUTE_PROXY_OAUTH_SIGNING_SECRET, MCP_ROUTE_PROXY_OAUTH_SCOPES,
  MCP_ROUTE_PROXY_NO_AUTH

Endpoints (once listening):
  Streamable HTTP:               http://<host>:<port>${DEFAULT_MCP_PATH} (POST/GET/DELETE; override with --path)
  Targets Management API:        http://<host>:<port>${API_TARGETS_PATH} (GET/POST/PUT/DELETE)
  OAuth Token (when enabled):    POST http://<host>:<port>${DEFAULT_OAUTH_TOKEN_PATH} (grant_type=client_credentials)
  Health check:                  GET http://<host>:<port>/health

Examples:
  npx mcp-route-proxy init-config
  npx mcp-route-proxy config schema
  npx mcp-route-proxy config validate ./${DEFAULT_CONFIG_FILENAME}
  npx mcp-route-proxy config show
  npx mcp-route-proxy -t prod=http://127.0.0.1:4001/mcp --oauth-client agent:super-secret
`;
}

export class CliArgumentError extends Error {
  readonly showHelp: boolean;

  constructor(message: string, options: { showHelp?: boolean } = {}) {
    super(message);
    this.name = 'CliArgumentError';
    this.showHelp = options.showHelp ?? true;
  }
}

export type ConfigSource = 'cli' | 'env' | 'local' | 'user' | 'none';

export type CliParseOutcome =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'init-config'; targetPath: string; force: boolean }
  | {
      kind: 'config-path';
      resolvedPath?: string;
      source: ConfigSource;
      searchedPaths: string[];
    }
  | {
      kind: 'config-show';
      resolvedPath?: string;
      source: ConfigSource;
      effectiveConfig: ProxyConfig;
      targetsMode: TargetsMode;
      targetsFile?: string;
      showSecrets: boolean;
    }
  | { kind: 'config-schema' }
  | { kind: 'config-targets-schema' }
  | { kind: 'config-validate'; filePath: string; config: ProxyConfig }
  | {
      kind: 'run';
      config: ProxyConfig;
      configPath?: string;
      configSource: ConfigSource;
      targetsMode: TargetsMode;
      targetsFile?: string;
    };

export interface ParseCliOptions {
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

interface ResolvedConfigLocation {
  resolvedPath?: string;
  source: ConfigSource;
  searchedPaths: string[];
}

const SERVER_PARSE_OPTIONS = {
  config: { type: 'string', short: 'c' },
  'targets-file': { type: 'string' },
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
} as const;

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === '~') {
    return homeDir;
  }
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function resolveUserPath(rawPath: string, cwd: string, homeDir: string): string {
  return path.resolve(cwd, expandHomePath(rawPath.trim(), homeDir));
}

function resolveConfigLocation(params: {
  cliConfigPath?: string;
  cwd: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
}): ResolvedConfigLocation {
  const { cliConfigPath, cwd, homeDir, env } = params;

  if (cliConfigPath !== undefined) {
    const resolvedPath = resolveUserPath(cliConfigPath, cwd, homeDir);
    return {
      resolvedPath,
      source: 'cli',
      searchedPaths: [resolvedPath]
    };
  }

  const envConfigPath = env.MCP_ROUTE_PROXY_CONFIG?.trim();
  if (envConfigPath) {
    const resolvedPath = resolveUserPath(envConfigPath, cwd, homeDir);
    return {
      resolvedPath,
      source: 'env',
      searchedPaths: [resolvedPath]
    };
  }

  const localPath = path.resolve(cwd, DEFAULT_CONFIG_FILENAME);
  const userPath = path.join(homeDir, DEFAULT_USER_CONFIG_DIRNAME, DEFAULT_CONFIG_FILENAME);
  const searchedPaths = [localPath, userPath];

  if (existsSync(localPath)) {
    return {
      resolvedPath: localPath,
      source: 'local',
      searchedPaths
    };
  }

  if (existsSync(userPath)) {
    return {
      resolvedPath: userPath,
      source: 'user',
      searchedPaths
    };
  }

  return {
    resolvedPath: undefined,
    source: 'none',
    searchedPaths
  };
}

function resolveTargetsFileLocation(params: {
  cliTargetsFile?: string;
  fileTargetsFile?: string;
  configPath?: string;
  cwd: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
}): { resolvedTargetsFile: string; explicitTargetsFile?: string } {
  const { cliTargetsFile, fileTargetsFile, configPath, cwd, homeDir, env } = params;

  if (cliTargetsFile !== undefined) {
    const trimmed = cliTargetsFile.trim();
    if (!trimmed) {
      throw new CliArgumentError('--targets-file must not be empty.');
    }
    const resolved = resolveUserPath(trimmed, cwd, homeDir);
    return { resolvedTargetsFile: resolved, explicitTargetsFile: resolved };
  }

  const envTargetsFile = env.MCP_ROUTE_PROXY_TARGETS_FILE?.trim();
  if (envTargetsFile) {
    const resolved = resolveUserPath(envTargetsFile, cwd, homeDir);
    return { resolvedTargetsFile: resolved, explicitTargetsFile: resolved };
  }

  if (fileTargetsFile !== undefined) {
    const baseDir = configPath ? path.dirname(configPath) : cwd;
    const resolved = resolveUserPath(fileTargetsFile, baseDir, homeDir);
    return { resolvedTargetsFile: resolved, explicitTargetsFile: resolved };
  }

  if (configPath) {
    return {
      resolvedTargetsFile: path.join(path.dirname(configPath), DEFAULT_TARGETS_FILENAME)
    };
  }

  return {
    resolvedTargetsFile: path.join(
      homeDir,
      DEFAULT_USER_CONFIG_DIRNAME,
      DEFAULT_TARGETS_FILENAME
    )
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

function parseTargetsJson(rawJson: string, sourceLabel: string): DownstreamTargetConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new CliArgumentError(
      `Invalid ${sourceLabel} JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (Array.isArray(parsed)) {
    const validated = TargetEntrySchema.array().safeParse(parsed);
    if (!validated.success) {
      throw new CliArgumentError(
        `Invalid ${sourceLabel} array: ${formatZodIssues(validated.error.issues)}`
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
        `Invalid ${sourceLabel} object: ${formatZodIssues(validated.error.issues)}`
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

  throw new CliArgumentError(`${sourceLabel} must be a JSON object or array.`);
}

function parseEnvBoolean(raw: string | undefined, envName: string): boolean | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new CliArgumentError(
    `Invalid boolean value "${raw}" for ${envName}. Use true/false or 1/0.`,
    { showHelp: false }
  );
}

function parseEnvOAuthClients(raw: string | undefined): OAuthClientConfig[] | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new CliArgumentError(
        `Invalid MCP_ROUTE_PROXY_OAUTH_CLIENTS JSON: ${error instanceof Error ? error.message : String(error)}`,
        { showHelp: false }
      );
    }
    const validated = OAuthClientFileSchema.array().safeParse(parsed);
    if (!validated.success) {
      throw new CliArgumentError(
        `Invalid MCP_ROUTE_PROXY_OAUTH_CLIENTS: ${formatZodIssues(validated.error.issues)}`,
        { showHelp: false }
      );
    }
    return validated.data;
  }

  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map(parseOAuthClientSpec);
}

function loadConfigFile(resolvedPath: string): ParsedProxyConfigFile {
  let rawContent: string;
  try {
    rawContent = readFileSync(resolvedPath, 'utf8');
  } catch (error) {
    throw new CliArgumentError(
      `Failed to read config file "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { showHelp: false }
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawContent);
  } catch (error) {
    throw new CliArgumentError(
      `Invalid JSON in config file "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { showHelp: false }
    );
  }

  const validated = ProxyConfigFileSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new CliArgumentError(
      `Invalid config file "${resolvedPath}": ${formatZodIssues(validated.error.issues)}`,
      { showHelp: false }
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

function buildEffectiveConfig(params: {
  values: Record<string, string | boolean | Array<string | boolean> | undefined>;
  fileConfig?: ParsedProxyConfigFile;
  configPath?: string;
  cwd: string;
  homeDir: string;
  env: NodeJS.ProcessEnv;
}): {
  config: ProxyConfig;
  targetsMode: TargetsMode;
  targetsFile?: string;
} {
  const { values, fileConfig, configPath, cwd, homeDir, env } = params;

  const hasCliTargets =
    typeof values.targets === 'string' ||
    (Array.isArray(values.target) && values.target.length > 0);

  let targetList: DownstreamTargetConfig[] = [];
  if (hasCliTargets) {
    const seenIds = new Set<string>();
    const seenUrls = new Map<string, string>();
    const addTarget = (target: DownstreamTargetConfig) => {
      if (seenIds.has(target.id)) {
        throw new CliArgumentError(`Duplicate target id "${target.id}"`);
      }
      const existingIdForUrl = seenUrls.get(target.url);
      if (existingIdForUrl !== undefined) {
        throw new CliArgumentError(
          `Duplicate target url "${target.url}" (already used by target "${existingIdForUrl}")`
        );
      }
      seenIds.add(target.id);
      seenUrls.set(target.url, target.id);
      targetList.push(target);
    };

    if (typeof values.targets === 'string') {
      for (const target of parseTargetsJson(values.targets, '--targets')) {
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
  } else if (env.MCP_ROUTE_PROXY_TARGETS?.trim()) {
    targetList = parseTargetsJson(
      env.MCP_ROUTE_PROXY_TARGETS,
      'MCP_ROUTE_PROXY_TARGETS'
    );
  } else if (fileConfig?.targets) {
    try {
      targetList = normalizeTargetList(fileConfig.targets);
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error),
        { showHelp: false }
      );
    }
  }

  const port =
    typeof values.port === 'string'
      ? parsePositiveInt(values.port, '--port', 65535)
      : env.MCP_ROUTE_PROXY_PORT?.trim()
        ? parsePositiveInt(env.MCP_ROUTE_PROXY_PORT, 'MCP_ROUTE_PROXY_PORT', 65535)
        : (fileConfig?.port ?? DEFAULT_PORT);

  const host =
    typeof values.host === 'string'
      ? values.host.trim()
      : env.MCP_ROUTE_PROXY_HOST?.trim() || fileConfig?.host || DEFAULT_HOST;
  if (host.length === 0) {
    throw new CliArgumentError('--host must not be empty.');
  }

  let mcpPath: string;
  try {
    const rawPath =
      typeof values.path === 'string'
        ? values.path
        : env.MCP_ROUTE_PROXY_PATH?.trim() || fileConfig?.mcpPath || DEFAULT_MCP_PATH;
    mcpPath = normalizeEndpointPath(rawPath, '--path');
  } catch (error) {
    throw new CliArgumentError(error instanceof Error ? error.message : String(error));
  }

  const routeParamName =
    typeof values.param === 'string'
      ? values.param.trim()
      : env.MCP_ROUTE_PROXY_PARAM?.trim() ||
        fileConfig?.routeParamName ||
        DEFAULT_ROUTE_PARAM;
  if (!ROUTE_PARAM_REGEX.test(routeParamName)) {
    throw new CliArgumentError(
      `Invalid --param "${routeParamName}". Must start with a letter and contain only [a-zA-Z0-9_-] (max 64 chars).`
    );
  }

  const routeParamDescription =
    typeof values['param-description'] === 'string' &&
    values['param-description'].trim().length > 0
      ? values['param-description'].trim()
      : env.MCP_ROUTE_PROXY_PARAM_DESCRIPTION?.trim() ||
        fileConfig?.routeParamDescription ||
        DEFAULT_ROUTE_PARAM_DESCRIPTION;

  const allowedHostsRaw =
    typeof values['allowed-hosts'] === 'string'
      ? values['allowed-hosts']
      : env.MCP_ROUTE_PROXY_ALLOWED_HOSTS;
  const allowedHosts =
    allowedHostsRaw !== undefined
      ? allowedHostsRaw
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : fileConfig?.allowedHosts;

  const timeoutMs =
    typeof values.timeout === 'string'
      ? parsePositiveInt(values.timeout, '--timeout')
      : env.MCP_ROUTE_PROXY_TIMEOUT?.trim()
        ? parsePositiveInt(env.MCP_ROUTE_PROXY_TIMEOUT, 'MCP_ROUTE_PROXY_TIMEOUT')
        : (fileConfig?.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  const envStateless = parseEnvBoolean(
    env.MCP_ROUTE_PROXY_STATELESS,
    'MCP_ROUTE_PROXY_STATELESS'
  );
  const stateless =
    values.stateless === true
      ? true
      : (envStateless ?? fileConfig?.stateless ?? false);

  const envEager = parseEnvBoolean(env.MCP_ROUTE_PROXY_EAGER, 'MCP_ROUTE_PROXY_EAGER');
  const eagerConnect =
    values.eager === true ? true : (envEager ?? fileConfig?.eagerConnect ?? false);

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

  const envOAuthClients = parseEnvOAuthClients(env.MCP_ROUTE_PROXY_OAUTH_CLIENTS);
  const envOAuthScopes = env.MCP_ROUTE_PROXY_OAUTH_SCOPES?.trim()
    ? env.MCP_ROUTE_PROXY_OAUTH_SCOPES.trim()
        .split(/[\s,]+/)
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

  const envNoAuth =
    parseEnvBoolean(env.MCP_ROUTE_PROXY_NO_AUTH, 'MCP_ROUTE_PROXY_NO_AUTH') === true;

  const hasEnvClients = envOAuthClients !== undefined && envOAuthClients.length > 0;
  const authEnabled =
    values['no-auth'] === true
      ? false
      : hasAnyCliOAuthOption
        ? true
        : envNoAuth
          ? false
          : hasEnvClients
            ? true
            : (fileConfig?.auth?.enabled ?? false);

  let auth: OAuthAuthConfig | undefined;
  if (authEnabled) {
    const fileAuth = fileConfig?.auth;
    const tokenPath =
      typeof values['oauth-token-path'] === 'string'
        ? values['oauth-token-path']
        : env.MCP_ROUTE_PROXY_OAUTH_TOKEN_PATH?.trim() ||
          fileAuth?.tokenPath ||
          DEFAULT_OAUTH_TOKEN_PATH;

    const tokenTtlSeconds =
      typeof values['oauth-token-ttl'] === 'string'
        ? parsePositiveInt(values['oauth-token-ttl'], '--oauth-token-ttl')
        : env.MCP_ROUTE_PROXY_OAUTH_TOKEN_TTL?.trim()
          ? parsePositiveInt(
              env.MCP_ROUTE_PROXY_OAUTH_TOKEN_TTL,
              'MCP_ROUTE_PROXY_OAUTH_TOKEN_TTL'
            )
          : (fileAuth?.tokenTtlSeconds ?? DEFAULT_OAUTH_TOKEN_TTL_SECONDS);

    const issuer =
      typeof values['oauth-issuer'] === 'string'
        ? values['oauth-issuer']
        : env.MCP_ROUTE_PROXY_OAUTH_ISSUER?.trim() || fileAuth?.issuer;

    const signingSecret =
      typeof values['oauth-signing-secret'] === 'string'
        ? values['oauth-signing-secret']
        : env.MCP_ROUTE_PROXY_OAUTH_SIGNING_SECRET || fileAuth?.signingSecret;

    const requiredScopes =
      cliOAuthScopes && cliOAuthScopes.length > 0
        ? cliOAuthScopes
        : envOAuthScopes && envOAuthScopes.length > 0
          ? envOAuthScopes
          : fileAuth?.requiredScopes;

    const clients =
      cliOAuthClients.length > 0
        ? cliOAuthClients
        : envOAuthClients && envOAuthClients.length > 0
          ? envOAuthClients
          : (fileAuth?.clients ?? []);

    auth = {
      tokenPath,
      tokenTtlSeconds,
      ...(issuer !== undefined ? { issuer } : {}),
      ...(signingSecret !== undefined ? { signingSecret } : {}),
      ...(requiredScopes && requiredScopes.length > 0 ? { requiredScopes } : {}),
      clients
    };
  }

  const targetsFileLocation = resolveTargetsFileLocation({
    cliTargetsFile:
      typeof values['targets-file'] === 'string' ? values['targets-file'] : undefined,
    fileTargetsFile: fileConfig?.targetsFile,
    configPath,
    cwd,
    homeDir,
    env
  });

  try {
    const validatedConfig = validateFinalProxyConfig({
      host,
      port,
      mcpPath,
      stateless,
      routeParamName,
      routeParamDescription,
      allowedHosts: allowedHosts && allowedHosts.length > 0 ? allowedHosts : undefined,
      timeoutMs,
      eagerConnect,
      ...(targetsFileLocation.explicitTargetsFile !== undefined
        ? { targetsFile: targetsFileLocation.explicitTargetsFile }
        : {}),
      targets: targetList,
      ...(auth ? { auth } : {})
    });
    const targetsMode: TargetsMode =
      validatedConfig.targets.length > 0 ? 'static' : 'dynamic';
    return {
      config: validatedConfig,
      targetsMode,
      ...(targetsMode === 'dynamic'
        ? { targetsFile: targetsFileLocation.resolvedTargetsFile }
        : {})
    };
  } catch (error) {
    throw new CliArgumentError(error instanceof Error ? error.message : String(error), {
      showHelp: false
    });
  }
}

function parseInitConfigArgs(
  subArgs: string[],
  cwd: string,
  homeDir: string,
  env: NodeJS.ProcessEnv
): CliParseOutcome {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: subArgs,
      strict: true,
      allowPositionals: true,
      options: {
        force: { type: 'boolean', short: 'f' },
        help: { type: 'boolean', short: 'h' }
      }
    });
  } catch (error) {
    throw new CliArgumentError(
      error instanceof Error ? error.message : String(error)
    );
  }

  if (parsed.values.help) {
    return { kind: 'help' };
  }

  if (parsed.positionals.length > 1) {
    throw new CliArgumentError(
      `init-config accepts at most one path argument, got ${parsed.positionals.length}.`
    );
  }

  const envConfigPath = env.MCP_ROUTE_PROXY_CONFIG?.trim();
  const rawTarget =
    parsed.positionals[0] ??
    (envConfigPath && envConfigPath.length > 0
      ? envConfigPath
      : path.join(homeDir, DEFAULT_USER_CONFIG_DIRNAME, DEFAULT_CONFIG_FILENAME));

  return {
    kind: 'init-config',
    targetPath: resolveUserPath(rawTarget, cwd, homeDir),
    force: parsed.values.force === true
  };
}

function parseConfigSubcommandArgs(
  subArgs: string[],
  cwd: string,
  homeDir: string,
  env: NodeJS.ProcessEnv
): CliParseOutcome {
  const subcommand = subArgs[0];
  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    return { kind: 'help' };
  }

  const rest = subArgs.slice(1);

  if (subcommand === 'schema') {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: false,
        options: {
          help: { type: 'boolean', short: 'h' }
        }
      });
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error)
      );
    }
    if (parsed.values.help) {
      return { kind: 'help' };
    }
    return { kind: 'config-schema' };
  }

  if (subcommand === 'targets-schema') {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: false,
        options: {
          help: { type: 'boolean', short: 'h' }
        }
      });
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error)
      );
    }
    if (parsed.values.help) {
      return { kind: 'help' };
    }
    return { kind: 'config-targets-schema' };
  }

  if (subcommand === 'path') {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: false,
        options: {
          config: { type: 'string', short: 'c' },
          help: { type: 'boolean', short: 'h' }
        }
      });
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error)
      );
    }
    if (parsed.values.help) {
      return { kind: 'help' };
    }
    const location = resolveConfigLocation({
      cliConfigPath:
        typeof parsed.values.config === 'string' ? parsed.values.config : undefined,
      cwd,
      homeDir,
      env
    });
    return {
      kind: 'config-path',
      resolvedPath: location.resolvedPath,
      source: location.source,
      searchedPaths: location.searchedPaths
    };
  }

  if (subcommand === 'validate') {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: true,
        options: {
          config: { type: 'string', short: 'c' },
          help: { type: 'boolean', short: 'h' }
        }
      });
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error)
      );
    }
    if (parsed.values.help) {
      return { kind: 'help' };
    }
    if (parsed.positionals.length > 1) {
      throw new CliArgumentError(
        `config validate accepts at most one path argument, got ${parsed.positionals.length}.`
      );
    }

    const explicitPath =
      parsed.positionals[0] ??
      (typeof parsed.values.config === 'string' ? parsed.values.config : undefined);
    const location = resolveConfigLocation({
      cliConfigPath: explicitPath,
      cwd,
      homeDir,
      env
    });

    if (!location.resolvedPath) {
      throw new CliArgumentError(
        `No config file found to validate (searched: ${location.searchedPaths.join(', ')}). Pass a path: mcp-route-proxy config validate <path>`,
        { showHelp: false }
      );
    }

    const fileConfig = loadConfigFile(location.resolvedPath);
    let validatedConfig: ProxyConfig;
    try {
      validatedConfig = buildEffectiveConfig({
        values: {},
        fileConfig,
        configPath: location.resolvedPath,
        cwd,
        homeDir,
        env: {}
      }).config;
    } catch (error) {
      throw new CliArgumentError(
        `Invalid config file "${location.resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
        { showHelp: false }
      );
    }

    return {
      kind: 'config-validate',
      filePath: location.resolvedPath,
      config: validatedConfig
    };
  }

  if (subcommand === 'show') {
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: rest,
        strict: true,
        allowPositionals: false,
        options: {
          ...SERVER_PARSE_OPTIONS,
          'show-secrets': { type: 'boolean' }
        }
      });
    } catch (error) {
      throw new CliArgumentError(
        error instanceof Error ? error.message : String(error)
      );
    }
    if (parsed.values.help) {
      return { kind: 'help' };
    }

    const location = resolveConfigLocation({
      cliConfigPath:
        typeof parsed.values.config === 'string' ? parsed.values.config : undefined,
      cwd,
      homeDir,
      env
    });
    const fileConfig = location.resolvedPath
      ? loadConfigFile(location.resolvedPath)
      : undefined;

    const effective = buildEffectiveConfig({
      values: parsed.values,
      fileConfig,
      configPath: location.resolvedPath,
      cwd,
      homeDir,
      env
    });

    return {
      kind: 'config-show',
      resolvedPath: location.resolvedPath,
      source: location.source,
      effectiveConfig: effective.config,
      targetsMode: effective.targetsMode,
      ...(effective.targetsFile ? { targetsFile: effective.targetsFile } : {}),
      showSecrets: parsed.values['show-secrets'] === true
    };
  }

  throw new CliArgumentError(
    `Unknown config subcommand "${subcommand}". Use: path, show, schema, targets-schema, validate.`
  );
}

export function parseCliArgs(
  argv: string[],
  options: ParseCliOptions = {}
): CliParseOutcome {
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;

  if (argv[0] === 'init-config') {
    return parseInitConfigArgs(argv.slice(1), cwd, homeDir, env);
  }

  if (argv[0] === 'config') {
    return parseConfigSubcommandArgs(argv.slice(1), cwd, homeDir, env);
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: SERVER_PARSE_OPTIONS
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

  const location = resolveConfigLocation({
    cliConfigPath: typeof values.config === 'string' ? values.config : undefined,
    cwd,
    homeDir,
    env
  });

  const fileConfig = location.resolvedPath
    ? loadConfigFile(location.resolvedPath)
    : undefined;

  const effective = buildEffectiveConfig({
    values,
    fileConfig,
    configPath: location.resolvedPath,
    cwd,
    homeDir,
    env
  });

  return {
    kind: 'run',
    config: effective.config,
    ...(location.resolvedPath ? { configPath: location.resolvedPath } : {}),
    configSource: location.source,
    targetsMode: effective.targetsMode,
    ...(effective.targetsFile ? { targetsFile: effective.targetsFile } : {})
  };
}
