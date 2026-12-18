import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { checkResourceAllowed } from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response
} from 'express';
import type { OAuthAuthConfig, OAuthClientConfig } from '../types.js';

const AUTHORIZE_PATH = '/oauth/authorize';

interface JwtHeader {
  alg?: unknown;
  typ?: unknown;
}

interface JwtPayload {
  iss?: unknown;
  sub?: unknown;
  client_id?: unknown;
  iat?: unknown;
  exp?: unknown;
  jti?: unknown;
  scope?: unknown;
  resource?: unknown;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function safeEqualStrings(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64url');
}

function parseJsonBase64Url<T>(segment: string): T | null {
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function getSingleHeader(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0];
  }
  return undefined;
}

function resolveRequestOrigin(req: Request, fallbackOrigin?: string): string {
  const protocol = req.protocol === 'https' ? 'https' : 'http';
  const host = req.get('host')?.trim();
  if (host) {
    try {
      return new URL(`${protocol}://${host}`).origin;
    } catch {
      // Fall back to the server's bound origin if Host header is malformed.
    }
  }
  return fallbackOrigin ?? 'http://127.0.0.1';
}

function sendOAuthError(
  res: Response,
  statusCode: number,
  error: string,
  errorDescription: string
): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.status(statusCode).json({
    error,
    error_description: errorDescription
  });
}

function parseBasicAuthHeader(
  header: string
): { ok: true; clientId: string; clientSecret: string } | { ok: false; message: string } {
  const spaceIdx = header.indexOf(' ');
  if (spaceIdx <= 0) {
    return { ok: false, message: 'Malformed Authorization header' };
  }
  const scheme = header.slice(0, spaceIdx).toLowerCase();
  if (scheme !== 'basic') {
    return { ok: false, message: 'Unsupported Authorization scheme; expected Basic' };
  }

  const encoded = header.slice(spaceIdx + 1).trim();
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    return { ok: false, message: 'Invalid Base64 in Basic Authorization header' };
  }

  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const colonIdx = decoded.indexOf(':');
  if (colonIdx <= 0) {
    return { ok: false, message: 'Basic credentials must be formatted as client_id:client_secret' };
  }

  const clientId = decoded.slice(0, colonIdx);
  const clientSecret = decoded.slice(colonIdx + 1);
  if (!clientId || !clientSecret) {
    return { ok: false, message: 'Basic credentials must include non-empty client_id and client_secret' };
  }

  return { ok: true, clientId, clientSecret };
}

function collectSupportedScopes(config: OAuthAuthConfig): string[] | undefined {
  const scopes = new Set<string>();
  for (const s of config.requiredScopes ?? []) {
    scopes.add(s);
  }
  for (const client of config.clients) {
    for (const s of client.scopes ?? []) {
      scopes.add(s);
    }
  }
  return scopes.size > 0 ? Array.from(scopes) : undefined;
}

export interface SelfIssuedOAuthController {
  readonly tokenPath: string;
  readonly verifier: OAuthTokenVerifier;
  installMetadataAndTokenRoutes(app: express.Express, mcpPath: string): void;
  createMcpAuthMiddleware(mcpPath: string): RequestHandler;
}

