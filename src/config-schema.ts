import { randomBytes } from 'node:crypto';
import * as z from 'zod/v4';
import type {
  DownstreamTargetConfig,
  OAuthAuthConfig,
  OAuthClientConfig,
  ProxyConfig
} from './types.js';

export const DEFAULT_PORT = 3100;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_MCP_PATH = '/mcp';
export const DEFAULT_ROUTE_PARAM = 'mcp_instance_id';
export const DEFAULT_ROUTE_PARAM_DESCRIPTION =
  'Target MCP instance ID specified in the current task context for routing.';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_OAUTH_TOKEN_PATH = '/oauth/token';
export const DEFAULT_OAUTH_TOKEN_TTL_SECONDS = 3600;
export const MIN_SIGNING_SECRET_LENGTH = 16;
export const CONFIG_SCHEMA_URL =
  'https://raw.githubusercontent.com/q32757468/mcp-route-proxy/main/mcp-route-proxy.schema.json';
export const TARGETS_SCHEMA_URL =
  'https://raw.githubusercontent.com/q32757468/mcp-route-proxy/main/mcp-route-proxy.targets.schema.json';
export const DEFAULT_CONFIG_FILENAME = 'mcp-route-proxy.config.json';
export const DEFAULT_TARGETS_FILENAME = 'targets.json';
export const DEFAULT_USER_CONFIG_DIRNAME = '.mcp-route-proxy';

export const ROUTE_PARAM_REGEX = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const TARGET_ID_REGEX = /^[^\s=]+$/;
export const OAUTH_CLIENT_ID_REGEX = /^[^:\s]+$/;
export const HEALTH_PATH = '/health';
export const API_PREFIX = '/api';
export const API_TARGETS_PATH = '/api/targets';

export function formatZodIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.join('.') : '<root>';
      return `${pathStr}: ${issue.message}`;
    })
    .join('; ');
}

export function isReservedApiPath(endpointPath: string): boolean {
  return endpointPath === API_PREFIX || endpointPath.startsWith(`${API_PREFIX}/`);
}

export function validateHttpUrl(rawUrl: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid ${label} URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}" in ${label} "${rawUrl}". Only http:// and https:// are supported.`
    );
  }

  return parsed.toString();
}

export function validateIssuerUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid OAuth issuer URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}" in OAuth issuer "${rawUrl}". Only http:// and https:// are supported.`
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      `OAuth issuer URL must not contain query string or fragment: "${rawUrl}"`
    );
  }

  return parsed.toString().replace(/\/$/, '');
}

export function normalizeEndpointPath(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('/')) {
    throw new Error(`${label} must start with "/", got "${value}"`);
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`${label} must not contain "?" or "#", got "${value}"`);
  }
  return trimmed.length > 1 && trimmed.endsWith('/')
    ? trimmed.slice(0, -1)
    : trimmed;
}

export const OAuthClientFileSchema = z
  .strictObject({
    clientId: z
      .string()
      .trim()
      .min(1)
      .regex(OAUTH_CLIENT_ID_REGEX, 'clientId must not contain ":" or whitespace')
      .describe(
        'OAuth 2.0 client_id used by callers in client_credentials requests (must not contain ":" or whitespace).'
      ),
    clientSecret: z
      .string()
      .min(1)
      .describe('OAuth 2.0 client_secret paired with clientId.'),
    description: z
      .string()
      .optional()
      .describe('Optional human-readable label identifying the client or agent.'),
    scopes: z
      .array(z.string().trim().min(1))
      .optional()
      .describe(
        'Optional OAuth scopes allowed for this client. Omit to allow any requested or default required scopes.'
      )
  })
  .describe('Single OAuth 2.0 client_credentials credential pair.');

export const OAuthAuthFileSchema = z
  .strictObject({
    enabled: z
      .boolean()
      .default(true)
      .describe(
        'Whether self-issued OAuth 2.0 Bearer authentication is enforced on the MCP endpoint.'
      ),
    tokenPath: z
      .string()
      .regex(/^\/.*$/, 'Must start with "/"')
      .default(DEFAULT_OAUTH_TOKEN_PATH)
      .describe(
        'HTTP path for the self-issued OAuth 2.0 token endpoint (POST, grant_type=client_credentials).'
      ),
    tokenTtlSeconds: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_OAUTH_TOKEN_TTL_SECONDS)
      .describe('Issued access token lifetime in seconds (expires_in).'),
    issuer: z
      .string()
      .url()
      .regex(/^https?:\/\//i, 'Issuer URL must use http:// or https://')
      .optional()
      .describe(
        'Optional explicit OAuth issuer base URL (e.g., "https://mcp.example.com"). Defaults to the incoming request origin.'
      ),
    signingSecret: z
      .string()
      .min(MIN_SIGNING_SECRET_LENGTH)
      .optional()
      .describe(
        `Optional HMAC-SHA256 secret (at least ${MIN_SIGNING_SECRET_LENGTH} characters) for signing JWT access tokens. If omitted, a random secret is generated on startup.`
      ),
    requiredScopes: z
      .array(z.string().trim().min(1))
      .optional()
      .describe(
        'Optional OAuth scopes required on every incoming Bearer token to access the MCP endpoint.'
      ),
    clients: z
      .array(OAuthClientFileSchema)
      .default([])
      .describe(
        'Authorized OAuth 2.0 client_id + client_secret pairs. At least one client is required when auth.enabled is true.'
      )
  })
  .describe('Self-issued OAuth 2.0 (client_credentials) authentication configuration.');

