import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CliArgumentError,
  DEFAULT_HOST,
  DEFAULT_MCP_PATH,
  DEFAULT_OAUTH_TOKEN_PATH,
  DEFAULT_OAUTH_TOKEN_TTL_SECONDS,
  DEFAULT_PORT,
  DEFAULT_ROUTE_PARAM,
  getHelpText,
  parseCliArgs,
  parseOAuthClientSpec,
  parseTargetSpec
} from '../src/cli-parser.js';

describe('parseTargetSpec', () => {
  it('parses standard id=url including query params with =', () => {
    const parsed = parseTargetSpec('env_a=http://127.0.0.1:4001/mcp?token=abc==');
    expect(parsed).toEqual({
      id: 'env_a',
      transportType: 'http',
      url: 'http://127.0.0.1:4001/mcp?token=abc=='
    });
  });

  it('rejects malformed target specs and non-http(s) URLs including sse+ prefixes', () => {
    expect(() => parseTargetSpec('no-equals')).toThrow(CliArgumentError);
    expect(() => parseTargetSpec('=http://localhost:4001')).toThrow(CliArgumentError);
    expect(() => parseTargetSpec('bad id=http://localhost:4001')).toThrow(CliArgumentError);
    expect(() => parseTargetSpec('a=ftp://localhost:4001')).toThrow(CliArgumentError);
    expect(() => parseTargetSpec('a=sse+http://localhost:4001/sse')).toThrow(CliArgumentError);
  });
});

describe('parseOAuthClientSpec', () => {
  it('parses clientId:clientSecret and preserves colons inside clientSecret', () => {
    expect(parseOAuthClientSpec('agent-1:sec:ret:123')).toEqual({
      clientId: 'agent-1',
      clientSecret: 'sec:ret:123'
    });
  });

  it('rejects invalid client specs', () => {
    expect(() => parseOAuthClientSpec('missing-colon')).toThrow(CliArgumentError);
    expect(() => parseOAuthClientSpec(':secret')).toThrow(CliArgumentError);
    expect(() => parseOAuthClientSpec('bad id:secret')).toThrow(CliArgumentError);
    expect(() => parseOAuthClientSpec('agent:')).toThrow(CliArgumentError);
  });
});

