import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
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
        timeoutMs: 5_000,
        eagerConnect: false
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
        timeoutMs: 5_000,
        eagerConnect: false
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
        timeoutMs: 5_000,
        eagerConnect: false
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
        timeoutMs: 5_000,
        eagerConnect: false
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
            timeoutMs: 5_000,
            eagerConnect: false
          },
          silentLogger
        )
    ).toThrow(/Duplicate target url/);

    const router = new TargetRouter(
      {
        targets: [{ id: 'a', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' }],
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'Instance ID',
        timeoutMs: 5_000,
        eagerConnect: false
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
        timeoutMs: 5_000,
        eagerConnect: false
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

    // Replacing the only target with a new id pointing to the same URL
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
      toolsAvailabilityChanged: false,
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
      toolsAvailabilityChanged: false,
      replacedIds: ['b']
    });
    expect(clientB.closeCalls).toBe(1);
    expect(router.targetIds).toEqual(['c']);

    await router.close();
  });
});