export const TargetEntrySchema = z
  .strictObject({
    id: z
      .string()
      .trim()
      .min(1)
      .regex(TARGET_ID_REGEX, 'Target ID cannot contain whitespace or "="')
      .describe(
        'Unique instance ID passed via the injected routing parameter (must not contain whitespace or "=").'
      ),
    url: z
      .string()
      .trim()
      .url()
      .regex(/^https?:\/\//i, 'Target URL must use http:// or https://')
      .describe('Downstream MCP Streamable HTTP endpoint URL (http:// or https://).')
  })
  .describe('Downstream homogeneous MCP Streamable HTTP target.');

export const TargetsRecordSchema = z
  .record(
    z
      .string()
      .min(1)
      .regex(TARGET_ID_REGEX, 'Target ID cannot contain whitespace or "="'),
    z
      .string()
      .trim()
      .url()
      .regex(/^https?:\/\//i, 'Target URL must use http:// or https://')
  )
  .describe('Mapping from downstream target ID to its Streamable HTTP URL.');

export const UpdateTargetBodySchema = z
  .strictObject({
    url: z
      .string()
      .trim()
      .url()
      .regex(/^https?:\/\//i, 'Target URL must use http:// or https://')
      .describe('Downstream MCP Streamable HTTP endpoint URL (http:// or https://).')
  })
  .describe('Request payload for updating an existing downstream MCP target URL.');

export const TargetsFileSchema = z
  .strictObject({
    $schema: z
      .string()
      .optional()
      .describe('Optional JSON Schema URI for editor validation and agent comprehension.'),
    targets: z
      .array(TargetEntrySchema)
      .default([])
      .describe('Persisted dynamic downstream homogeneous MCP Streamable HTTP targets.')
  })
  .meta({
    title: 'mcp-route-proxy targets configuration',
    description:
      'Standalone persistent targets configuration for mcp-route-proxy dynamic target management (/api/targets).'
  });

export type TargetsFileInput = z.input<typeof TargetsFileSchema>;
export type ParsedTargetsFile = z.output<typeof TargetsFileSchema>;

export const ProxyConfigFileSchema = z
  .strictObject({
    $schema: z
      .string()
      .optional()
      .describe('Optional JSON Schema URI for editor validation and agent comprehension.'),
    host: z
      .string()
      .trim()
      .min(1)
      .default(DEFAULT_HOST)
      .describe(
        'HTTP bind host address (e.g., "127.0.0.1" for local loopback or "0.0.0.0" for all interfaces).'
      ),
    port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(DEFAULT_PORT)
      .describe('HTTP listen port (1-65535).'),
    mcpPath: z
      .string()
      .regex(/^\/.*$/, 'Must start with "/"')
      .default(DEFAULT_MCP_PATH)
      .describe('Streamable HTTP MCP endpoint path (POST/GET/DELETE).'),
    stateless: z
      .boolean()
      .default(false)
      .describe(
        'When true, runs Streamable HTTP in stateless mode without server-side session state.'
      ),
    routeParamName: z
      .string()
      .trim()
      .regex(
        ROUTE_PARAM_REGEX,
        'Must start with a letter and contain only [a-zA-Z0-9_-] (max 64 chars)'
      )
      .default(DEFAULT_ROUTE_PARAM)
      .describe(
        'Required string parameter name injected into every proxied tool inputSchema for routing.'
      ),
    routeParamDescription: z
      .string()
      .trim()
      .min(1)
      .default(DEFAULT_ROUTE_PARAM_DESCRIPTION)
      .describe('Description shown to LLM callers for the injected routing parameter.'),
    allowedHosts: z
      .array(z.string().trim().min(1))
      .optional()
      .describe(
        'Allowed HTTP Host header values (recommended when binding 0.0.0.0 or ::; overrides automatic localhost Host validation).'
      ),
    timeoutMs: z
      .number()
      .int()
      .min(1)
      .default(DEFAULT_TIMEOUT_MS)
      .describe('Downstream connect and request timeout in milliseconds.'),
    eagerConnect: z
      .boolean()
      .default(false)
      .describe(
        'When true, connects to all downstream targets eagerly at startup instead of lazily on first request.'
      ),
    targetsFile: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Optional path to the standalone JSON file storing dynamic downstream targets (defaults to targets.json in the config file directory, or ~/.mcp-route-proxy/targets.json).'
      ),
    targets: z
      .union([z.array(TargetEntrySchema), TargetsRecordSchema])
      .optional()
      .describe(
        'Optional static downstream homogeneous MCP Streamable HTTP targets (array of {id, url} or object map {"id": "url"}). When non-empty, static mode takes precedence over the dynamic targets file.'
      ),
    auth: OAuthAuthFileSchema.optional()
  })
  .meta({
    title: 'mcp-route-proxy configuration',
    description:
      'Configuration schema for mcp-route-proxy, a unified Streamable HTTP MCP multiplexer/proxy with parameter-based routing and self-issued OAuth 2.0 client_credentials authentication.'
  });

export type ProxyConfigFileInput = z.input<typeof ProxyConfigFileSchema>;
export type ParsedProxyConfigFile = z.output<typeof ProxyConfigFileSchema>;

export function generateConfigJsonSchema(
  schemaId: string | undefined = CONFIG_SCHEMA_URL
): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(ProxyConfigFileSchema, {
    io: 'input'
  }) as Record<string, unknown>;

  if (!schemaId) {
    return jsonSchema;
  }

  const { $schema, ...rest } = jsonSchema;
  return {
    ...(typeof $schema === 'string' ? { $schema } : {}),
    $id: schemaId,
    ...rest
  };
}

export function generateTargetsJsonSchema(
  schemaId: string | undefined = TARGETS_SCHEMA_URL
): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(TargetsFileSchema, {
    io: 'input'
  }) as Record<string, unknown>;

  if (!schemaId) {
    return jsonSchema;
  }

  const { $schema, ...rest } = jsonSchema;
  return {
    ...(typeof $schema === 'string' ? { $schema } : {}),
    $id: schemaId,
    ...rest
  };
}