describe('parseCliArgs', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function writeTempConfig(filename: string, data: unknown): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'mcp-route-proxy-test-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, filename);
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return filePath;
  }

  it('parses repeated --target flags with sensible defaults', () => {
    const result = parseCliArgs([
      '-t',
      'alpha=http://127.0.0.1:4001/mcp',
      '--target',
      'beta=http://127.0.0.1:4002/mcp'
    ]);

    expect(result.kind).toBe('run');
    if (result.kind !== 'run') return;

    expect(result.config.host).toBe(DEFAULT_HOST);
    expect(result.config.port).toBe(DEFAULT_PORT);
    expect(result.config.mcpPath).toBe(DEFAULT_MCP_PATH);
    expect(result.config.stateless).toBe(false);
    expect(result.config.routeParamName).toBe(DEFAULT_ROUTE_PARAM);
    expect(result.config.auth).toBeUndefined();
    expect(result.config.targets).toEqual([
      { id: 'alpha', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' },
      { id: 'beta', transportType: 'http', url: 'http://127.0.0.1:4002/mcp' }
    ]);
  });

  it('parses --targets json, server options, and CLI oauth flags', () => {
    const result = parseCliArgs([
      '--targets',
      '[{"id":"a","url":"http://127.0.0.1:5001/mcp"},{"id":"b","url":"https://example.com/mcp"}]',
      '-p',
      '3200',
      '-H',
      '0.0.0.0',
      '--param',
      'proxy_target_id',
      '--allowed-hosts',
      'localhost,my-host.internal',
      '--stateless',
      '--eager',
      '--timeout',
      '5000',
      '--oauth-client',
      'svc-a:secret-a',
      '--oauth-token-path',
      '/auth/token',
      '--oauth-token-ttl',
      '900',
      '--oauth-signing-secret',
      '0123456789abcdef0123456789abcdef',
      '--oauth-scope',
      'mcp:tools'
    ]);

    expect(result.kind).toBe('run');
    if (result.kind !== 'run') return;

    expect(result.config.port).toBe(3200);
    expect(result.config.host).toBe('0.0.0.0');
    expect(result.config.routeParamName).toBe('proxy_target_id');
    expect(result.config.allowedHosts).toEqual(['localhost', 'my-host.internal']);
    expect(result.config.stateless).toBe(true);
    expect(result.config.eagerConnect).toBe(true);
    expect(result.config.timeoutMs).toBe(5000);
    expect(result.config.auth).toEqual({
      tokenPath: '/auth/token',
      tokenTtlSeconds: 900,
      signingSecret: '0123456789abcdef0123456789abcdef',
      requiredScopes: ['mcp:tools'],
      clients: [{ clientId: 'svc-a', clientSecret: 'secret-a' }]
    });
  });

  it('loads JSON config via --config and allows CLI overrides', () => {
    const configPath = writeTempConfig('proxy.json', {
      host: '127.0.0.1',
      port: 3456,
      mcpPath: '/custom-mcp',
      stateless: true,
      routeParamName: 'cluster_id',
      routeParamDescription: 'Cluster target',
      allowedHosts: ['127.0.0.1', 'localhost'],
      timeoutMs: 15000,
      eagerConnect: true,
      targets: {
        c1: 'http://127.0.0.1:4101/mcp',
        c2: 'http://127.0.0.1:4102/mcp'
      },
      auth: {
        enabled: true,
        tokenPath: '/oauth/token',
        tokenTtlSeconds: 1800,
        clients: [
          {
            clientId: 'client-1',
            clientSecret: 'secret-1',
            scopes: ['mcp:read']
          }
        ]
      }
    });

    const loaded = parseCliArgs(['-c', configPath]);
    expect(loaded.kind).toBe('run');
    if (loaded.kind !== 'run') return;

    expect(loaded.config).toEqual({
      host: '127.0.0.1',
      port: 3456,
      mcpPath: '/custom-mcp',
      stateless: true,
      routeParamName: 'cluster_id',
      routeParamDescription: 'Cluster target',
      allowedHosts: ['127.0.0.1', 'localhost'],
      timeoutMs: 15000,
      eagerConnect: true,
      targets: [
        { id: 'c1', transportType: 'http', url: 'http://127.0.0.1:4101/mcp' },
        { id: 'c2', transportType: 'http', url: 'http://127.0.0.1:4102/mcp' }
      ],
      auth: {
        tokenPath: DEFAULT_OAUTH_TOKEN_PATH,
        tokenTtlSeconds: 1800,
        clients: [{ clientId: 'client-1', clientSecret: 'secret-1', scopes: ['mcp:read'] }]
      }
    });

    // CLI overrides port, targets, and token TTL while preserving other file fields
    const overridden = parseCliArgs([
      '--config',
      configPath,
      '--port',
      '3999',
      '-t',
      'override=http://127.0.0.1:4999/mcp',
      '--oauth-token-ttl',
      String(DEFAULT_OAUTH_TOKEN_TTL_SECONDS)
    ]);
    expect(overridden.kind).toBe('run');
    if (overridden.kind !== 'run') return;
    expect(overridden.config.port).toBe(3999);
    expect(overridden.config.targets).toEqual([
      { id: 'override', transportType: 'http', url: 'http://127.0.0.1:4999/mcp' }
    ]);
    expect(overridden.config.auth?.tokenTtlSeconds).toBe(DEFAULT_OAUTH_TOKEN_TTL_SECONDS);
    expect(overridden.config.auth?.clients).toHaveLength(1);

    // --no-auth disables auth loaded from config file
    const noAuth = parseCliArgs(['--config', configPath, '--no-auth']);
    expect(noAuth.kind).toBe('run');
    if (noAuth.kind !== 'run') return;
    expect(noAuth.config.auth).toBeUndefined();
  });

  it('respects auth.enabled=false in config file and validates auth edge cases', () => {
    const disabledPath = writeTempConfig('disabled-auth.json', {
      targets: [{ id: 'a', url: 'http://127.0.0.1:4001/mcp' }],
      auth: {
        enabled: false,
        clients: []
      }
    });
    const disabledRes = parseCliArgs(['-c', disabledPath]);
    expect(disabledRes.kind).toBe('run');
    if (disabledRes.kind !== 'run') return;
    expect(disabledRes.config.auth).toBeUndefined();

    const emptyClientsPath = writeTempConfig('empty-clients.json', {
      targets: [{ id: 'a', url: 'http://127.0.0.1:4001/mcp' }],
      auth: {
        enabled: true,
        clients: []
      }
    });
    expect(() => parseCliArgs(['-c', emptyClientsPath])).toThrow(CliArgumentError);

    expect(() =>
      parseCliArgs([
        '-t',
        'a=http://127.0.0.1:4001/mcp',
        '--no-auth',
        '--oauth-client',
        'c:s'
      ])
    ).toThrow(CliArgumentError);

    expect(() =>
      parseCliArgs([
        '-t',
        'a=http://127.0.0.1:4001/mcp',
        '--path',
        '/same',
        '--oauth-client',
        'c:s',
        '--oauth-token-path',
        '/same'
      ])
    ).toThrow(CliArgumentError);
  });

  it('supports --help and --version without requiring targets', () => {
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['-v'])).toEqual({ kind: 'version' });
  });

  it('includes updated Streamable HTTP and OAuth notes without SSE in help output', () => {
    const help = getHelpText();
    expect(help).toContain('Endpoints (once listening):');
    expect(help).toContain('/mcp');
    expect(help).toContain('/oauth/token');
    expect(help).toContain('/health');
    expect(help).toContain('--config');
    expect(help).toContain('--oauth-client');
    expect(help).toContain('--oauth-client agent:super-secret');
    expect(help).not.toContain('/sse');
    expect(help).not.toContain('--no-sse');
  });

  it('rejects duplicate ids, invalid param names, and missing targets', () => {
    expect(() =>
      parseCliArgs([
        '-t',
        'dup=http://127.0.0.1:4001/mcp',
        '-t',
        'dup=http://127.0.0.1:4002/mcp'
      ])
    ).toThrow(CliArgumentError);

    expect(() =>
      parseCliArgs(['-t', 'a=http://127.0.0.1:4001/mcp', '--param', '$bad'])
    ).toThrow(CliArgumentError);

    expect(() => parseCliArgs([])).toThrow(CliArgumentError);
  });
});
