import { randomUUID } from 'node:crypto';
import type { Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { NextFunction, Request, Response } from 'express';
import {
  API_PREFIX,
  API_TARGETS_PATH,
  formatZodIssues,
  generateTargetsApiSchemas,
  HEALTH_PATH,
  isReservedApiPath,
  TargetEntrySchema,
  UpdateTargetBodySchema,
  validateHttpUrl
} from '../config-schema.js';
import type { TargetRouter } from '../router.js';
import { RouteParamConflictError } from '../schema.js';
import type { TargetStore } from '../target-store.js';
import type {
  DownstreamTargetConfig,
  Logger,
  ProxyConfig,
  TargetsMode
} from '../types.js';
import { createSelfIssuedOAuthController } from './auth.js';
import { createProxyMcpServer } from './proxy-server.js';

interface StreamableSession {
  server: Server;
  transport: StreamableHTTPServerTransport;
  closing: boolean;
}

export interface StartProxyHttpServerOptions {
  targetsMode?: TargetsMode;
  targetStore?: TargetStore;
}

export interface RunningProxyServer {
  host: string;
  port: number;
  mcpUrl: string;
  healthUrl: string;
  apiTargetsUrl: string;
  tokenUrl?: string;
  httpServer: NodeHttpServer;
  close(): Promise<void>;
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

function containsInitializeRequest(body: unknown): boolean {
  if (Array.isArray(body)) {
    return body.some((item) => isInitializeRequest(item));
  }
  return isInitializeRequest(body);
}

function isJsonContentTypeHeader(header: string | undefined): boolean {
  if (!header) {
    return false;
  }
  const essence = header.split(';', 1)[0]?.trim().toLowerCase();
  return essence === 'application/json';
}

function sendJsonRpcError(
  res: Response,
  statusCode: number,
  code: number,
  message: string
): void {
  if (res.headersSent) {
    return;
  }
  res.status(statusCode).json({
    jsonrpc: '2.0',
    error: { code, message },
    id: null
  });
}

function formatHostForUrl(host: string): string {
  if (host === '0.0.0.0' || host === '::') {
    return '127.0.0.1';
  }
  if (host.includes(':') && !host.startsWith('[')) {
    return `[${host}]`;
  }
  return host;
}

function sendApiError(res: Response, statusCode: number, message: string): void {
  if (res.headersSent) {
    return;
  }
  res.status(statusCode).json({ error: message });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseJsonSchemaWithUrl<T extends { url: string }>(
  rawBody: unknown,
  emptyObjectMessage: string,
  schema: {
    safeParse: (input: unknown) =>
      | { success: true; data: T }
      | { success: false; error: { issues: Parameters<typeof formatZodIssues>[0] } };
  },
  getUrlLabel: (data: T) => string
): { ok: true; data: T } | { ok: false; message: string } {
  if (!isPlainRecord(rawBody)) {
    return { ok: false, message: emptyObjectMessage };
  }

  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    return { ok: false, message: formatZodIssues(parsed.error.issues) };
  }

  try {
    return {
      ok: true,
      data: {
        ...parsed.data,
        url: validateHttpUrl(parsed.data.url, getUrlLabel(parsed.data))
      }
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    };
  }
}

function parseCreateOrUpsertTargetBody(
  rawBody: unknown
): { ok: true; target: DownstreamTargetConfig } | { ok: false; message: string } {
  const parsed = parseJsonSchemaWithUrl(
    rawBody,
    'Request body must be a JSON object with "id" and "url".',
    TargetEntrySchema,
    (data) => `target "${data.id}"`
  );
  if (!parsed.ok) {
    return parsed;
  }
  if (parsed.data.id === 'schema') {
    return {
      ok: false,
      message: 'Target id "schema" is reserved.'
    };
  }
  return {
    ok: true,
    target: {
      id: parsed.data.id,
      transportType: 'http',
      url: parsed.data.url
    }
  };
}

function parseUpdateTargetUrlBody(
  rawBody: unknown,
  targetId: string
): { ok: true; url: string } | { ok: false; message: string } {
  const parsed = parseJsonSchemaWithUrl(
    rawBody,
    'Request body must be a JSON object with "url".',
    UpdateTargetBodySchema,
    () => `target "${targetId}"`
  );
  if (!parsed.ok) {
    return parsed;
  }
  return { ok: true, url: parsed.data.url };
}

export async function startProxyHttpServer(
  config: ProxyConfig,
  router: TargetRouter,
  logger: Logger,
  options: StartProxyHttpServerOptions = {}
): Promise<RunningProxyServer> {
  const app = createMcpExpressApp({
    host: config.host,
    allowedHosts: config.allowedHosts
  });

  const targetsMode: TargetsMode =
    options.targetsMode ??
    (options.targetStore
      ? 'dynamic'
      : config.targets.length > 0
        ? 'static'
        : 'dynamic');
  const targetStore = targetsMode === 'dynamic' ? options.targetStore : undefined;
  const targetsApiSchemas = generateTargetsApiSchemas();

  const streamableSessions = new Map<string, StreamableSession>();
  let closed = false;
  let fallbackOrigin = `http://${formatHostForUrl(config.host)}:${config.port}`;
  let mutationChain: Promise<void> = Promise.resolve();

  const runSerializedMutation = <T>(fn: () => Promise<T>): Promise<T> => {
    const task = mutationChain.then(fn);
    mutationChain = task.then(
      () => undefined,
      () => undefined
    );
    return task;
  };

  const notifyToolListChanged = (): void => {
    for (const session of streamableSessions.values()) {
      if (!session.closing) {
        void session.server.sendToolListChanged().catch(() => {});
      }
    }
  };

  const rejectStaticMutation = (res: Response): boolean => {
    if (targetsMode === 'static') {
      sendApiError(
        res,
        409,
        'Server is running in static targets mode; dynamic target modification via /api/targets is disabled.'
      );
      return true;
    }
    return false;
  };

  app.get(HEALTH_PATH, (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      routeParam: config.routeParamName,
      targets: router.targetIds,
      streamableHttp: config.mcpPath,
      auth: config.auth
        ? {
            enabled: true,
            grantType: 'client_credentials',
            tokenEndpoint: config.auth.tokenPath
          }
        : {
            enabled: false
          }
    });
  });

  // Management REST API for downstream targets (no auth enforced for now)
  app.get(`${API_TARGETS_PATH}/schema`, (_req: Request, res: Response) => {
    res.json(targetsApiSchemas);
  });

  app.all(`${API_TARGETS_PATH}/schema`, (_req: Request, res: Response) => {
    res.setHeader('Allow', 'GET');
    sendApiError(res, 405, 'Method not allowed on /api/targets/schema. Use GET.');
  });

  app.get(API_TARGETS_PATH, (_req: Request, res: Response) => {
    res.json({
      mode: targetsMode,
      targetsFile: targetStore?.filePath ?? null,
      targets: router.listTargets()
    });
  });

  const findUrlConflict = (targetId: string, url: string) =>
    router
      .getTargetsConfig()
      .find((item) => item.id !== targetId && item.url === url);

  class SaveTargetError extends Error {
    constructor(cause: unknown) {
      super(cause instanceof Error ? cause.message : String(cause));
      this.name = 'SaveTargetError';
    }
  }

  const persistAndUpsert = async (
    nextTarget: DownstreamTargetConfig,
    existingPresent: boolean,
    options: { replaceUrlConflict?: boolean } = {}
  ) => {
    const probed = await router.probeTarget(nextTarget);
    try {
      if (targetStore) {
        const current = router.getTargetsConfig();
        const base = options.replaceUrlConflict
          ? current.filter(
              (item) => item.id === nextTarget.id || item.url !== nextTarget.url
            )
          : current;
        const nextTargets = existingPresent
          ? base.map((item) => (item.id === nextTarget.id ? nextTarget : item))
          : [...base, nextTarget];
        try {
          await targetStore.save(nextTargets);
        } catch (saveError) {
          throw new SaveTargetError(saveError);
        }
      }

      const outcome = await router.upsertTarget(nextTarget, {
        ...options,
        probed
      });
      return {
        statusCode: outcome.action === 'created' ? 201 : 200,
        status: outcome.action,
        target: router.getTarget(nextTarget.id)!,
        toolsAvailabilityChanged: outcome.toolsAvailabilityChanged,
        ...(outcome.replacedIds ? { replacedIds: outcome.replacedIds } : {})
      };
    } catch (error) {
      await probed.client.close().catch(() => {});
      throw error;
    }
  };

  const sendProbeOrSaveError = (
    res: Response,
    routeLabel: string,
    targetId: string,
    targetUrl: string,
    error: unknown
  ): void => {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RouteParamConflictError) {
      sendApiError(res, 409, message);
      return;
    }
    if (error instanceof SaveTargetError) {
      logger.error(`API ${routeLabel} error: ${message}`);
      sendApiError(res, 500, 'Failed to save downstream target');
      return;
    }
    logger.warn(
      `API ${routeLabel} probe failed for target "${targetId}" (${targetUrl}): ${message}`
    );
    sendApiError(
      res,
      502,
      `Failed to probe downstream target "${targetId}" at "${targetUrl}": ${message}`
    );
  };

  app.post(API_TARGETS_PATH, async (req: Request, res: Response) => {
    if (rejectStaticMutation(res)) {
      return;
    }

    const parsed = parseCreateOrUpsertTargetBody(req.body);
    if (!parsed.ok) {
      sendApiError(res, 400, parsed.message);
      return;
    }

    try {
      const result = await runSerializedMutation(async () => {
        const existing = router.getTarget(parsed.target.id);
        if (existing && existing.url === parsed.target.url) {
          return {
            statusCode: 200,
            status: 'unchanged' as const,
            target: existing,
            toolsAvailabilityChanged: false
          };
        }
        return persistAndUpsert(parsed.target, Boolean(existing), {
          replaceUrlConflict: true
        });
      });

      if (result.toolsAvailabilityChanged) {
        notifyToolListChanged();
      }

      res.status(result.statusCode).json({
        status: result.status,
        target: result.target,
        ...(result.replacedIds ? { replacedIds: result.replacedIds } : {})
      });
    } catch (error) {
      sendProbeOrSaveError(
        res,
        `POST ${API_TARGETS_PATH}`,
        parsed.target.id,
        parsed.target.url,
        error
      );
    }
  });

  app.get(`${API_TARGETS_PATH}/:id`, (req: Request, res: Response) => {
    const id = getSingleHeader(req.params.id);
    const target = id ? router.getTarget(id) : undefined;
    if (!target) {
      sendApiError(res, 404, `Target "${id ?? ''}" not found`);
      return;
    }
    res.json({ target });
  });

  app.put(`${API_TARGETS_PATH}/:id`, async (req: Request, res: Response) => {
    if (rejectStaticMutation(res)) {
      return;
    }

    const id = getSingleHeader(req.params.id);
    if (!id) {
      sendApiError(res, 400, 'Missing target id');
      return;
    }

    const parsed = parseUpdateTargetUrlBody(req.body, id);
    if (!parsed.ok) {
      sendApiError(res, 400, parsed.message);
      return;
    }

    try {
      const result = await runSerializedMutation(async () => {
        const existing = router.getTarget(id);
        if (!existing) {
          return { kind: 'not_found' as const };
        }
        if (existing.url === parsed.url) {
          return {
            kind: 'ok' as const,
            status: 'unchanged' as const,
            target: existing
          };
        }
        const urlConflict = findUrlConflict(id, parsed.url);
        if (urlConflict) {
          return {
            kind: 'conflict' as const,
            message: `Target url "${parsed.url}" is already used by target "${urlConflict.id}".`
          };
        }

        const upserted = await persistAndUpsert(
          { id, transportType: 'http', url: parsed.url },
          true
        );
        return {
          kind: 'ok' as const,
          status: upserted.status,
          target: upserted.target,
          toolsAvailabilityChanged: upserted.toolsAvailabilityChanged
        };
      });

      if (result.kind === 'not_found') {
        sendApiError(res, 404, `Target "${id}" not found`);
        return;
      }
      if (result.kind === 'conflict') {
        sendApiError(res, 409, result.message);
        return;
      }

      if (result.toolsAvailabilityChanged) {
        notifyToolListChanged();
      }

      res.json({
        status: result.status,
        target: result.target
      });
    } catch (error) {
      sendProbeOrSaveError(
        res,
        `PUT ${API_TARGETS_PATH}/${id}`,
        id,
        parsed.url,
        error
      );
    }
  });

  app.delete(`${API_TARGETS_PATH}/:id`, async (req: Request, res: Response) => {
    if (rejectStaticMutation(res)) {
      return;
    }

    const id = getSingleHeader(req.params.id);
    if (!id) {
      sendApiError(res, 400, 'Missing target id');
      return;
    }

    try {
      const result = await runSerializedMutation(async () => {
        const existing = router.getTarget(id);
        if (!existing) {
          return { found: false as const };
        }

        if (targetStore) {
          const nextTargets = router
            .getTargetsConfig()
            .filter((item) => item.id !== id);
          await targetStore.save(nextTargets);
        }

        const outcome = await router.removeTarget(id);
        return {
          found: true as const,
          toolsAvailabilityChanged: outcome.toolsAvailabilityChanged
        };
      });

      if (!result.found) {
        sendApiError(res, 404, `Target "${id}" not found`);
        return;
      }

      if (result.toolsAvailabilityChanged) {
        notifyToolListChanged();
      }

      res.json({
        status: 'deleted',
        id
      });
    } catch (error) {
      logger.error(
        `API DELETE ${API_TARGETS_PATH}/${id} error: ${error instanceof Error ? error.message : String(error)}`
      );
      sendApiError(res, 500, 'Failed to delete downstream target');
    }
  });

  app.post(`${API_TARGETS_PATH}/:id/reconnect`, async (req: Request, res: Response) => {
    const id = getSingleHeader(req.params.id);
    if (!id) {
      sendApiError(res, 404, 'Target "" not found');
      return;
    }

    try {
      const outcome = await runSerializedMutation(async () => {
        if (!router.getTarget(id)) {
          return { kind: 'not_found' as const };
        }
        const prevToolsSignature = router.getToolsSignature();
        const target = await router.reconnectTarget(id);
        return {
          kind: 'ok' as const,
          target,
          toolsChanged: router.getToolsSignature() !== prevToolsSignature
        };
      });

      if (outcome.kind === 'not_found') {
        sendApiError(res, 404, `Target "${id}" not found`);
        return;
      }

      if (outcome.toolsChanged) {
        notifyToolListChanged();
      }

      res.json({
        status: 'connected',
        target: outcome.target
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(error instanceof RouteParamConflictError ? 409 : 502).json({
        error: message,
        target: router.getTarget(id) ?? null
      });
    }
  });

  app.all(API_TARGETS_PATH, (_req: Request, res: Response) => {
    res.setHeader('Allow', 'GET, POST');
    sendApiError(res, 405, 'Method not allowed on /api/targets. Use GET or POST.');
  });

  app.all(`${API_TARGETS_PATH}/:id`, (_req: Request, res: Response) => {
    res.setHeader('Allow', 'GET, PUT, DELETE');
    sendApiError(
      res,
      405,
      'Method not allowed on /api/targets/:id. Use GET, PUT, or DELETE.'
    );
  });

  app.all(`${API_TARGETS_PATH}/:id/reconnect`, (_req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    sendApiError(
      res,
      405,
      'Method not allowed on /api/targets/:id/reconnect. Use POST.'
    );
  });

  app.use(API_PREFIX, (_req: Request, res: Response) => {
    sendApiError(res, 404, 'API endpoint not found');
  });

  if (config.auth) {
    const oauth = createSelfIssuedOAuthController(config.auth, () => fallbackOrigin);
    oauth.installMetadataAndTokenRoutes(app, config.mcpPath);
    app.all(config.mcpPath, oauth.createMcpAuthMiddleware(config.mcpPath));
  }

  // Streamable HTTP endpoint (stateful by default, stateless when --stateless is set)
  app.post(config.mcpPath, async (req: Request, res: Response) => {
    try {
      if (config.stateless) {
        const server = createProxyMcpServer(router);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined
        });
        res.on('close', () => {
          void transport.close().catch(() => {});
          void server.close().catch(() => {});
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      const sessionId = getSingleHeader(req.headers['mcp-session-id']);
      if (sessionId) {
        const existing = streamableSessions.get(sessionId);
        if (!existing) {
          sendJsonRpcError(res, 404, -32001, `Session not found: ${sessionId}`);
          return;
        }
        await existing.transport.handleRequest(req, res, req.body);
        return;
      }

      if (!isJsonContentTypeHeader(getSingleHeader(req.headers['content-type']))) {
        sendJsonRpcError(
          res,
          415,
          -32000,
          'Unsupported Media Type: Content-Type must be application/json'
        );
        return;
      }

      if (!containsInitializeRequest(req.body)) {
        sendJsonRpcError(
          res,
          400,
          -32000,
          'Bad Request: No valid session ID provided'
        );
        return;
      }

      const server = createProxyMcpServer(router);
      let session: StreamableSession | undefined;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          if (!closed && session) {
            streamableSessions.set(sid, session);
          }
        },
        onsessionclosed: (sid) => {
          streamableSessions.delete(sid);
        }
      });

      session = { server, transport, closing: false };
      transport.onclose = () => {
        if (session?.closing) {
          return;
        }
        if (session) {
          session.closing = true;
        }
        const sid = transport.sessionId;
        if (sid) {
          streamableSessions.delete(sid);
        }
        void server.close().catch(() => {});
      };

      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        if (!transport.sessionId || closed) {
          session.closing = true;
          if (transport.sessionId) {
            streamableSessions.delete(transport.sessionId);
          }
          await Promise.allSettled([transport.close(), server.close()]);
        }
      } catch (error) {
        session.closing = true;
        if (transport.sessionId) {
          streamableSessions.delete(transport.sessionId);
        }
        await Promise.allSettled([transport.close(), server.close()]);
        throw error;
      }
    } catch (error) {
      logger.error(
        `Streamable HTTP POST error: ${error instanceof Error ? error.message : String(error)}`
      );
      sendJsonRpcError(res, 500, -32603, 'Internal server error');
    }
  });

  app.get(config.mcpPath, async (req: Request, res: Response) => {
    if (config.stateless) {
      sendJsonRpcError(
        res,
        405,
        -32000,
        'Method Not Allowed: GET SSE stream is disabled in stateless mode'
      );
      return;
    }

    const sessionId = getSingleHeader(req.headers['mcp-session-id']);
    if (!sessionId) {
      sendJsonRpcError(res, 400, -32000, 'Missing Mcp-Session-Id header');
      return;
    }
    const existing = streamableSessions.get(sessionId);
    if (!existing) {
      sendJsonRpcError(res, 404, -32001, `Session not found: ${sessionId}`);
      return;
    }

    try {
      await existing.transport.handleRequest(req, res);
    } catch (error) {
      logger.error(
        `Streamable HTTP GET error: ${error instanceof Error ? error.message : String(error)}`
      );
      sendJsonRpcError(res, 500, -32603, 'Internal server error');
    }
  });

  app.delete(config.mcpPath, async (req: Request, res: Response) => {
    if (config.stateless) {
      sendJsonRpcError(
        res,
        405,
        -32000,
        'Method Not Allowed: DELETE session is disabled in stateless mode'
      );
      return;
    }

    const sessionId = getSingleHeader(req.headers['mcp-session-id']);
    if (!sessionId) {
      sendJsonRpcError(res, 400, -32000, 'Missing Mcp-Session-Id header');
      return;
    }
    const existing = streamableSessions.get(sessionId);
    if (!existing) {
      sendJsonRpcError(res, 404, -32001, `Session not found: ${sessionId}`);
      return;
    }

    try {
      await existing.transport.handleRequest(req, res);
    } catch (error) {
      logger.error(
        `Streamable HTTP DELETE error: ${error instanceof Error ? error.message : String(error)}`
      );
      sendJsonRpcError(res, 500, -32603, 'Internal server error');
    }
  });

  app.all(config.mcpPath, (_req: Request, res: Response) => {
    res.setHeader('Allow', 'GET, POST, DELETE');
    sendJsonRpcError(res, 405, -32000, 'Method not allowed.');
  });

  // Return structured JSON errors on body-parser or middleware failures.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      return;
    }
    const errRecord = err as { type?: unknown; status?: unknown; message?: unknown };
    const isApiRequest = isReservedApiPath(req.path);

    if (err instanceof SyntaxError || errRecord?.type === 'entity.parse.failed') {
      if (isApiRequest) {
        sendApiError(res, 400, 'Parse error: Invalid JSON');
      } else {
        sendJsonRpcError(res, 400, -32700, 'Parse error: Invalid JSON');
      }
      return;
    }
    if (errRecord?.type === 'entity.too.large' || errRecord?.status === 413) {
      if (isApiRequest) {
        sendApiError(res, 413, 'Payload Too Large');
      } else {
        sendJsonRpcError(res, 413, -32000, 'Payload Too Large');
      }
      return;
    }
    const status = typeof errRecord?.status === 'number' ? errRecord.status : 500;
    const message =
      typeof errRecord?.message === 'string' ? errRecord.message : 'Internal server error';
    if (isApiRequest) {
      sendApiError(res, status, message);
    } else {
      sendJsonRpcError(res, status, -32603, message);
    }
  });

  const httpServer = await new Promise<NodeHttpServer>((resolve, reject) => {
    const srv = app.listen(config.port, config.host, () => resolve(srv));
    srv.once('error', reject);
  });

  const address = httpServer.address() as AddressInfo;
  const boundPort = address.port;
  const urlHost = formatHostForUrl(config.host);
  fallbackOrigin = `http://${urlHost}:${boundPort}`;

  const mcpUrl = `${fallbackOrigin}${config.mcpPath}`;
  const healthUrl = `${fallbackOrigin}${HEALTH_PATH}`;
  const apiTargetsUrl = `${fallbackOrigin}${API_TARGETS_PATH}`;
  const tokenUrl = config.auth ? `${fallbackOrigin}${config.auth.tokenPath}` : undefined;

  return {
    host: config.host,
    port: boundPort,
    mcpUrl,
    healthUrl,
    apiTargetsUrl,
    ...(tokenUrl ? { tokenUrl } : {}),
    httpServer,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;

      const streamableCloses = Array.from(streamableSessions.values()).map(
        async (session) => {
          session.closing = true;
          await Promise.allSettled([session.transport.close(), session.server.close()]);
        }
      );
      streamableSessions.clear();

      await Promise.allSettled(streamableCloses);

      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
        httpServer.closeAllConnections?.();
      });

      await router.close();
    }
  };
}
