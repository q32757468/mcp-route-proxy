import { spawn } from 'node:child_process';
import type { Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { TargetRouter } from '../src/router.js';
import { startProxyHttpServer } from '../src/server/http-server.js';
import type { Logger, ProxyConfig } from '../src/types.js';

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {}
};

interface MockDownstreamHandle {
  id: string;
  port: number;
  url: string;
  store: Map<string, string>;
  close(): Promise<void>;
}

function createMockMcpServer(instanceId: string, store: Map<string, string>): Server {
  const server = new Server(
    { name: `mock-${instanceId}`, version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'set_value',
        description: 'Stores a key-value pair',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Record key (intentionally named id)' },
            value: { type: 'string' }
          },
          required: ['id', 'value']
        }
      },
      {
        name: 'get_value',
        description: 'Reads a value by key',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' }
          },
          required: ['id']
        }
      },
      {
        name: 'ping_instance',
        description: 'No-arg tool returning the downstream instance id',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      }
    ]
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const allowedKeys: Record<string, string[]> = {
      set_value: ['id', 'value'],
      get_value: ['id'],
      ping_instance: []
    };
    const expected = allowedKeys[req.params.name];
    if (!expected) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${req.params.name}` }]
      };
    }

    // Enforce strict schema to ensure proxy stripped mcp_instance_id cleanly!
    for (const key of Object.keys(args)) {
      if (!expected.includes(key)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Unexpected extra argument: ${key}` }]
        };
      }
    }

    if (req.params.name === 'set_value') {
      const id = String(args.id ?? '');
      const value = String(args.value ?? '');
      store.set(id, value);
      return {
        content: [{ type: 'text', text: `${instanceId}:set:${id}=${value}` }]
      };
    }

    if (req.params.name === 'get_value') {
      const id = String(args.id ?? '');
      const val = store.get(id) ?? '<missing>';
      return {
        content: [{ type: 'text', text: `${instanceId}:get:${id}=${val}` }]
      };
    }

    return {
      content: [{ type: 'text', text: `pong:${instanceId}` }]
    };
  });

  return server;
}

async function startMockStreamableDownstream(
  instanceId: string,
  port = 0,
  initialStore?: Map<string, string>
): Promise<MockDownstreamHandle> {
  const store = initialStore ?? new Map<string, string>();
  const app = createMcpExpressApp({ host: '127.0.0.1' });
  const sessions = new Map<
    string,
    { server: Server; transport: StreamableHTTPServerTransport }
  >();

  app.post('/mcp', async (req: Request, res: Response) => {
    const sid = req.headers['mcp-session-id'];
    if (typeof sid === 'string') {
      const session = sessions.get(sid);
      if (!session) {
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
          id: null
        });
        return;
      }
      await session.transport.handleRequest(req, res, req.body);
      return;
    }

    if (!isInitializeRequest(req.body)) {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Missing session' },
        id: null
      });
      return;
    }

    const server = createMockMcpServer(instanceId, store);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, { server, transport });
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      }
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  app.get('/mcp', async (req: Request, res: Response) => {
    const sid = req.headers['mcp-session-id'];
    const session = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (!session) {
      res.status(404).end();
      return;
    }
    await session.transport.handleRequest(req, res);
  });

  app.delete('/mcp', async (req: Request, res: Response) => {
    const sid = req.headers['mcp-session-id'];
    const session = typeof sid === 'string' ? sessions.get(sid) : undefined;
    if (!session) {
      res.status(404).end();
      return;
    }
    await session.transport.handleRequest(req, res);
  });

  const httpServer = await new Promise<NodeHttpServer>((resolve, reject) => {
    const srv = app.listen(port, '127.0.0.1', () => resolve(srv));
    srv.once('error', reject);
  });
  const boundPort = (httpServer.address() as AddressInfo).port;

  return {
    id: instanceId,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/mcp`,
    store,
    async close() {
      await Promise.allSettled(
        Array.from(sessions.values()).map((s) =>
          Promise.allSettled([s.transport.close(), s.server.close()])
        )
      );
      sessions.clear();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    }
  };
}

async function startMockSseDownstream(
  instanceId: string,
  port = 0
): Promise<MockDownstreamHandle> {
  const store = new Map<string, string>();
  const app = createMcpExpressApp({ host: '127.0.0.1' });
  const sessions = new Map<
    string,
    { server: Server; transport: SSEServerTransport }
  >();

  app.get('/sse', async (_req: Request, res: Response) => {
    const transport = new SSEServerTransport('/messages', res);
    const server = createMockMcpServer(instanceId, store);
    sessions.set(transport.sessionId, { server, transport });
    res.on('close', () => {
      sessions.delete(transport.sessionId);
      void server.close().catch(() => {});
    });
    await server.connect(transport);
  });

  app.post('/messages', async (req: Request, res: Response) => {
    const sid = typeof req.query.sessionId === 'string' ? req.query.sessionId : '';
    const session = sessions.get(sid);
    if (!session) {
      res.status(404).end();
      return;
    }
    await session.transport.handlePostMessage(req, res, req.body);
  });

  const httpServer = await new Promise<NodeHttpServer>((resolve, reject) => {
    const srv = app.listen(port, '127.0.0.1', () => resolve(srv));
    srv.once('error', reject);
  });
  const boundPort = (httpServer.address() as AddressInfo).port;

  return {
    id: instanceId,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}/sse`,
    store,
    async close() {
      await Promise.allSettled(
        Array.from(sessions.values()).map((s) =>
          Promise.allSettled([s.transport.close(), s.server.close()])
        )
      );
      sessions.clear();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    }
  };
}

