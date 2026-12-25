import { ErrorCode, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { TargetRouter } from '../src/router.js';
import type { DownstreamClient, Logger } from '../src/types.js';

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {}
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockClient(id: string, label: string): DownstreamClient & { closeCalls: number } {
  let closed = false;
  let closeCalls = 0;
  return {
    id,
    get closeCalls() {
      return closeCalls;
    },
    isClosed: () => closed,
    listTools: async (): Promise<Tool[]> => [
      {
        name: 'echo',
        inputSchema: { type: 'object', properties: {} }
      }
    ],
    callTool: async (): Promise<CallToolResult> => ({
      content: [{ type: 'text', text: label }]
    }),
    close: async () => {
      closeCalls += 1;
      closed = true;
    }
  };
}

describe('TargetRouter runtime hot updates', () => {
  it('starts cleanly with zero targets, returns empty tools, and loads tools after adding a target', async () => {
    const router = new TargetRouter(
      {
        targets: [],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async (target) => makeMockClient(target.id, target.url)
    );

    await router.initialize();
    await expect(router.getInjectedTools()).resolves.toEqual([]);

    const addRes = await router.upsertTarget({
      id: 'one',
      transportType: 'http',
      url: 'http://127.0.0.1:4001/mcp'
    });
    expect(addRes).toEqual({ action: 'created', toolsAvailabilityChanged: true });

    const tools = await router.getInjectedTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.inputSchema.required).toEqual(['mcp_instance_id']);

    const callRes = await router.routeToolCall('echo', { mcp_instance_id: 'one' });
    expect(callRes.isError).toBeFalsy();
    expect((callRes.content[0] as { text: string }).text).toBe(
      'http://127.0.0.1:4001/mcp'
    );

    const delRes = await router.removeTarget('one');
    expect(delRes).toEqual({ removed: true, toolsAvailabilityChanged: true });
    await expect(router.getInjectedTools()).resolves.toEqual([]);

    await router.close();
  });

  it('guards against in-flight connect races when a target is removed or replaced mid-connect', async () => {
    const firstConnect = createDeferred<DownstreamClient>();
    const secondConnect = createDeferred<DownstreamClient>();
    const staleClient = makeMockClient('a', 'old-url');
    const freshClient = makeMockClient('a', 'new-url');
    let connectAttempt = 0;

    const router = new TargetRouter(
      {
        targets: [{ id: 'a', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' }],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async () => {
        connectAttempt += 1;
        return connectAttempt === 1 ? firstConnect.promise : secondConnect.promise;
      }
    );

    // Start calling 'a' while connection is still pending
    const inFlightCall = router.routeToolCall('echo', { mcp_instance_id: 'a' });

    // Update 'a' to a new URL before the first connect completes
    const upsertRes = await router.upsertTarget({
      id: 'a',
      transportType: 'http',
      url: 'http://127.0.0.1:4002/mcp'
    });
    expect(upsertRes).toEqual({ action: 'updated', toolsAvailabilityChanged: false });

    // Start a second call on the updated URL before firstConnect settles
    const secondCall = router.routeToolCall('echo', { mcp_instance_id: 'a' });

    // Now the stale first connect resolves; router must discard & close it without corrupting secondCall
    firstConnect.resolve(staleClient);
    const firstCallResult = await inFlightCall;
    expect(firstCallResult.isError).toBe(true);
    expect(staleClient.closeCalls).toBe(1);

    // Now the second connect resolves and succeeds against new URL
    secondConnect.resolve(freshClient);
    const secondCallResult = await secondCall;
    expect(secondCallResult.isError).toBeFalsy();
    expect((secondCallResult.content[0] as { text: string }).text).toBe('new-url');

    // Remove 'a' -> freshClient must be closed immediately
    await router.removeTarget('a');
    expect(freshClient.closeCalls).toBe(1);

    await router.close();
  });

  it('keeps existing client on unchanged upsert and records/clears lastError on reconnect', async () => {
    let shouldFail = true;
    const clientA = makeMockClient('a', 'ok-a');

    const router = new TargetRouter(
      {
        targets: [{ id: 'a', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' }],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async () => {
        if (shouldFail) {
          throw new Error('ECONNREFUSED');
        }
        return clientA;
      }
    );

    await expect(router.reconnectTarget('a')).rejects.toThrow(/ECONNREFUSED/);
    expect(router.getTarget('a')).toMatchObject({
      id: 'a',
      connected: false,
      lastError: 'ECONNREFUSED'
    });

    shouldFail = false;
    const reconnected = await router.reconnectTarget('a');
    expect(reconnected).toEqual({
      id: 'a',
      transportType: 'http',
      url: 'http://127.0.0.1:4001/mcp',
      connected: true
    });

    // Unchanged upsert keeps the live client untouched
    const unchanged = await router.upsertTarget({
      id: 'a',
      transportType: 'http',
      url: 'http://127.0.0.1:4001/mcp'
    });
    expect(unchanged).toEqual({ action: 'unchanged', toolsAvailabilityChanged: false });
    expect(clientA.closeCalls).toBe(0);

    await router.close();
  });

  it('invalidates stale inFlightToolsFetch when a reachable target is added while another is still connecting', async () => {
    const hangingConnect = createDeferred<DownstreamClient>();
    const workingClient = makeMockClient('b', 'ok-b');

    const router = new TargetRouter(
      {
        targets: [{ id: 'a', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' }],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async (target) => {
        if (target.id === 'a') {
          return hangingConnect.promise;
        }
        return workingClient;
      }
    );

    // Start tools/list while target 'a' hangs during connection
    const staleToolsPromise = router.getInjectedTools();

    // Dynamically add reachable target 'b' while cachedTools is still null and remove 'a'
    await router.upsertTarget({
      id: 'b',
      transportType: 'http',
      url: 'http://127.0.0.1:4002/mcp'
    });
    await router.removeTarget('a');

    // Fresh getInjectedTools resolves immediately via 'b' even before hangingConnect settles
    const freshTools = await router.getInjectedTools();
    expect(freshTools).toHaveLength(1);

    hangingConnect.reject(new Error('timed out'));
    await expect(staleToolsPromise).resolves.toHaveLength(1);

    await router.close();
  });

  it('rejects duplicate target URLs across different ids in constructor and upsertTarget', async () => {
    expect(
      () =>
        new TargetRouter(
          {
            targets: [
              { id: 'a', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' },
              { id: 'b', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' }
            ],
            routeParamName: 'mcp_instance_id',
            routeParamDescription: 'Instance ID',
            timeoutMs: 5_000
          },
          silentLogger
        )
    ).toThrow(/Duplicate target url/);

    const router = new TargetRouter(
      {
        targets: [{ id: 'a', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' }],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async (target) => makeMockClient(target.id, target.url)
    );

    await expect(
      router.upsertTarget({
        id: 'b',
        transportType: 'http',
        url: 'http://127.0.0.1:4001/mcp'
      })
    ).rejects.toThrow(/Duplicate target url/);

    await router.close();
  });

  it('replaces conflicting URL target when replaceUrlConflict is true', async () => {
    const clients = new Map<string, ReturnType<typeof makeMockClient>>();
    const router = new TargetRouter(
      {
        targets: [
          { id: 'a', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' }
        ],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async (target) => {
        const client = makeMockClient(target.id, target.url);
        clients.set(target.id, client);
        return client;
      }
    );

    await router.initialize();
    await router.routeToolCall('echo', { mcp_instance_id: 'a' });
    const clientA = clients.get('a')!;
    expect(clientA.closeCalls).toBe(0);

    // Replacing the only target with a new id pointing to the same URL (unprobed direct upsert)
    const replaceRes = await router.upsertTarget(
      {
        id: 'b',
        transportType: 'http',
        url: 'http://127.0.0.1:4001/mcp'
      },
      { replaceUrlConflict: true }
    );
    expect(replaceRes).toEqual({
      action: 'created',
      toolsAvailabilityChanged: true,
      replacedIds: ['a']
    });
    expect(clientA.closeCalls).toBe(1);
    expect(router.getTarget('a')).toBeUndefined();
    expect(router.getTarget('b')).toMatchObject({
      id: 'b',
      url: 'http://127.0.0.1:4001/mcp',
      connected: false
    });

    const toolsAfterReplace = await router.getInjectedTools();
    expect(toolsAfterReplace).toHaveLength(1);

    const oldIdCall = await router.routeToolCall('echo', { mcp_instance_id: 'a' });
    expect(oldIdCall.isError).toBe(true);

    const newIdCall = await router.routeToolCall('echo', { mcp_instance_id: 'b' });
    expect(newIdCall.isError).toBeFalsy();

    // Updating an existing target to a URL owned by another target removes the other target
    await router.upsertTarget({
      id: 'c',
      transportType: 'http',
      url: 'http://127.0.0.1:4002/mcp'
    });
    const clientB = clients.get('b')!;
    const takeoverRes = await router.upsertTarget(
      {
        id: 'c',
        transportType: 'http',
        url: 'http://127.0.0.1:4001/mcp'
      },
      { replaceUrlConflict: true }
    );
    expect(takeoverRes).toEqual({
      action: 'updated',
      toolsAvailabilityChanged: true,
      replacedIds: ['b']
    });
    expect(clientB.closeCalls).toBe(1);
    expect(router.targetIds).toEqual(['c']);

    await router.close();
  });

  it('probes all targets concurrently on startup, retains stale snapshots on failed reconnect, and appends soft ownership hints on errors', async () => {
    let betaOnline = true;
    let betaListFails = false;

    const router = new TargetRouter(
      {
        targets: [
          { id: 'alpha', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' },
          { id: 'beta', transportType: 'http', url: 'http://127.0.0.1:4002/mcp' }
        ],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async (target) => {
        if (target.id === 'alpha') {
          return {
            id: 'alpha',
            isClosed: () => false,
            listTools: async () => [
              { name: 'common', description: 'Shared', inputSchema: { type: 'object' } },
              { name: 'alpha_only', description: 'Only alpha', inputSchema: { type: 'object' } }
            ],
            callTool: async (name) =>
              name === 'beta_only'
                ? { isError: true, content: [{ type: 'text', text: 'Unknown tool: beta_only' }] }
                : { content: [{ type: 'text', text: `alpha:${name}` }] },
            close: async () => {}
          };
        }
        if (!betaOnline) {
          throw new Error('ECONNREFUSED');
        }
        return {
          id: 'beta',
          isClosed: () => false,
          listTools: async () => {
            if (betaListFails) {
              throw new Error('LIST_TOOLS_BOOM');
            }
            return [
              { name: 'common', description: 'Shared', inputSchema: { type: 'object' } },
              { name: 'beta_only', description: 'Only beta', inputSchema: { type: 'object' } }
            ];
          },
          callTool: async (name) => ({ content: [{ type: 'text', text: `beta:${name}` }] }),
          close: async () => {}
        };
      }
    );

    await router.initialize();
    const initialTools = await router.getInjectedTools();
    expect(initialTools.map((t) => t.name)).toEqual(['common', 'alpha_only', 'beta_only']);
    expect(initialTools[0]?.description).toBe('Shared');
    expect(initialTools[1]?.description).toContain('Available only on instances: alpha.');
    expect(initialTools[2]?.description).toContain('Available only on instances: beta.');

    // Soft hint on wrong-instance call failure
    const wrongRes = await router.routeToolCall('beta_only', { mcp_instance_id: 'alpha' });
    expect(wrongRes.isError).toBe(true);
    expect(wrongRes.content).toHaveLength(2);
    expect((wrongRes.content[1] as { text: string }).text).toContain(
      'Hint: tool "beta_only" is not listed on instance "alpha". Known available instance(s): beta.'
    );

    // Failed reconnect keeps previous snapshot for beta and records lastError
    betaOnline = false;
    await expect(router.reconnectTarget('beta')).rejects.toThrow(/ECONNREFUSED/);
    expect(router.getTarget('beta')).toMatchObject({
      connected: false,
      lastError: 'ECONNREFUSED'
    });
    const toolsAfterFailedReconnect = await router.getInjectedTools();
    expect(toolsAfterFailedReconnect.map((t) => t.name)).toEqual([
      'common',
      'alpha_only',
      'beta_only'
    ]);

    // listTools failure also retains stale snapshot
    betaOnline = true;
    betaListFails = true;
    await expect(router.reconnectTarget('beta')).rejects.toThrow(/LIST_TOOLS_BOOM/);
    expect(router.getTarget('beta')).toMatchObject({
      connected: false,
      lastError: 'LIST_TOOLS_BOOM'
    });
    expect((await router.getInjectedTools()).map((t) => t.name)).toContain('beta_only');

    await router.close();
  });

  it('continues startup when one target is offline and marks it unprobed in tool descriptions', async () => {
    const router = new TargetRouter(
      {
        targets: [
          { id: 'alpha', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' },
          { id: 'offline', transportType: 'http', url: 'http://127.0.0.1:4002/mcp' }
        ],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async (target) => {
        if (target.id === 'offline') {
          throw new Error('ECONNREFUSED');
        }
        return makeMockClient('alpha', 'ok');
      }
    );

    await router.initialize();
    expect(router.getTarget('alpha')?.connected).toBe(true);
    expect(router.getTarget('offline')).toMatchObject({
      connected: false,
      lastError: 'ECONNREFUSED'
    });

    const tools = await router.getInjectedTools();
    expect(tools[0]?.description).toContain(
      'Confirmed available on instances: alpha (not yet probed: offline).'
    );

    await router.close();
  });

  it('does not report toolsAvailabilityChanged when removing empty-tool target and evicts client on fetch failed', async () => {
    let closeCalls = 0;
    let shouldFailCall = false;

    const router = new TargetRouter(
      {
        targets: [],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async (target) => ({
        id: target.id,
        isClosed: () => false,
        listTools: async () => [],
        callTool: async () => {
          if (shouldFailCall) {
            throw new TypeError('fetch failed');
          }
          return { content: [{ type: 'text', text: 'ok' }] };
        },
        close: async () => {
          closeCalls += 1;
        }
      })
    );

    const probed = await router.probeTarget({
      id: 'empty',
      transportType: 'http',
      url: 'http://127.0.0.1:4009/mcp'
    });
    const addRes = await router.upsertTarget(
      { id: 'empty', transportType: 'http', url: 'http://127.0.0.1:4009/mcp' },
      { probed }
    );
    expect(addRes).toEqual({ action: 'created', toolsAvailabilityChanged: false });

    shouldFailCall = true;
    const callRes = await router.routeToolCall('missing', { mcp_instance_id: 'empty' });
    expect(callRes.isError).toBe(true);
    expect(closeCalls).toBe(1);
    expect(router.getTarget('empty')).toMatchObject({
      connected: false,
      lastError: 'fetch failed'
    });

    const delRes = await router.removeTarget('empty');
    expect(delRes).toEqual({ removed: true, toolsAvailabilityChanged: false });

    await router.close();
  });

  it('prevents stale in-flight connect from leaking or clobbering state during reconnectTarget, and keeps client alive on McpError containing "terminated"', async () => {
    const firstConnect = createDeferred<DownstreamClient>();
    const secondConnect = createDeferred<DownstreamClient>();
    const staleClient = makeMockClient('a', 'stale');
    const healthyClient: DownstreamClient & { closeCalls: number } = {
      ...makeMockClient('a', 'healthy'),
      callTool: async () => {
        throw new McpError(ErrorCode.InternalError, 'Process terminated with exit code 1');
      }
    };
    let attempt = 0;

    const router = new TargetRouter(
      {
        targets: [{ id: 'a', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' }],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async () => {
        attempt += 1;
        return attempt === 1 ? firstConnect.promise : secondConnect.promise;
      }
    );

    const staleCall = router.routeToolCall('echo', { mcp_instance_id: 'a' });
    const reconnectPromise = router.reconnectTarget('a');

    secondConnect.resolve(healthyClient);
    await expect(reconnectPromise).resolves.toMatchObject({ id: 'a', connected: true });

    // Stale first connect resolves later -> must close staleClient without replacing healthyClient
    firstConnect.resolve(staleClient);
    const staleRes = await staleCall;
    expect(staleRes.isError).toBe(true);
    expect(staleClient.closeCalls).toBe(1);
    expect(healthyClient.closeCalls).toBe(0);
    expect(router.getTarget('a')).toMatchObject({ connected: true });

    // Application-level McpError mentioning "terminated" must NOT evict healthyClient
    const termRes = await router.routeToolCall('echo', { mcp_instance_id: 'a' });
    expect(termRes.isError).toBe(true);
    expect(healthyClient.closeCalls).toBe(0);
    expect(router.getTarget('a')).toMatchObject({
      connected: true,
      lastError: expect.stringContaining('Process terminated with exit code 1')
    });

    // Stale rejection after healthy reconnect must not overwrite healthy state either
    const staleConnect2 = createDeferred<DownstreamClient>();
    const okConnect2 = createDeferred<DownstreamClient>();
    let attempt2 = 0;
    const router2 = new TargetRouter(
      {
        targets: [{ id: 'b', transportType: 'http', url: 'http://127.0.0.1:4002/mcp' }],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000
      },
      silentLogger,
      async () => {
        attempt2 += 1;
        return attempt2 === 1 ? staleConnect2.promise : okConnect2.promise;
      }
    );
    const staleCall2 = router2.routeToolCall('echo', { mcp_instance_id: 'b' });
    const reconnect2 = router2.reconnectTarget('b');
    okConnect2.resolve(makeMockClient('b', 'ok'));
    await reconnect2;
    staleConnect2.reject(new Error('STALE_CONNECT_ERROR'));
    await staleCall2;
    expect(router2.getTarget('b')).toEqual({
      id: 'b',
      transportType: 'http',
      url: 'http://127.0.0.1:4002/mcp',
      connected: true
    });

    await router.close();
    await router2.close();
  });
});
