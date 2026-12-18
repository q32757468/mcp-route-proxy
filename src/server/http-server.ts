import { randomUUID } from 'node:crypto';
import type { Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { NextFunction, Request, Response } from 'express';
import type { TargetRouter } from '../router.js';
import type { Logger, ProxyConfig } from '../types.js';
import { createProxyMcpServer } from './proxy-server.js';

interface StreamableSession {
  server: Server;
  transport: StreamableHTTPServerTransport;
  closing: boolean;
}

interface SseSession {
  server: Server;
  transport: SSEServerTransport;
  closing: boolean;
}

const HEALTH_PATH = '/health';

export interface RunningProxyServer {
  host: string;
  port: number;
  mcpUrl: string;
  sseUrl?: string;
  healthUrl: string;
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

export async function startProxyHttpServer(
  config: ProxyConfig,
  router: TargetRouter,
  logger: Logger
): Promise<RunningProxyServer> {
  const app = createMcpExpressApp({
    host: config.host,
    allowedHosts: config.allowedHosts
  });

  const streamableSessions = new Map<string, StreamableSession>();
  const sseSessions = new Map<string, SseSession>();
  let closed = false;

  app.get(HEALTH_PATH, (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      routeParam: config.routeParamName,
      targets: router.targetIds,
      streamableHttp: config.mcpPath,
      sse: config.enableSse ? config.ssePath : null
    });
  });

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

  // Legacy SSE endpoints (for older MCP clients)
  if (config.enableSse) {
    app.get(config.ssePath, async (_req: Request, res: Response) => {
      if (closed) {
        res.status(503).send('Server is shutting down');
        return;
      }

      const transport = new SSEServerTransport(config.messagesPath, res);
      const server = createProxyMcpServer(router);
      const session: SseSession = { server, transport, closing: false };
      const sessionId = transport.sessionId;

      const cleanupSession = () => {
        sseSessions.delete(sessionId);
        if (!session.closing) {
          session.closing = true;
          void server.close().catch(() => {});
        }
      };

      // Register before connect() because connect() immediately sends the endpoint event.
      sseSessions.set(sessionId, session);
      transport.onclose = cleanupSession;
      res.on('close', cleanupSession);

      try {
        await server.connect(transport);
        if (closed) {
          session.closing = true;
          sseSessions.delete(sessionId);
          await Promise.allSettled([transport.close(), server.close()]);
        }
      } catch (error) {
        session.closing = true;
        sseSessions.delete(sessionId);
        await Promise.allSettled([transport.close(), server.close()]);
        logger.error(
          `SSE GET error: ${error instanceof Error ? error.message : String(error)}`
        );
        if (!res.headersSent) {
          res.status(500).send('Failed to establish SSE connection');
        }
      }
    });

    app.post(config.messagesPath, async (req: Request, res: Response) => {
      const sessionId =
        typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
      if (!sessionId) {
        res.status(400).send('Missing sessionId query parameter');
        return;
      }

      const session = sseSessions.get(sessionId);
      if (!session) {
        res.status(404).send(`No active SSE session found for sessionId: ${sessionId}`);
        return;
      }

      try {
        await session.transport.handlePostMessage(req, res, req.body);
      } catch (error) {
        logger.error(
          `SSE POST error: ${error instanceof Error ? error.message : String(error)}`
        );
        if (!res.headersSent) {
          res.status(500).send('Failed to handle SSE message');
        }
      }
    });
  }

  // Return structured JSON-RPC errors instead of Express default HTML on body-parser failures.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      return;
    }
    const errRecord = err as { type?: unknown; status?: unknown; message?: unknown };
    if (err instanceof SyntaxError || errRecord?.type === 'entity.parse.failed') {
      sendJsonRpcError(res, 400, -32700, 'Parse error: Invalid JSON');
      return;
    }
    if (errRecord?.type === 'entity.too.large' || errRecord?.status === 413) {
      sendJsonRpcError(res, 413, -32000, 'Payload Too Large');
      return;
    }
    const status = typeof errRecord?.status === 'number' ? errRecord.status : 500;
    const message =
      typeof errRecord?.message === 'string' ? errRecord.message : 'Internal server error';
    sendJsonRpcError(res, status, -32603, message);
  });

  const httpServer = await new Promise<NodeHttpServer>((resolve, reject) => {
    const srv = app.listen(config.port, config.host, () => resolve(srv));
    srv.once('error', reject);
  });

  const address = httpServer.address() as AddressInfo;
  const boundPort = address.port;
  const urlHost = formatHostForUrl(config.host);
  const mcpUrl = `http://${urlHost}:${boundPort}${config.mcpPath}`;
  const sseUrl = config.enableSse
    ? `http://${urlHost}:${boundPort}${config.ssePath}`
    : undefined;
  const healthUrl = `http://${urlHost}:${boundPort}${HEALTH_PATH}`;

  return {
    host: config.host,
    port: boundPort,
    mcpUrl,
    sseUrl,
    healthUrl,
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

      const sseCloses = Array.from(sseSessions.values()).map(async (session) => {
        session.closing = true;
        await Promise.allSettled([session.transport.close(), session.server.close()]);
      });
      sseSessions.clear();

      await Promise.allSettled([...streamableCloses, ...sseCloses]);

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