function getFirstText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> })
    .content;
  return content?.[0]?.text ?? '';
}

describe('mcp-route-proxy end-to-end', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn().catch(() => {});
      }
    }
  });

  it('routes between Streamable HTTP and Legacy SSE downstreams over both upstream transports without interference', async () => {
    const alpha = await startMockStreamableDownstream('alpha');
    cleanups.push(() => alpha.close());

    const beta = await startMockSseDownstream('beta');
    cleanups.push(() => beta.close());

    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      ssePath: '/sse',
      messagesPath: '/messages',
      enableSse: true,
      stateless: false,
      routeParamName: 'mcp_instance_id',
      routeParamDescription: 'Target MCP instance ID',
      timeoutMs: 10_000,
      eagerConnect: false,
      targets: [
        {
          id: 'alpha',
          transportType: 'http',
          url: alpha.url,
          httpTransport: 'auto'
        },
        {
          id: 'beta',
          transportType: 'http',
          url: beta.url,
          httpTransport: 'auto'
        }
      ]
    };

    const router = new TargetRouter(config, silentLogger);
    await router.initialize();
    const proxy = await startProxyHttpServer(config, router, silentLogger);
    cleanups.push(() => proxy.close());

    expect(proxy.healthUrl).toBe(`http://127.0.0.1:${proxy.port}/health`);
    const healthRes = await fetch(proxy.healthUrl);
    expect(healthRes.status).toBe(200);
    await expect(healthRes.json()).resolves.toEqual({
      status: 'ok',
      routeParam: 'mcp_instance_id',
      targets: ['alpha', 'beta'],
      streamableHttp: '/mcp',
      sse: '/sse'
    });

    // Upstream 1: Streamable HTTP client
    const streamClient = new Client({ name: 'test-streamable', version: '1.0.0' });
    const streamTransport = new StreamableHTTPClientTransport(new URL(proxy.mcpUrl));
    await streamClient.connect(streamTransport);
    cleanups.push(() => streamClient.close());

    // Upstream 2: Legacy SSE client
    const sseClient = new Client({ name: 'test-sse', version: '1.0.0' });
    const sseTransport = new SSEClientTransport(new URL(proxy.sseUrl!));
    await sseClient.connect(sseTransport);
    cleanups.push(() => sseClient.close());

    // Verify tool discovery & injected schema on both transports
    const listedStream = await streamClient.listTools();
    const listedSse = await sseClient.listTools();
    expect(listedStream.tools.map((t) => t.name)).toEqual([
      'set_value',
      'get_value',
      'ping_instance'
    ]);
    expect(listedSse.tools.map((t) => t.name)).toEqual([
      'set_value',
      'get_value',
      'ping_instance'
    ]);

    const setTool = listedStream.tools[0]!;
    expect(setTool.inputSchema.required).toEqual(['id', 'value', 'mcp_instance_id']);
    expect(setTool.inputSchema.properties).toHaveProperty('id');
    expect(setTool.inputSchema.properties).toHaveProperty('mcp_instance_id');
    expect(setTool.inputSchema.properties?.mcp_instance_id).not.toHaveProperty('enum');

    // Note: original tool already has `id` param and it is preserved cleanly without conflict!
    const setAlpha = await streamClient.callTool({
      name: 'set_value',
      arguments: { mcp_instance_id: 'alpha', id: 'color', value: 'red' }
    });
    expect(setAlpha.isError).toBeFalsy();
    expect(getFirstText(setAlpha)).toBe('alpha:set:color=red');

    const setBeta = await streamClient.callTool({
      name: 'set_value',
      arguments: { mcp_instance_id: 'beta', id: 'color', value: 'blue' }
    });
    expect(setBeta.isError).toBeFalsy();
    expect(getFirstText(setBeta)).toBe('beta:set:color=blue');

    // Cross-read from SSE upstream client to confirm isolation & dual-protocol state consistency
    const getAlphaFromSse = await sseClient.callTool({
      name: 'get_value',
      arguments: { mcp_instance_id: 'alpha', id: 'color' }
    });
    expect(getFirstText(getAlphaFromSse)).toBe('alpha:get:color=red');

    const getBetaFromSse = await sseClient.callTool({
      name: 'get_value',
      arguments: { mcp_instance_id: 'beta', id: 'color' }
    });
    expect(getFirstText(getBetaFromSse)).toBe('beta:get:color=blue');

    // Zero-arg downstream tool still receives empty args after stripping mcp_instance_id
    const pingBeta = await sseClient.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'beta' }
    });
    expect(pingBeta.isError).toBeFalsy();
    expect(getFirstText(pingBeta)).toBe('pong:beta');

    // Error handling: unknown instance id and missing parameter
    const unknownRes = await streamClient.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'missing' }
    });
    expect(unknownRes.isError).toBe(true);
    expect(getFirstText(unknownRes)).toContain('alpha, beta');

    const missingRes = await streamClient.callTool({
      name: 'ping_instance',
      arguments: {}
    });
    expect(missingRes.isError).toBe(true);
  });

  it('supports stateless Streamable HTTP mode and recovers cleanly when downstream restarts', async () => {
    let alpha = await startMockStreamableDownstream('alpha');
    const alphaPort = alpha.port;

    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      ssePath: '/sse',
      messagesPath: '/messages',
      enableSse: false,
      stateless: true,
      routeParamName: 'mcp_instance_id',
      routeParamDescription: 'Target instance ID',
      timeoutMs: 10_000,
      eagerConnect: true,
      targets: [
        {
          id: 'alpha',
          transportType: 'http',
          url: alpha.url,
          httpTransport: 'streamable-http'
        }
      ]
    };

    const router = new TargetRouter(config, silentLogger);
    await router.initialize();
    const proxy = await startProxyHttpServer(config, router, silentLogger);
    cleanups.push(() => proxy.close());

    expect(proxy.healthUrl).toBe(`http://127.0.0.1:${proxy.port}/health`);
    const healthRes = await fetch(proxy.healthUrl);
    expect(healthRes.status).toBe(200);
    await expect(healthRes.json()).resolves.toEqual({
      status: 'ok',
      routeParam: 'mcp_instance_id',
      targets: ['alpha'],
      streamableHttp: '/mcp',
      sse: null
    });

    const client = new Client({ name: 'test-stateless', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(proxy.mcpUrl));
    await client.connect(transport);
    cleanups.push(() => client.close());

    const beforeRestart = await client.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'alpha' }
    });
    expect(getFirstText(beforeRestart)).toBe('pong:alpha');

    // Restart downstream server on the same port (simulates session loss / restart)
    await alpha.close();
    alpha = await startMockStreamableDownstream('alpha', alphaPort);
    cleanups.push(() => alpha.close());

    const afterRestart = await client.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'alpha' }
    });
    expect(afterRestart.isError).toBeFalsy();
    expect(getFirstText(afterRestart)).toBe('pong:alpha');
  });

  it('runs the compiled CLI binary and serves real MCP requests', async () => {
    const alpha = await startMockStreamableDownstream('svc_a');
    cleanups.push(() => alpha.close());
    const beta = await startMockSseDownstream('svc_b');
    cleanups.push(() => beta.close());

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const cliPath = path.resolve(currentDir, '../dist/cli.js');
    // Pick a free port by probing an ephemeral server first
    const probe = await new Promise<number>((resolve, reject) => {
      const app = createMcpExpressApp({ host: '127.0.0.1' });
      const srv = app.listen(0, '127.0.0.1', () => {
        const p = (srv.address() as AddressInfo).port;
        srv.close(() => resolve(p));
      });
      srv.once('error', reject);
    });

    const child = spawn(
      process.execPath,
      [
        cliPath,
        '--port',
        String(probe),
        '--param',
        'target_id',
        '-t',
        `svc_a=${alpha.url}`,
        '-t',
        `svc_b=${beta.url}`
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null) {
            resolve();
            return;
          }
          child.once('exit', () => resolve());
          child.kill('SIGTERM');
        })
    );

    const cliStdout = await new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        reject(new Error(`CLI startup timed out. stdout=${stdout} stderr=${stderr}`));
      }, 10_000);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        if (stdout.includes('Configured targets (')) {
          clearTimeout(timer);
          resolve(stdout);
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early with code ${code}: ${stderr}`));
      });
    });

    expect(cliStdout).toContain(`Streamable HTTP endpoint: http://127.0.0.1:${probe}/mcp`);
    expect(cliStdout).toContain(`Legacy SSE endpoint: http://127.0.0.1:${probe}/sse`);
    expect(cliStdout).toContain(`Health check endpoint: http://127.0.0.1:${probe}/health`);

    const healthRes = await fetch(`http://127.0.0.1:${probe}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      status: string;
      routeParam: string;
      targets: string[];
    };
    expect(healthJson).toMatchObject({
      status: 'ok',
      routeParam: 'target_id',
      targets: ['svc_a', 'svc_b']
    });

    const client = new Client({ name: 'cli-e2e', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${probe}/mcp`)
    );
    await client.connect(transport);
    cleanups.push(() => client.close());

    const resA = await client.callTool({
      name: 'ping_instance',
      arguments: { target_id: 'svc_a' }
    });
    const resB = await client.callTool({
      name: 'ping_instance',
      arguments: { target_id: 'svc_b' }
    });
    expect(getFirstText(resA)).toBe('pong:svc_a');
    expect(getFirstText(resB)).toBe('pong:svc_b');
  });

  it('recovers when a Legacy SSE downstream restarts and returns JSON-RPC errors on malformed HTTP requests', async () => {
    let beta = await startMockSseDownstream('beta');
    const betaPort = beta.port;

    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      ssePath: '/sse',
      messagesPath: '/messages',
      enableSse: true,
      stateless: false,
      routeParamName: 'mcp_instance_id',
      routeParamDescription: 'Target instance ID',
      timeoutMs: 5_000,
      eagerConnect: true,
      targets: [
        {
          id: 'beta',
          transportType: 'http',
          url: beta.url,
          httpTransport: 'auto'
        }
      ]
    };

    const router = new TargetRouter(config, silentLogger);
    await router.initialize();
    const proxy = await startProxyHttpServer(config, router, silentLogger);
    cleanups.push(() => proxy.close());

    const client = new Client({ name: 'test-sse-recovery', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(proxy.mcpUrl));
    await client.connect(transport);
    cleanups.push(() => client.close());

    const beforeRestart = await client.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'beta' }
    });
    expect(getFirstText(beforeRestart)).toBe('pong:beta');

    // Restart legacy SSE downstream on the same port
    await beta.close();
    beta = await startMockSseDownstream('beta', betaPort);
    cleanups.push(() => beta.close());

    const afterRestart = await client.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'beta' }
    });
    expect(afterRestart.isError).toBeFalsy();
    expect(getFirstText(afterRestart)).toBe('pong:beta');

    // Malformed JSON returns JSON-RPC error instead of HTML
    const badJsonRes = await fetch(proxy.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: '{invalid-json'
    });
    expect(badJsonRes.status).toBe(400);
    expect(badJsonRes.headers.get('content-type')).toContain('application/json');
    const badJsonBody = (await badJsonRes.json()) as { error?: { code?: number } };
    expect(badJsonBody.error?.code).toBe(-32700);

    // Unsupported Content-Type returns 415 JSON-RPC error
    const badCtRes = await fetch(proxy.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        accept: 'application/json, text/event-stream'
      },
      body: 'hello'
    });
    expect(badCtRes.status).toBe(415);

    // Unsupported HTTP method returns 405 with Allow header
    const putRes = await fetch(proxy.mcpUrl, { method: 'PUT' });
    expect(putRes.status).toBe(405);
    expect(putRes.headers.get('allow')).toBe('GET, POST, DELETE');
  });

  it('rejects downstream tools that collide with the injected routing parameter', async () => {
    const conflictTarget = await startMockStreamableDownstream('conflict');
    cleanups.push(() => conflictTarget.close());

    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      ssePath: '/sse',
      messagesPath: '/messages',
      enableSse: false,
      stateless: true,
      routeParamName: 'id', // Collides with set_value/get_value `id` parameter!
      routeParamDescription: 'Target ID',
      timeoutMs: 5_000,
      eagerConnect: false,
      targets: [
        {
          id: 'conflict',
          transportType: 'http',
          url: conflictTarget.url,
          httpTransport: 'streamable-http'
        }
      ]
    };

    const router = new TargetRouter(config, silentLogger);
    cleanups.push(() => router.close());
    await expect(router.initialize()).rejects.toThrow(/already defines parameter "id"/);
  });
});