export function createSelfIssuedOAuthController(
  config: OAuthAuthConfig,
  getFallbackOrigin: () => string
): SelfIssuedOAuthController {
  const signingKey = config.signingSecret
    ? Buffer.from(config.signingSecret, 'utf8')
    : randomBytes(32);

  const clientsById = new Map<string, OAuthClientConfig>();
  for (const client of config.clients) {
    clientsById.set(client.clientId, client);
  }

  const supportedScopes = collectSupportedScopes(config);

  const signAccessToken = (params: {
    issuer: string;
    clientId: string;
    scopes: string[];
    resource?: string;
  }): { accessToken: string; expiresIn: number } => {
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresIn = config.tokenTtlSeconds;

    const header = { alg: 'HS256', typ: 'JWT' };
    const payload: Record<string, unknown> = {
      iss: params.issuer,
      sub: params.clientId,
      client_id: params.clientId,
      iat: nowSec,
      exp: nowSec + expiresIn,
      jti: randomUUID()
    };
    if (params.scopes.length > 0) {
      payload.scope = params.scopes.join(' ');
    }
    if (params.resource) {
      payload.resource = params.resource;
    }

    const encodedHeader = toBase64Url(JSON.stringify(header));
    const encodedPayload = toBase64Url(JSON.stringify(payload));
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = createHmac('sha256', signingKey)
      .update(signingInput, 'utf8')
      .digest('base64url');

    return {
      accessToken: `${signingInput}.${signature}`,
      expiresIn
    };
  };

  const verifier: OAuthTokenVerifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const parts = token.split('.');
      if (parts.length !== 3) {
        throw new InvalidTokenError('Malformed JWT access token');
      }
      const [headerB64, payloadB64, sigB64] = parts;
      if (!headerB64 || !payloadB64 || !sigB64) {
        throw new InvalidTokenError('Malformed JWT access token');
      }

      const signingInput = `${headerB64}.${payloadB64}`;
      const expectedSig = createHmac('sha256', signingKey)
        .update(signingInput, 'utf8')
        .digest();

      let providedSig: Buffer;
      try {
        providedSig = Buffer.from(sigB64, 'base64url');
      } catch {
        throw new InvalidTokenError('Invalid JWT signature encoding');
      }

      if (
        providedSig.length !== expectedSig.length ||
        !timingSafeEqual(providedSig, expectedSig) ||
        providedSig.toString('base64url') !== sigB64
      ) {
        throw new InvalidTokenError('Invalid access token signature');
      }

      const header = parseJsonBase64Url<JwtHeader>(headerB64);
      if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') {
        throw new InvalidTokenError('Unsupported JWT header');
      }

      const payload = parseJsonBase64Url<JwtPayload>(payloadB64);
      if (!payload || typeof payload !== 'object') {
        throw new InvalidTokenError('Invalid JWT payload');
      }

      if (
        typeof payload.client_id !== 'string' ||
        !clientsById.has(payload.client_id)
      ) {
        throw new InvalidTokenError('Unknown or revoked OAuth client');
      }

      if (config.issuer !== undefined && payload.iss !== config.issuer) {
        throw new InvalidTokenError('Token issuer mismatch');
      }

      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
        throw new InvalidTokenError('Token missing numeric exp claim');
      }
      if (payload.exp <= Math.floor(Date.now() / 1000)) {
        throw new InvalidTokenError('Token has expired');
      }

      const scopes =
        typeof payload.scope === 'string' && payload.scope.trim().length > 0
          ? payload.scope.trim().split(/\s+/)
          : [];

      let resource: URL | undefined;
      if (typeof payload.resource === 'string' && payload.resource.length > 0) {
        try {
          resource = new URL(payload.resource);
        } catch {
          throw new InvalidTokenError('Token contains invalid resource claim');
        }
      }

      return {
        token,
        clientId: payload.client_id,
        scopes,
        expiresAt: payload.exp,
        ...(resource ? { resource } : {}),
        extra: {
          sub: typeof payload.sub === 'string' ? payload.sub : payload.client_id,
          ...(typeof payload.iss === 'string' ? { iss: payload.iss } : {}),
          ...(typeof payload.jti === 'string' ? { jti: payload.jti } : {})
        }
      };
    }
  };

  const resolveIssuerUrl = (req: Request): string => {
    return config.issuer ?? resolveRequestOrigin(req, getFallbackOrigin());
  };

  const resolveResourceUrl = (req: Request, mcpPath: string): URL => {
    const base = resolveIssuerUrl(req);
    return new URL(`${base}${mcpPath}`);
  };

  const installMetadataAndTokenRoutes = (app: express.Express, mcpPath: string): void => {
    const buildAuthorizationServerMetadata = (req: Request) => {
      const issuerUrl = resolveIssuerUrl(req);
      return {
        issuer: issuerUrl,
        authorization_endpoint: `${issuerUrl}${AUTHORIZE_PATH}`,
        token_endpoint: `${issuerUrl}${config.tokenPath}`,
        response_types_supported: [] as string[],
        grant_types_supported: ['client_credentials'],
        token_endpoint_auth_methods_supported: [
          'client_secret_basic',
          'client_secret_post'
        ],
        ...(supportedScopes ? { scopes_supported: supportedScopes } : {})
      };
    };

    const buildProtectedResourceMetadata = (req: Request) => {
      const issuerUrl = resolveIssuerUrl(req);
      return {
        resource: resolveResourceUrl(req, mcpPath).href,
        authorization_servers: [issuerUrl],
        bearer_methods_supported: ['header'],
        ...(supportedScopes ? { scopes_supported: supportedScopes } : {})
      };
    };

    // RFC 9728 Protected Resource Metadata (path-specific and root fallback)
    app.use('/.well-known/oauth-protected-resource', (req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      if (req.path !== '/' && req.path !== mcpPath) {
        next();
        return;
      }
      res.json(buildProtectedResourceMetadata(req));
    });

    // RFC 8414 Authorization Server Metadata
    app.get('/.well-known/oauth-authorization-server', (req: Request, res: Response) => {
      res.json(buildAuthorizationServerMetadata(req));
    });

    // Explicit response for unsupported authorization_code browser endpoint
    app.get(AUTHORIZE_PATH, (_req: Request, res: Response) => {
      sendOAuthError(
        res,
        400,
        'unsupported_response_type',
        `This OAuth server only supports grant_type=client_credentials at POST ${config.tokenPath}.`
      );
    });

    // RFC 6749 OAuth 2.0 Token Endpoint (client_credentials)
    app.post(
      config.tokenPath,
      express.urlencoded({ extended: false }),
      (req: Request, res: Response) => {
        const body =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};

        const authHeader = getSingleHeader(req.headers.authorization);
        const hasBodyClientCreds =
          body.client_id !== undefined || body.client_secret !== undefined;
        const bodyClientId =
          typeof body.client_id === 'string' ? body.client_id : undefined;
        const bodyClientSecret =
          typeof body.client_secret === 'string' ? body.client_secret : undefined;

        let providedClientId: string;
        let providedClientSecret: string;
        let usedBasicAuth = false;

        if (authHeader !== undefined) {
          usedBasicAuth = true;
          if (hasBodyClientCreds) {
            sendOAuthError(
              res,
              400,
              'invalid_request',
              'Client credentials must not be provided in both Authorization header and request body.'
            );
            return;
          }
          const parsedBasic = parseBasicAuthHeader(authHeader);
          if (!parsedBasic.ok) {
            res.setHeader('WWW-Authenticate', 'Basic realm="mcp-route-proxy"');
            sendOAuthError(res, 401, 'invalid_client', parsedBasic.message);
            return;
          }
          providedClientId = parsedBasic.clientId;
          providedClientSecret = parsedBasic.clientSecret;
        } else {
          if (!bodyClientId || !bodyClientSecret) {
            sendOAuthError(
              res,
              401,
              'invalid_client',
              'Missing client_id or client_secret (use HTTP Basic auth or form fields).'
            );
            return;
          }
          providedClientId = bodyClientId;
          providedClientSecret = bodyClientSecret;
        }

        const matchedClient = clientsById.get(providedClientId);
        if (!matchedClient || !safeEqualStrings(providedClientSecret, matchedClient.clientSecret)) {
          if (usedBasicAuth) {
            res.setHeader('WWW-Authenticate', 'Basic realm="mcp-route-proxy"');
          }
          sendOAuthError(res, 401, 'invalid_client', 'Invalid client_id or client_secret.');
          return;
        }

        const grantType =
          typeof body.grant_type === 'string' ? body.grant_type.trim() : undefined;
        if (!grantType) {
          sendOAuthError(res, 400, 'invalid_request', 'Missing grant_type parameter.');
          return;
        }
        if (grantType !== 'client_credentials') {
          sendOAuthError(
            res,
            400,
            'unsupported_grant_type',
            `Unsupported grant_type "${grantType}". Only "client_credentials" is supported.`
          );
          return;
        }

        const rawScope = typeof body.scope === 'string' ? body.scope.trim() : undefined;
        let grantedScopes: string[];
        if (rawScope && rawScope.length > 0) {
          const requestedScopes = Array.from(new Set(rawScope.split(/\s+/)));
          if (matchedClient.scopes) {
            const allowed = new Set(matchedClient.scopes);
            const disallowed = requestedScopes.filter((s) => !allowed.has(s));
            if (disallowed.length > 0) {
              sendOAuthError(
                res,
                400,
                'invalid_scope',
                `Requested scope(s) not permitted for client "${matchedClient.clientId}": ${disallowed.join(', ')}`
              );
              return;
            }
          }
          grantedScopes = requestedScopes;
        } else if (matchedClient.scopes) {
          grantedScopes = matchedClient.scopes;
        } else if (config.requiredScopes) {
          grantedScopes = config.requiredScopes;
        } else {
          grantedScopes = [];
        }

        let resourceParam: string | undefined;
        if (body.resource !== undefined) {
          if (typeof body.resource !== 'string' || body.resource.trim().length === 0) {
            sendOAuthError(res, 400, 'invalid_target', 'Invalid resource parameter.');
            return;
          }
          try {
            const parsedResource = new URL(body.resource.trim());
            if (parsedResource.protocol !== 'http:' && parsedResource.protocol !== 'https:') {
              sendOAuthError(
                res,
                400,
                'invalid_target',
                'Resource indicator must use http:// or https://.'
              );
              return;
            }
            if (parsedResource.hash) {
              sendOAuthError(
                res,
                400,
                'invalid_target',
                'Resource indicator must not contain a URL fragment.'
              );
              return;
            }
            resourceParam = body.resource.trim();
          } catch {
            sendOAuthError(res, 400, 'invalid_target', 'Resource indicator must be a valid URL.');
            return;
          }
        }

        const { accessToken, expiresIn } = signAccessToken({
          issuer: resolveIssuerUrl(req),
          clientId: matchedClient.clientId,
          scopes: grantedScopes,
          ...(resourceParam ? { resource: resourceParam } : {})
        });

        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        res.status(200).json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: expiresIn,
          ...(grantedScopes.length > 0 ? { scope: grantedScopes.join(' ') } : {})
        });
      }
    );

    app.all(config.tokenPath, (_req: Request, res: Response) => {
      res.setHeader('Allow', 'POST');
      sendOAuthError(
        res,
        405,
        'invalid_request',
        `Method not allowed on ${config.tokenPath}. Use POST.`
      );
    });
  };

  const createMcpAuthMiddleware = (mcpPath: string): RequestHandler => {
    return (req: Request, res: Response, next: NextFunction) => {
      const resourceServerUrl = resolveResourceUrl(req, mcpPath);
      const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);

      const requestScopedVerifier: OAuthTokenVerifier = {
        async verifyAccessToken(token: string): Promise<AuthInfo> {
          const authInfo = await verifier.verifyAccessToken(token);
          if (
            authInfo.resource &&
            !checkResourceAllowed({
              requestedResource: resourceServerUrl,
              configuredResource: authInfo.resource
            })
          ) {
            throw new InvalidTokenError('Token was not issued for this resource');
          }
          return authInfo;
        }
      };

      const middleware = requireBearerAuth({
        verifier: requestScopedVerifier,
        requiredScopes: config.requiredScopes ?? [],
        resourceMetadataUrl
      });

      void middleware(req, res, next);
    };
  };

  return {
    tokenPath: config.tokenPath,
    verifier,
    installMetadataAndTokenRoutes,
    createMcpAuthMiddleware
  };
}
