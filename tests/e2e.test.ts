import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClientCredentialsProvider } from '@modelcontextprotocol/sdk/client/auth-extensions.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema
} from '@modelcontextprotocol/sdk/types.js';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { TARGETS_SCHEMA_URL } from '../src/config-schema.js';
import { TargetRouter } from '../src/router.js';
import { startProxyHttpServer } from '../src/server/http-server.js';
import { TargetStore } from '../src/target-store.js';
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

function getFirstText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> })
    .content;
  return content?.[0]?.text ?? '';
}

async function allocateFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const app = createMcpExpressApp({ host: '127.0.0.1' });
    const srv = app.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(p));
    });
    srv.once('error', reject);
  });
}

describe('mcp-route-proxy end-to-end', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await Promise.resolve(fn()).catch(() => {});
      }
    }
  });

  it('routes between multiple Streamable HTTP downstreams without interference', async () => {
    const alpha = await startMockStreamableDownstream('alpha');
    cleanups.push(() => alpha.close());

    const beta = await startMockStreamableDownstream('beta');
    cleanups.push(() => beta.close());

    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      stateless: false,
      routeParamName: 'mcp_instance_id',
      routeParamDescription: 'Target MCP instance ID',
      timeoutMs: 10_000,
      targets: [
        { id: 'alpha', transportType: 'http', url: alpha.url },
        { id: 'beta', transportType: 'http', url: beta.url }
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
      auth: { enabled: false }
    });

    const client = new Client({ name: 'test-streamable', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(proxy.mcpUrl));
    await client.connect(transport);
    cleanups.push(() => client.close());

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      'set_value',
      'get_value',
      'ping_instance'
    ]);

    const setTool = listed.tools[0]!;
    expect(setTool.inputSchema.required).toEqual(['id', 'value', 'mcp_instance_id']);
    expect(setTool.inputSchema.properties).toHaveProperty('id');
    expect(setTool.inputSchema.properties).toHaveProperty('mcp_instance_id');
    expect(setTool.inputSchema.properties?.mcp_instance_id).not.toHaveProperty('enum');

    const setAlpha = await client.callTool({
      name: 'set_value',
      arguments: { mcp_instance_id: 'alpha', id: 'color', value: 'red' }
    });
    expect(setAlpha.isError).toBeFalsy();
    expect(getFirstText(setAlpha)).toBe('alpha:set:color=red');

    const setBeta = await client.callTool({
      name: 'set_value',
      arguments: { mcp_instance_id: 'beta', id: 'color', value: 'blue' }
    });
    expect(setBeta.isError).toBeFalsy();
    expect(getFirstText(setBeta)).toBe('beta:set:color=blue');

    const getAlpha = await client.callTool({
      name: 'get_value',
      arguments: { mcp_instance_id: 'alpha', id: 'color' }
    });
    expect(getFirstText(getAlpha)).toBe('alpha:get:color=red');

    const getBeta = await client.callTool({
      name: 'get_value',
      arguments: { mcp_instance_id: 'beta', id: 'color' }
    });
    expect(getFirstText(getBeta)).toBe('beta:get:color=blue');

    const pingBeta = await client.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'beta' }
    });
    expect(pingBeta.isError).toBeFalsy();
    expect(getFirstText(pingBeta)).toBe('pong:beta');

    const unknownRes = await client.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'missing' }
    });
    expect(unknownRes.isError).toBe(true);
    expect(getFirstText(unknownRes)).toContain('alpha, beta');

    const missingRes = await client.callTool({
      name: 'ping_instance',
      arguments: {}
    });
    expect(missingRes.isError).toBe(true);
  });

  it('supports stateless Streamable HTTP mode, downstream restart recovery, and JSON-RPC HTTP error responses', async () => {
    let alpha = await startMockStreamableDownstream('alpha');
    const alphaPort = alpha.port;

    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      stateless: true,
      routeParamName: 'mcp_instance_id',
      routeParamDescription: 'Target instance ID',
      timeoutMs: 10_000,
      targets: [{ id: 'alpha', transportType: 'http', url: alpha.url }]
    };

    const router = new TargetRouter(config, silentLogger);
    await router.initialize();
    const proxy = await startProxyHttpServer(config, router, silentLogger);
    cleanups.push(() => proxy.close());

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

  it('enforces self-issued OAuth 2.0 client_credentials auth with MCP SDK discovery and token validation', async () => {
    const alpha = await startMockStreamableDownstream('alpha');
    cleanups.push(() => alpha.close());
    const beta = await startMockStreamableDownstream('beta');
    cleanups.push(() => beta.close());

    const signingSecret = 'test-signing-secret-must-be-long-enough-1234';
    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      stateless: false,
      routeParamName: 'mcp_instance_id',
      routeParamDescription: 'Target instance ID',
      timeoutMs: 10_000,
      targets: [
        { id: 'alpha', transportType: 'http', url: alpha.url },
        { id: 'beta', transportType: 'http', url: beta.url }
      ],
      auth: {
        tokenPath: '/oauth/token',
        tokenTtlSeconds: 600,
        signingSecret,
        requiredScopes: ['mcp:tools'],
        clients: [
          {
            clientId: 'full-agent',
            clientSecret: 'super-secret:with-colon',
            scopes: ['mcp:tools', 'mcp:admin']
          },
          {
            clientId: 'limited-agent',
            clientSecret: 'limited-secret',
            scopes: ['mcp:read']
          }
        ]
      }
    };

    const router = new TargetRouter(config, silentLogger);
    await router.initialize();
    const proxy = await startProxyHttpServer(config, router, silentLogger);
    cleanups.push(() => proxy.close());

    const baseUrl = `http://127.0.0.1:${proxy.port}`;
    expect(proxy.tokenUrl).toBe(`${baseUrl}/oauth/token`);

    // 1. /health remains open and reports auth metadata
    const healthRes = await fetch(proxy.healthUrl);
    expect(healthRes.status).toBe(200);
    await expect(healthRes.json()).resolves.toMatchObject({
      status: 'ok',
      streamableHttp: '/mcp',
      auth: {
        enabled: true,
        grantType: 'client_credentials',
        tokenEndpoint: '/oauth/token'
      }
    });

    // 2. Unauthenticated MCP request returns 401 with WWW-Authenticate resource_metadata
    const unauthRes = await fetch(proxy.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    });
    expect(unauthRes.status).toBe(401);
    const wwwAuth = unauthRes.headers.get('www-authenticate') ?? '';
    expect(wwwAuth).toContain('Bearer');
    expect(wwwAuth).toContain(
      `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`
    );

    // 3. Discovery endpoints return valid RFC 9728 / RFC 8414 metadata
    const prmRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(prmRes.status).toBe(200);
    await expect(prmRes.json()).resolves.toEqual({
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:tools', 'mcp:admin', 'mcp:read']
    });

    const asMetaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    expect(asMetaRes.status).toBe(200);
    await expect(asMetaRes.json()).resolves.toMatchObject({
      issuer: baseUrl,
      token_endpoint: `${baseUrl}/oauth/token`,
      grant_types_supported: ['client_credentials'],
      token_endpoint_auth_methods_supported: [
        'client_secret_basic',
        'client_secret_post'
      ]
    });

    // 4. Official MCP SDK ClientCredentialsProvider connects seamlessly via automatic discovery!
    const authProvider = new ClientCredentialsProvider({
      clientId: 'full-agent',
      clientSecret: 'super-secret:with-colon',
      expectedIssuer: baseUrl
    });
    const sdkClient = new Client({ name: 'oauth-sdk-client', version: '1.0.0' });
    const sdkTransport = new StreamableHTTPClientTransport(new URL(proxy.mcpUrl), {
      authProvider
    });
    await sdkClient.connect(sdkTransport);
    cleanups.push(() => sdkClient.close());

    const listed = await sdkClient.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      'set_value',
      'get_value',
      'ping_instance'
    ]);

    const callRes = await sdkClient.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'beta' }
    });
    expect(callRes.isError).toBeFalsy();
    expect(getFirstText(callRes)).toBe('pong:beta');

    // 5. client_secret_post token issuance works too
    const postTokenRes = await fetch(proxy.tokenUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: 'full-agent',
        client_secret: 'super-secret:with-colon'
      })
    });
    expect(postTokenRes.status).toBe(200);
    const postTokenJson = (await postTokenRes.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
      scope?: string;
    };
    expect(postTokenJson.token_type).toBe('Bearer');
    expect(postTokenJson.expires_in).toBe(600);
    expect(postTokenJson.scope).toBe('mcp:tools mcp:admin');

    // Direct transport using Bearer header works as well
    const rawBearerClient = new Client({ name: 'bearer-client', version: '1.0.0' });
    const rawBearerTransport = new StreamableHTTPClientTransport(
      new URL(proxy.mcpUrl),
      {
        requestInit: {
          headers: {
            Authorization: `Bearer ${postTokenJson.access_token}`
          }
        }
      }
    );
    await rawBearerClient.connect(rawBearerTransport);
    cleanups.push(() => rawBearerClient.close());

    const rawCall = await rawBearerClient.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'alpha' }
    });
    expect(getFirstText(rawCall)).toBe('pong:alpha');

    // 6. Negative auth checks
    // Wrong secret -> 401 invalid_client
    const wrongSecretRes = await fetch(proxy.tokenUrl!, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('full-agent:wrong').toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials'
    });
    expect(wrongSecretRes.status).toBe(401);
    await expect(wrongSecretRes.json()).resolves.toMatchObject({
      error: 'invalid_client'
    });

    // Unsupported grant_type -> 400 unsupported_grant_type
    const badGrantRes = await fetch(proxy.tokenUrl!, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('full-agent:super-secret:with-colon').toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=authorization_code'
    });
    expect(badGrantRes.status).toBe(400);
    await expect(badGrantRes.json()).resolves.toMatchObject({
      error: 'unsupported_grant_type'
    });

    // Disallowed scope -> 400 invalid_scope
    const badScopeRes = await fetch(proxy.tokenUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: 'limited-agent',
        client_secret: 'limited-secret',
        scope: 'mcp:tools'
      })
    });
    expect(badScopeRes.status).toBe(400);
    await expect(badScopeRes.json()).resolves.toMatchObject({
      error: 'invalid_scope'
    });

    // Valid token for limited-agent (only mcp:read) -> 403 insufficient_scope at /mcp
    const limitedTokenRes = await fetch(proxy.tokenUrl!, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: 'limited-agent',
        client_secret: 'limited-secret'
      })
    });
    expect(limitedTokenRes.status).toBe(200);
    const { access_token: limitedToken } = (await limitedTokenRes.json()) as {
      access_token: string;
    };
    const insufficientRes = await fetch(proxy.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${limitedToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize' })
    });
    expect(insufficientRes.status).toBe(403);

    // Tampered token -> 401
    const tamperedToken = `${postTokenJson.access_token.slice(0, -4)}AAAA`;
    const tamperedRes = await fetch(proxy.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tamperedToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize' })
    });
    expect(tamperedRes.status).toBe(401);

    // Expired JWT -> 401
    const expHeader = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT' })
    ).toString('base64url');
    const expPayload = Buffer.from(
      JSON.stringify({
        iss: baseUrl,
        sub: 'full-agent',
        client_id: 'full-agent',
        scope: 'mcp:tools',
        iat: 1000,
        exp: 1001
      })
    ).toString('base64url');
    const expSig = createHmac('sha256', Buffer.from(signingSecret, 'utf8'))
      .update(`${expHeader}.${expPayload}`)
      .digest('base64url');
    const expiredRes = await fetch(proxy.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${expHeader}.${expPayload}.${expSig}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'initialize' })
    });
    expect(expiredRes.status).toBe(401);

    // GET /oauth/authorize returns clear 400 unsupported_response_type
    const authzRes = await fetch(`${baseUrl}/oauth/authorize`);
    expect(authzRes.status).toBe(400);
    await expect(authzRes.json()).resolves.toMatchObject({
      error: 'unsupported_response_type'
    });

    // Untrusted X-Forwarded-Host / X-Forwarded-Proto headers cannot spoof metadata or WWW-Authenticate
    const spoofedMetaRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`, {
      headers: {
        'x-forwarded-host': 'attacker.example',
        'x-forwarded-proto': 'https'
      }
    });
    expect(spoofedMetaRes.status).toBe(200);
    await expect(spoofedMetaRes.json()).resolves.toMatchObject({
      issuer: baseUrl,
      token_endpoint: `${baseUrl}/oauth/token`
    });

    const spoofedUnauthRes = await fetch(proxy.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-host': 'attacker.example',
        'x-forwarded-proto': 'https'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'initialize' })
    });
    expect(spoofedUnauthRes.status).toBe(401);
    expect(spoofedUnauthRes.headers.get('www-authenticate')).toContain(
      `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`
    );

    // Duplicate form parameters alongside Basic auth are rejected as invalid_request
    const dupCredsRes = await fetch(proxy.tokenUrl!, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('full-agent:super-secret:with-colon').toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials&client_id=a&client_id=b'
    });
    expect(dupCredsRes.status).toBe(400);
    await expect(dupCredsRes.json()).resolves.toMatchObject({
      error: 'invalid_request'
    });

    // Resource indicator with fragment is rejected (RFC 8707)
    const fragResourceRes = await fetch(proxy.tokenUrl!, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('full-agent:super-secret:with-colon').toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        resource: `${baseUrl}/mcp#frag`
      })
    });
    expect(fragResourceRes.status).toBe(400);
    await expect(fragResourceRes.json()).resolves.toMatchObject({
      error: 'invalid_target'
    });

    // Token minted for a different resource is rejected at /mcp
    const otherResourceTokenRes = await fetch(proxy.tokenUrl!, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('full-agent:super-secret:with-colon').toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        resource: 'http://other-service.example/mcp'
      })
    });
    expect(otherResourceTokenRes.status).toBe(200);
    const { access_token: otherResourceToken } =
      (await otherResourceTokenRes.json()) as { access_token: string };
    const wrongResourceMcpRes = await fetch(proxy.mcpUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${otherResourceToken}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'initialize' })
    });
    expect(wrongResourceMcpRes.status).toBe(401);
  });

  it('runs the compiled CLI binary via --config JSON file with OAuth enabled and serves real MCP requests', async () => {
    const alpha = await startMockStreamableDownstream('svc_a');
    cleanups.push(() => alpha.close());
    const beta = await startMockStreamableDownstream('svc_b');
    cleanups.push(() => beta.close());

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const cliPath = path.resolve(currentDir, '../dist/cli.js');
    const probe = await allocateFreePort();

    const tempDir = mkdtempSync(path.join(tmpdir(), 'mcp-route-proxy-cli-e2e-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const configPath = path.join(tempDir, 'proxy.config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        host: '127.0.0.1',
        port: probe,
        mcpPath: '/mcp',
        stateless: false,
        routeParamName: 'target_id',
        targets: [
          { id: 'svc_a', url: alpha.url },
          { id: 'svc_b', url: beta.url }
        ],
        auth: {
          enabled: true,
          tokenPath: '/oauth/token',
          tokenTtlSeconds: 1800,
          signingSecret: 'cli-e2e-signing-secret-12345678',
          clients: [
            {
              clientId: 'cli-agent',
              clientSecret: 'cli-agent-secret'
            }
          ]
        }
      }),
      'utf8'
    );

    const child = spawn(process.execPath, [cliPath, '-c', configPath], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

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

    const baseUrl = `http://127.0.0.1:${probe}`;
    expect(cliStdout).toContain(`Streamable HTTP endpoint: ${baseUrl}/mcp`);
    expect(cliStdout).toContain(
      `OAuth 2.0 client_credentials token endpoint: ${baseUrl}/oauth/token`
    );
    expect(cliStdout).toContain(`Health check endpoint: ${baseUrl}/health`);
    expect(cliStdout).not.toContain('Legacy SSE');

    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    await expect(healthRes.json()).resolves.toMatchObject({
      status: 'ok',
      routeParam: 'target_id',
      targets: ['svc_a', 'svc_b'],
      auth: { enabled: true }
    });

    const client = new Client({ name: 'cli-oauth-e2e', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      authProvider: new ClientCredentialsProvider({
        clientId: 'cli-agent',
        clientSecret: 'cli-agent-secret',
        expectedIssuer: baseUrl
      })
    });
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

  it('rejects downstream tools that collide with the injected routing parameter', async () => {
    const conflictTarget = await startMockStreamableDownstream('conflict');
    cleanups.push(() => conflictTarget.close());

    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      stateless: true,
      routeParamName: 'id',
      routeParamDescription: 'Target ID',
      timeoutMs: 5_000,
      targets: [{ id: 'conflict', transportType: 'http', url: conflictTarget.url }]
    };

    const router = new TargetRouter(config, silentLogger);
    cleanups.push(() => router.close());
    await expect(router.initialize()).rejects.toThrow(/already defines parameter "id"/);
  });

  it('supports init-config and config subcommands (path, show, schema, validate) via compiled CLI', () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const cliPath = path.resolve(currentDir, '../dist/cli.js');
    const rootDir = path.resolve(currentDir, '..');

    const tempDir = mkdtempSync(path.join(tmpdir(), 'mcp-route-proxy-subcmd-e2e-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const homeDir = path.join(tempDir, 'home');
    const cwd = path.join(tempDir, 'workspace');
    const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
      spawnSync(process.execPath, [cliPath, ...args], {
        cwd: tempDir,
        env: { ...process.env, HOME: homeDir, ...extraEnv },
        encoding: 'utf8'
      });

    // 1. config schema & config targets-schema match repo JSON schemas
    const schemaRes = runCli(['config', 'schema']);
    expect(schemaRes.status).toBe(0);
    const diskSchema = JSON.parse(
      readFileSync(path.join(rootDir, 'mcp-route-proxy.schema.json'), 'utf8')
    ) as unknown;
    expect(JSON.parse(schemaRes.stdout)).toEqual(diskSchema);

    const targetsSchemaRes = runCli(['config', 'targets-schema']);
    expect(targetsSchemaRes.status).toBe(0);
    const diskTargetsSchema = JSON.parse(
      readFileSync(path.join(rootDir, 'mcp-route-proxy.targets.schema.json'), 'utf8')
    ) as unknown;
    expect(JSON.parse(targetsSchemaRes.stdout)).toEqual(diskTargetsSchema);

    // 2. init-config creates config file and refuses overwrite without --force
    const targetConfigPath = path.join(cwd, 'mcp-route-proxy.config.json');
    const initRes = runCli(['init-config', targetConfigPath]);
    expect(initRes.status).toBe(0);
    expect(initRes.stdout).toContain(`Created config file: ${targetConfigPath}`);

    const dupInitRes = runCli(['init-config', targetConfigPath]);
    expect(dupInitRes.status).toBe(1);
    expect(dupInitRes.stderr).toContain('--force');

    const forceInitRes = runCli(['init-config', targetConfigPath, '--force']);
    expect(forceInitRes.status).toBe(0);

    // 3. config validate succeeds on generated config and fails on invalid config
    const validateRes = runCli(['config', 'validate', targetConfigPath]);
    expect(validateRes.status).toBe(0);
    expect(validateRes.stdout).toContain(`Valid config: ${targetConfigPath}`);

    const badPath = path.join(tempDir, 'bad.json');
    writeFileSync(badPath, JSON.stringify({ unknownField: 123 }), 'utf8');
    const badValidateRes = runCli(['config', 'validate', badPath]);
    expect(badValidateRes.status).toBe(1);
    expect(badValidateRes.stderr).toContain('Invalid config file');

    // 4. config path & config show pick up ./mcp-route-proxy.config.json + env overrides + redaction
    const pathRes = spawnSync(process.execPath, [cliPath, 'config', 'path'], {
      cwd,
      env: { ...process.env, HOME: homeDir },
      encoding: 'utf8'
    });
    expect(pathRes.status).toBe(0);
    expect(pathRes.stdout.trim()).toBe(targetConfigPath);

    const showRes = spawnSync(process.execPath, [cliPath, 'config', 'show'], {
      cwd,
      env: { ...process.env, HOME: homeDir, MCP_ROUTE_PROXY_PORT: '3777' },
      encoding: 'utf8'
    });
    expect(showRes.status).toBe(0);
    const shown = JSON.parse(showRes.stdout) as {
      configPath: string;
      configSource: string;
      effectiveConfig: {
        port: number;
        auth: {
          signingSecret: string;
          clients: Array<{ clientSecret: string }>;
        };
      };
    };
    expect(shown.configPath).toBe(targetConfigPath);
    expect(shown.configSource).toBe('local');
    expect(shown.effectiveConfig.port).toBe(3777);
    expect(shown.effectiveConfig.auth.signingSecret).toBe('[REDACTED]');
    expect(shown.effectiveConfig.auth.clients[0]?.clientSecret).toBe('[REDACTED]');

    const showRawRes = spawnSync(
      process.execPath,
      [cliPath, 'config', 'show', '--show-secrets'],
      {
        cwd,
        env: { ...process.env, HOME: homeDir },
        encoding: 'utf8'
      }
    );
    expect(showRawRes.status).toBe(0);
    const shownRaw = JSON.parse(showRawRes.stdout) as {
      effectiveConfig: {
        auth: { signingSecret: string; clients: Array<{ clientSecret: string }> };
      };
    };
    expect(shownRaw.effectiveConfig.auth.signingSecret).not.toBe('[REDACTED]');
    expect(shownRaw.effectiveConfig.auth.clients[0]?.clientSecret).not.toBe('[REDACTED]');
  });

  it('supports dynamic /api/targets management, upsert, persistence across restarts, and static mode 409 lock', async () => {
    const alpha = await startMockStreamableDownstream('alpha');
    cleanups.push(() => alpha.close());
    const beta = await startMockStreamableDownstream('beta');
    cleanups.push(() => beta.close());
    const gamma = await startMockStreamableDownstream('gamma');
    cleanups.push(() => gamma.close());
    const delta = await startMockStreamableDownstream('delta');
    cleanups.push(() => delta.close());

    const tempDir = mkdtempSync(path.join(tmpdir(), 'mcp-route-proxy-api-e2e-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const targetsFilePath = path.join(tempDir, 'targets.json');
    const targetStore = new TargetStore(targetsFilePath);

    const baseConfig: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      stateless: false,
      routeParamName: 'mcp_instance_id',
      routeParamDescription: 'Target instance ID',
      timeoutMs: 10_000,
      targets: []
    };

    const router1 = new TargetRouter(baseConfig, silentLogger);
    await router1.initialize();
    const proxy1 = await startProxyHttpServer(baseConfig, router1, silentLogger, {
      targetsMode: 'dynamic',
      targetStore
    });
    cleanups.push(() => proxy1.close());

    // 1. Schema discovery endpoint works and rejects non-GET methods / reserved "schema" id
    const schemaRes = await fetch(`${proxy1.apiTargetsUrl}/schema`);
    expect(schemaRes.status).toBe(200);
    const schemaJson = (await schemaRes.json()) as {
      targetsFile: { $id?: string };
      requests: { createOrUpsert: unknown; update: unknown };
    };
    expect(schemaJson.targetsFile.$id).toBe(TARGETS_SCHEMA_URL);
    expect(schemaJson.requests.createOrUpsert).toBeDefined();
    expect(schemaJson.requests.update).toBeDefined();

    const postSchemaRes = await fetch(`${proxy1.apiTargetsUrl}/schema`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    expect(postSchemaRes.status).toBe(405);
    expect(postSchemaRes.headers.get('allow')).toBe('GET');

    const reservedIdRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'schema', url: alpha.url })
    });
    expect(reservedIdRes.status).toBe(400);

    // 2. Empty dynamic start returns empty list and empty MCP tools without error
    const listEmptyRes = await fetch(proxy1.apiTargetsUrl);
    expect(listEmptyRes.status).toBe(200);
    await expect(listEmptyRes.json()).resolves.toEqual({
      mode: 'dynamic',
      targetsFile: targetsFilePath,
      targets: []
    });

    const mcpClient = new Client({ name: 'dynamic-api-client', version: '1.0.0' });
    const mcpTransport = new StreamableHTTPClientTransport(new URL(proxy1.mcpUrl));
    await mcpClient.connect(mcpTransport);
    cleanups.push(() => mcpClient.close());

    const emptyTools = await mcpClient.listTools();
    expect(emptyTools.tools).toEqual([]);

    // 3. Invalid JSON on /api returns REST JSON error (not JSON-RPC)
    const invalidJsonRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json'
    });
    expect(invalidJsonRes.status).toBe(400);
    const invalidJsonBody = (await invalidJsonRes.json()) as Record<string, unknown>;
    expect(invalidJsonBody.error).toBeTypeOf('string');
    expect(invalidJsonBody.jsonrpc).toBeUndefined();

    // 4. Add alpha via POST /api/targets -> 201 and immediately routable
    const addAlphaRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'inst_a', url: alpha.url })
    });
    expect(addAlphaRes.status).toBe(201);
    await expect(addAlphaRes.json()).resolves.toMatchObject({
      status: 'created',
      target: {
        id: 'inst_a',
        transportType: 'http',
        url: alpha.url,
        connected: true
      }
    });

    const loadedTools = await mcpClient.listTools();
    expect(loadedTools.tools.map((t) => t.name)).toEqual([
      'set_value',
      'get_value',
      'ping_instance'
    ]);

    const callAlpha = await mcpClient.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'inst_a' }
    });
    expect(getFirstText(callAlpha)).toBe('pong:alpha');

    // 5. Strategy B upsert: same id + same url -> 200 unchanged; same id + new url -> 200 updated
    const unchangedRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'inst_a', url: alpha.url })
    });
    expect(unchangedRes.status).toBe(200);
    await expect(unchangedRes.json()).resolves.toMatchObject({
      status: 'unchanged',
      target: { id: 'inst_a', url: alpha.url, connected: true }
    });

    const overwriteRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'inst_a', url: beta.url })
    });
    expect(overwriteRes.status).toBe(200);
    await expect(overwriteRes.json()).resolves.toMatchObject({
      status: 'updated',
      target: { id: 'inst_a', url: beta.url, connected: true }
    });

    const callAfterOverwrite = await mcpClient.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'inst_a' }
    });
    expect(getFirstText(callAfterOverwrite)).toBe('pong:beta');

    // 6. Different id pointing to an existing URL overwrites the previous entry in dynamic mode
    const overwriteByUrlRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'inst_b', url: beta.url })
    });
    expect(overwriteByUrlRes.status).toBe(201);
    await expect(overwriteByUrlRes.json()).resolves.toMatchObject({
      status: 'created',
      target: { id: 'inst_b', url: beta.url, connected: true },
      replacedIds: ['inst_a']
    });

    const oldIdAfterOverwrite = await fetch(`${proxy1.apiTargetsUrl}/inst_a`);
    expect(oldIdAfterOverwrite.status).toBe(404);

    const callReplacedOldId = await mcpClient.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'inst_a' }
    });
    expect(callReplacedOldId.isError).toBe(true);

    const callReplacedNewId = await mcpClient.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'inst_b' }
    });
    expect(getFirstText(callReplacedNewId)).toBe('pong:beta');

    // Adding inst_a back with an unused URL succeeds
    const addAlphaTargetRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'inst_a', url: alpha.url })
    });
    expect(addAlphaTargetRes.status).toBe(201);

    // 7. PUT cross-id URL collision is still rejected with 409; same-url PUT is unchanged
    const putConflictRes = await fetch(`${proxy1.apiTargetsUrl}/inst_a`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: beta.url })
    });
    expect(putConflictRes.status).toBe(409);

    const putSameRes = await fetch(`${proxy1.apiTargetsUrl}/inst_a`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: alpha.url })
    });
    expect(putSameRes.status).toBe(200);
    await expect(putSameRes.json()).resolves.toMatchObject({
      status: 'unchanged',
      target: { id: 'inst_a', url: alpha.url }
    });

    // POST upsert with existing id taking over another id's URL overwrites the previous owner
    const upsertTakeoverRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'inst_a', url: beta.url })
    });
    expect(upsertTakeoverRes.status).toBe(200);
    await expect(upsertTakeoverRes.json()).resolves.toMatchObject({
      status: 'updated',
      target: { id: 'inst_a', url: beta.url, connected: true },
      replacedIds: ['inst_b']
    });
    expect((await fetch(`${proxy1.apiTargetsUrl}/inst_b`)).status).toBe(404);

    // Re-add inst_b on alpha so both exist for subsequent checks
    const reAddInstBRes = await fetch(proxy1.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'inst_b', url: alpha.url })
    });
    expect(reAddInstBRes.status).toBe(201);

    const reconnectRes = await fetch(`${proxy1.apiTargetsUrl}/inst_b/reconnect`, {
      method: 'POST'
    });
    expect(reconnectRes.status).toBe(200);
    await expect(reconnectRes.json()).resolves.toMatchObject({
      status: 'connected',
      target: { id: 'inst_b', url: alpha.url, connected: true }
    });

    // 8. Concurrent POST mutations with same URL both return 201 and the later one wins
    const [dupC1, dupC2] = await Promise.all([
      fetch(proxy1.apiTargetsUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'race_1', url: gamma.url })
      }),
      fetch(proxy1.apiTargetsUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'race_2', url: gamma.url })
      })
    ]);
    expect([dupC1.status, dupC2.status]).toEqual([201, 201]);
    const dupBodies = (await Promise.all([dupC1.json(), dupC2.json()])) as Array<{
      target: { id: string };
      replacedIds?: string[];
    }>;
    const winnerBody = dupBodies.find((body) => body.replacedIds && body.replacedIds.length > 0);
    expect(winnerBody).toBeDefined();
    const winningRaceId = winnerBody!.target.id;
    const losingRaceId = winningRaceId === 'race_1' ? 'race_2' : 'race_1';
    expect(winnerBody!.replacedIds).toEqual([losingRaceId]);
    expect((await fetch(`${proxy1.apiTargetsUrl}/${losingRaceId}`)).status).toBe(404);
    const delRaceRes = await fetch(`${proxy1.apiTargetsUrl}/${winningRaceId}`, {
      method: 'DELETE'
    });
    expect(delRaceRes.status).toBe(200);

    // Concurrent POST mutations with distinct URLs persist both targets without losing updates
    const [c1, c2] = await Promise.all([
      fetch(proxy1.apiTargetsUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'conc_1', url: gamma.url })
      }),
      fetch(proxy1.apiTargetsUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'conc_2', url: delta.url })
      })
    ]);
    expect(c1.status).toBe(201);
    expect(c2.status).toBe(201);

    // 9. DELETE removes target and clears tools when empty
    const delRes = await fetch(`${proxy1.apiTargetsUrl}/conc_1`, {
      method: 'DELETE'
    });
    expect(delRes.status).toBe(200);
    await expect(delRes.json()).resolves.toEqual({ status: 'deleted', id: 'conc_1' });

    const missingGetRes = await fetch(`${proxy1.apiTargetsUrl}/conc_1`);
    expect(missingGetRes.status).toBe(404);

    // Close proxy1 and restart from the persisted targets.json
    await mcpClient.close();
    await proxy1.close();

    const persisted = await targetStore.load();
    expect(persisted.map((t) => ({ id: t.id, url: t.url }))).toEqual([
      { id: 'inst_a', url: beta.url },
      { id: 'inst_b', url: alpha.url },
      { id: 'conc_2', url: delta.url }
    ]);

    const restartedConfig: ProxyConfig = { ...baseConfig, targets: persisted };
    const router2 = new TargetRouter(restartedConfig, silentLogger);
    await router2.initialize();
    const proxy2 = await startProxyHttpServer(restartedConfig, router2, silentLogger, {
      targetsMode: 'dynamic',
      targetStore
    });
    cleanups.push(() => proxy2.close());

    const client2 = new Client({ name: 'restarted-client', version: '1.0.0' });
    await client2.connect(new StreamableHTTPClientTransport(new URL(proxy2.mcpUrl)));
    cleanups.push(() => client2.close());
    const callRestarted = await client2.callTool({
      name: 'ping_instance',
      arguments: { mcp_instance_id: 'inst_b' }
    });
    expect(getFirstText(callRestarted)).toBe('pong:alpha');

    const badReconnectMethod = await fetch(`${proxy2.apiTargetsUrl}/inst_b/reconnect`);
    expect(badReconnectMethod.status).toBe(405);

    for (const id of ['inst_a', 'inst_b', 'conc_2']) {
      const d = await fetch(`${proxy2.apiTargetsUrl}/${id}`, { method: 'DELETE' });
      expect(d.status).toBe(200);
    }
    const afterAllDeletedTools = await client2.listTools();
    expect(afterAllDeletedTools.tools).toEqual([]);
    await expect(targetStore.load()).resolves.toEqual([]);

    // 10. Static mode allows GET /api/targets and reconnect, rejects mutations with 409
    const staticConfig: ProxyConfig = {
      ...baseConfig,
      targets: [{ id: 'static_a', transportType: 'http', url: alpha.url }]
    };
    const staticRouter = new TargetRouter(staticConfig, silentLogger);
    await staticRouter.initialize();
    const staticProxy = await startProxyHttpServer(
      staticConfig,
      staticRouter,
      silentLogger
    );
    cleanups.push(() => staticProxy.close());

    const staticList = await fetch(staticProxy.apiTargetsUrl);
    expect(staticList.status).toBe(200);
    await expect(staticList.json()).resolves.toEqual({
      mode: 'static',
      targetsFile: null,
      targets: [
        {
          id: 'static_a',
          transportType: 'http',
          url: alpha.url,
          connected: true
        }
      ]
    });

    const staticPost = await fetch(staticProxy.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'extra', url: beta.url })
    });
    expect(staticPost.status).toBe(409);

    const staticPut = await fetch(`${staticProxy.apiTargetsUrl}/static_a`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: beta.url })
    });
    expect(staticPut.status).toBe(409);

    const staticDelete = await fetch(`${staticProxy.apiTargetsUrl}/static_a`, {
      method: 'DELETE'
    });
    expect(staticDelete.status).toBe(409);

    const staticReconnect = await fetch(
      `${staticProxy.apiTargetsUrl}/static_a/reconnect`,
      { method: 'POST' }
    );
    expect(staticReconnect.status).toBe(200);
  });

  it('persists dynamic targets alongside ~/.mcp-route-proxy config and keeps static -t precedence via compiled CLI', async () => {
    const alpha = await startMockStreamableDownstream('cli_dyn_a');
    cleanups.push(() => alpha.close());
    const beta = await startMockStreamableDownstream('cli_dyn_b');
    cleanups.push(() => beta.close());

    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const cliPath = path.resolve(currentDir, '../dist/cli.js');
    const tempDir = mkdtempSync(path.join(tmpdir(), 'mcp-route-proxy-cli-dyn-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const homeDir = path.join(tempDir, 'home');
    const port1 = await allocateFreePort();

    // 1. Default init-config writes to ~/.mcp-route-proxy/mcp-route-proxy.config.json without targets
    const initRes = spawnSync(process.execPath, [cliPath, 'init-config'], {
      cwd: tempDir,
      env: { ...process.env, HOME: homeDir },
      encoding: 'utf8'
    });
    expect(initRes.status).toBe(0);
    const defaultCfgPath = path.join(
      homeDir,
      '.mcp-route-proxy',
      'mcp-route-proxy.config.json'
    );
    expect(initRes.stdout).toContain(defaultCfgPath);

    const cfgJson = JSON.parse(readFileSync(defaultCfgPath, 'utf8')) as {
      targets?: unknown;
    };
    expect(cfgJson.targets).toBeUndefined();

    // Helper to spawn compiled CLI and wait until listening
    const spawnProxy = (args: string[], port: number) => {
      const child = spawn(process.execPath, [cliPath, ...args], {
        cwd: tempDir,
        env: { ...process.env, HOME: homeDir },
        stdio: ['ignore', 'pipe', 'pipe']
      });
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

      return new Promise<{
        stop: () => Promise<void>;
        baseUrl: string;
      }>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          reject(new Error(`CLI timed out. stdout=${stdout} stderr=${stderr}`));
        }, 10_000);
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString();
          if (stdout.includes('Configured targets (')) {
            clearTimeout(timer);
            resolve({
              baseUrl: `http://127.0.0.1:${port}`,
              stop: () =>
                new Promise<void>((resStop) => {
                  if (child.exitCode !== null) {
                    resStop();
                    return;
                  }
                  child.once('exit', () => resStop());
                  child.kill('SIGTERM');
                })
            });
          }
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString();
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`CLI exited early (${code}): ${stderr}`));
        });
      });
    };

    // 2. Start CLI in dynamic mode (--no-auth --port port1) -> uses ~/.mcp-route-proxy/targets.json
    const proc1 = await spawnProxy(['--no-auth', '--port', String(port1)], port1);
    const addRes = await fetch(`${proc1.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'dyn_one', url: alpha.url })
    });
    expect(addRes.status).toBe(201);
    await proc1.stop();

    const expectedTargetsFile = path.join(homeDir, '.mcp-route-proxy', 'targets.json');
    const savedFile = JSON.parse(readFileSync(expectedTargetsFile, 'utf8')) as {
      targets: Array<{ id: string; url: string }>;
    };
    expect(savedFile.targets).toEqual([{ id: 'dyn_one', url: alpha.url }]);

    // 3. Restart CLI -> automatically reloads dyn_one from ~/.mcp-route-proxy/targets.json
    const port2 = await allocateFreePort();
    const proc2 = await spawnProxy(['--no-auth', '--port', String(port2)], port2);
    const list2 = await fetch(`${proc2.baseUrl}/api/targets`);
    await expect(list2.json()).resolves.toMatchObject({
      mode: 'dynamic',
      targetsFile: expectedTargetsFile,
      targets: [{ id: 'dyn_one', url: alpha.url }]
    });
    await proc2.stop();

    // 4. Start CLI with static -t -> static takes precedence, ignores targets.json and rejects POST with 409
    const port3 = await allocateFreePort();
    const proc3 = await spawnProxy(
      ['--no-auth', '--port', String(port3), '-t', `only_static=${beta.url}`],
      port3
    );
    const list3 = await fetch(`${proc3.baseUrl}/api/targets`);
    await expect(list3.json()).resolves.toMatchObject({
      mode: 'static',
      targetsFile: null,
      targets: [{ id: 'only_static', url: beta.url }]
    });
    const staticDeny = await fetch(`${proc3.baseUrl}/api/targets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'dyn_two', url: alpha.url })
    });
    expect(staticDeny.status).toBe(409);
    await proc3.stop();

    // targets.json remained intact
    const savedAfterStatic = JSON.parse(readFileSync(expectedTargetsFile, 'utf8')) as {
      targets: Array<{ id: string; url: string }>;
    };
    expect(savedAfterStatic.targets).toEqual([{ id: 'dyn_one', url: alpha.url }]);
  });

  it('rejects unreachable or conflicting targets on POST/PUT without persisting, merges heterogeneous tools, notifies list_changed, and provides soft hints', async () => {
    const startCustomDownstream = async (
      instanceId: string,
      tools: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>
    ) => {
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
            res.status(404).end();
            return;
          }
          await session.transport.handleRequest(req, res, req.body);
          return;
        }
        const server = new Server(
          { name: `custom-${instanceId}`, version: '1.0.0' },
          { capabilities: { tools: {} } }
        );
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: tools.map((tool) => ({
            ...tool,
            inputSchema: tool.inputSchema as { type: 'object'; properties?: Record<string, object> }
          }))
        }));
        server.setRequestHandler(CallToolRequestSchema, async (reqCall) => {
          const exists = tools.some((t) => t.name === reqCall.params.name);
          if (!exists) {
            return {
              isError: true,
              content: [{ type: 'text', text: `Unknown tool: ${reqCall.params.name}` }]
            };
          }
          return {
            content: [
              {
                type: 'text',
                text: `${instanceId}:${reqCall.params.name}:${JSON.stringify(reqCall.params.arguments ?? {})}`
              }
            ]
          };
        });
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
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
        srv.once('error', reject);
      });
      const port = (httpServer.address() as AddressInfo).port;
      return {
        url: `http://127.0.0.1:${port}/mcp`,
        close: async () => {
          await Promise.allSettled(
            Array.from(sessions.values()).map((s) =>
              Promise.allSettled([s.transport.close(), s.server.close()])
            )
          );
          await new Promise<void>((resolve) => {
            httpServer.close(() => resolve());
            httpServer.closeAllConnections?.();
          });
        }
      };
    };

    const dsA = await startCustomDownstream('a', [
      {
        name: 'shared',
        description: 'Same op',
        inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] }
      },
      {
        name: 'only_a',
        description: 'Only A op',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'diff_op',
        description: 'Does A thing',
        inputSchema: {
          type: 'object',
          properties: { a_arg: { type: 'string' } },
          required: ['a_arg']
        }
      }
    ]);
    cleanups.push(() => dsA.close());

    const dsB = await startCustomDownstream('b', [
      {
        name: 'shared',
        description: 'Same op',
        inputSchema: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] }
      },
      {
        name: 'only_b',
        description: 'Only B op',
        inputSchema: { type: 'object', properties: {} }
      },
      {
        name: 'diff_op',
        description: 'Does B thing',
        inputSchema: {
          type: 'object',
          properties: { b_arg: { type: 'number' } },
          required: ['b_arg']
        }
      }
    ]);
    cleanups.push(() => dsB.close());

    const dsConflict = await startCustomDownstream('conflict', [
      {
        name: 'bad_tool',
        inputSchema: {
          type: 'object',
          properties: { mcp_instance_id: { type: 'string' } }
        }
      }
    ]);
    cleanups.push(() => dsConflict.close());

    const deadPort = await allocateFreePort();
    const deadUrl = `http://127.0.0.1:${deadPort}/mcp`;

    const tempDir = mkdtempSync(path.join(tmpdir(), 'mcp-route-proxy-hetero-e2e-'));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const targetStore = new TargetStore(path.join(tempDir, 'targets.json'));

    const config: ProxyConfig = {
      host: '127.0.0.1',
      port: 0,
      mcpPath: '/mcp',
      stateless: false,
      routeParamName: 'mcp_instance_id',
      routeParamDescription: 'Target instance ID',
      timeoutMs: 3_000,
      targets: []
    };

    const router = new TargetRouter(config, silentLogger);
    await router.initialize();
    const proxy = await startProxyHttpServer(config, router, silentLogger, {
      targetsMode: 'dynamic',
      targetStore
    });
    cleanups.push(() => proxy.close());

    // Offline target rejected on POST without persisting
    const offlinePost = await fetch(proxy.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'dead', url: deadUrl })
    });
    expect(offlinePost.status).toBe(502);
    await expect(targetStore.load()).resolves.toEqual([]);
    expect(router.targetIds).toEqual([]);

    // Conflicting routeParam target rejected with 409 without persisting
    const conflictPost = await fetch(proxy.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'bad', url: dsConflict.url })
    });
    expect(conflictPost.status).toBe(409);
    await expect(targetStore.load()).resolves.toEqual([]);

    // Add A (online)
    const addA = await fetch(proxy.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'a', url: dsA.url })
    });
    expect(addA.status).toBe(201);

    // PUT offline URL rejected with 502 and leaves A intact
    const badPut = await fetch(`${proxy.apiTargetsUrl}/a`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: deadUrl })
    });
    expect(badPut.status).toBe(502);
    expect(router.getTarget('a')?.url).toBe(dsA.url);
    expect(router.getTarget('a')?.connected).toBe(true);
    await expect(targetStore.load()).resolves.toEqual([
      { id: 'a', transportType: 'http', url: dsA.url }
    ]);

    // Connect MCP client listening for notifications/tools/list_changed
    let listChangedResolve!: () => void;
    const listChangedPromise = new Promise<void>((resolve) => {
      listChangedResolve = resolve;
    });
    let listChangedCount = 0;
    const client = new Client({ name: 'hetero-client', version: '1.0.0' });
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      listChangedCount += 1;
      listChangedResolve();
    });
    const transport = new StreamableHTTPClientTransport(new URL(proxy.mcpUrl));
    await client.connect(transport);
    cleanups.push(() => client.close());
    // Give the Streamable HTTP GET SSE stream a moment to attach before mutating targets.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Add B (online) -> triggers heterogeneous merge and list_changed notification
    const addB = await fetch(proxy.apiTargetsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'b', url: dsB.url })
    });
    expect(addB.status).toBe(201);

    await Promise.race([
      listChangedPromise,
      new Promise<void>((_res, rej) =>
        setTimeout(() => rej(new Error('Timed out waiting for tools/list_changed')), 2_000)
      )
    ]);
    expect(listChangedCount).toBeGreaterThanOrEqual(1);

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      'shared',
      'only_a',
      'diff_op',
      'only_b'
    ]);
    const shared = listed.tools.find((t) => t.name === 'shared')!;
    const onlyA = listed.tools.find((t) => t.name === 'only_a')!;
    const onlyB = listed.tools.find((t) => t.name === 'only_b')!;
    const diffOp = listed.tools.find((t) => t.name === 'diff_op')!;

    expect(shared.description).toBe('Same op');
    expect(onlyA.description).toContain('Available only on instances: a.');
    expect(onlyB.description).toContain('Available only on instances: b.');
    expect(diffOp.description).toContain('- [a]: Does A thing');
    expect(diffOp.description).toContain('- [b]: Does B thing');
    expect(diffOp.inputSchema.required).toEqual(['mcp_instance_id']);
    expect(diffOp.inputSchema.properties).toHaveProperty('a_arg');
    expect(diffOp.inputSchema.properties).toHaveProperty('b_arg');

    // Soft hint returned when calling B-only tool on A
    const softHintCall = await client.callTool({
      name: 'only_b',
      arguments: { mcp_instance_id: 'a' }
    });
    expect(softHintCall.isError).toBe(true);
    const contentItems = (softHintCall as { content?: Array<{ type: string; text?: string }> })
      .content ?? [];
    expect(contentItems.some((item) => item.text?.includes('Known available instance(s): b.'))).toBe(
      true
    );

    // Valid call on B succeeds
    const validCall = await client.callTool({
      name: 'only_b',
      arguments: { mcp_instance_id: 'b' }
    });
    expect(validCall.isError).toBeFalsy();
    expect(getFirstText(validCall)).toBe('b:only_b:{}');
  });
});