export function generateTargetsApiSchemas(): {
  targetsFile: Record<string, unknown>;
  requests: {
    createOrUpsert: Record<string, unknown>;
    update: Record<string, unknown>;
  };
} {
  return {
    targetsFile: generateTargetsJsonSchema(),
    requests: {
      createOrUpsert: z.toJSONSchema(TargetEntrySchema, {
        io: 'input'
      }) as Record<string, unknown>,
      update: z.toJSONSchema(UpdateTargetBodySchema, {
        io: 'input'
      }) as Record<string, unknown>
    }
  };
}

export function normalizeTargetList(
  targetsInput: ParsedProxyConfigFile['targets']
): DownstreamTargetConfig[] {
  if (!targetsInput) {
    return [];
  }

  const results: DownstreamTargetConfig[] = [];
  const seenIds = new Set<string>();
  const seenUrls = new Map<string, string>();

  const addEntry = (rawId: string, rawUrl: string) => {
    const id = rawId.trim();
    if (!TARGET_ID_REGEX.test(id)) {
      throw new Error(
        `Invalid target id "${id}". IDs cannot contain whitespace or "=".`
      );
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate target id "${id}"`);
    }
    const url = validateHttpUrl(rawUrl, `target "${id}"`);
    const existingIdForUrl = seenUrls.get(url);
    if (existingIdForUrl !== undefined) {
      throw new Error(
        `Duplicate target url "${url}" (already used by target "${existingIdForUrl}")`
      );
    }
    seenIds.add(id);
    seenUrls.set(url, id);
    results.push({
      id,
      transportType: 'http',
      url
    });
  };

  if (Array.isArray(targetsInput)) {
    for (const entry of targetsInput) {
      addEntry(entry.id, entry.url);
    }
  } else {
    for (const [id, url] of Object.entries(targetsInput)) {
      addEntry(id, url);
    }
  }

  return results;
}

export function validateOAuthClients(clients: OAuthClientConfig[]): OAuthClientConfig[] {
  const seen = new Set<string>();
  return clients.map((client) => {
    const clientId = client.clientId.trim();
    if (!OAUTH_CLIENT_ID_REGEX.test(clientId)) {
      throw new Error(
        `Invalid OAuth clientId "${clientId}". Must be non-empty and must not contain ":" or whitespace.`
      );
    }
    if (!client.clientSecret || client.clientSecret.length === 0) {
      throw new Error(`OAuth client "${clientId}" must have a non-empty clientSecret.`);
    }
    if (seen.has(clientId)) {
      throw new Error(`Duplicate OAuth clientId "${clientId}"`);
    }
    seen.add(clientId);
    const scopes =
      client.scopes && client.scopes.length > 0
        ? Array.from(new Set(client.scopes.map((s) => s.trim()).filter(Boolean)))
        : undefined;
    return {
      clientId,
      clientSecret: client.clientSecret,
      ...(client.description !== undefined ? { description: client.description } : {}),
      ...(scopes && scopes.length > 0 ? { scopes } : {})
    };
  });
}

export function createDefaultConfigTemplate(): ProxyConfigFileInput {
  return {
    $schema: CONFIG_SCHEMA_URL,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    mcpPath: DEFAULT_MCP_PATH,
    stateless: false,
    routeParamName: DEFAULT_ROUTE_PARAM,
    routeParamDescription: DEFAULT_ROUTE_PARAM_DESCRIPTION,
    allowedHosts: ['127.0.0.1', 'localhost'],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    eagerConnect: false,
    auth: {
      enabled: true,
      tokenPath: DEFAULT_OAUTH_TOKEN_PATH,
      tokenTtlSeconds: DEFAULT_OAUTH_TOKEN_TTL_SECONDS,
      signingSecret: randomBytes(24).toString('hex'),
      clients: [
        {
          clientId: 'default-agent',
          clientSecret: randomBytes(16).toString('hex'),
          description: 'Default MCP client credentials'
        }
      ]
    }
  };
}

export function redactProxyConfigSecrets(config: ProxyConfig): Record<string, unknown> {
  return {
    ...config,
    ...(config.auth
      ? {
          auth: {
            ...config.auth,
            ...(config.auth.signingSecret !== undefined
              ? { signingSecret: '[REDACTED]' }
              : {}),
            clients: config.auth.clients.map((client) => ({
              ...client,
              clientSecret: '[REDACTED]'
            }))
          }
        }
      : {})
  };
}

export function validateFinalProxyConfig(config: ProxyConfig): ProxyConfig {
  const mcpPath = normalizeEndpointPath(config.mcpPath, 'mcpPath');
  if (mcpPath === HEALTH_PATH) {
    throw new Error(`mcpPath cannot be "${HEALTH_PATH}" (reserved for health check).`);
  }
  if (isReservedApiPath(mcpPath)) {
    throw new Error(
      `mcpPath cannot be "${mcpPath}" (reserved for management API under ${API_PREFIX}).`
    );
  }

  let auth: OAuthAuthConfig | undefined;
  if (config.auth) {
    const tokenPath = normalizeEndpointPath(config.auth.tokenPath, 'auth.tokenPath');
    if (
      tokenPath === mcpPath ||
      tokenPath === HEALTH_PATH ||
      isReservedApiPath(tokenPath)
    ) {
      throw new Error(
        `OAuth tokenPath "${tokenPath}" collides with reserved path (${mcpPath}, ${HEALTH_PATH}, or ${API_PREFIX}/*).`
      );
    }
    if (
      config.auth.signingSecret !== undefined &&
      config.auth.signingSecret.length < MIN_SIGNING_SECRET_LENGTH
    ) {
      throw new Error(
        `OAuth signingSecret must be at least ${MIN_SIGNING_SECRET_LENGTH} characters.`
      );
    }
    const validatedClients = validateOAuthClients(config.auth.clients);
    if (validatedClients.length === 0) {
      throw new Error(
        'OAuth authentication is enabled, so at least one client (clientId + clientSecret) must be configured.'
      );
    }
    const requiredScopes =
      config.auth.requiredScopes && config.auth.requiredScopes.length > 0
        ? Array.from(
            new Set(config.auth.requiredScopes.map((s) => s.trim()).filter(Boolean))
          )
        : undefined;

    auth = {
      tokenPath,
      tokenTtlSeconds: config.auth.tokenTtlSeconds,
      ...(config.auth.issuer !== undefined
        ? { issuer: validateIssuerUrl(config.auth.issuer) }
        : {}),
      ...(config.auth.signingSecret !== undefined
        ? { signingSecret: config.auth.signingSecret }
        : {}),
      ...(requiredScopes && requiredScopes.length > 0 ? { requiredScopes } : {}),
      clients: validatedClients
    };
  }

  return {
    ...config,
    mcpPath,
    ...(auth ? { auth } : {})
  };
}
