import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import {
  API_TARGETS_PATH,
  CONFIG_SCHEMA_URL,
  DEFAULT_CONFIG_FILENAME,
  DEFAULT_TARGETS_FILENAME,
  DEFAULT_USER_CONFIG_DIRNAME,
  TARGETS_SCHEMA_URL
} from '../src/config-schema.js';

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

  function makeTempDir(prefix = 'mcp-route-proxy-test-'): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function writeTempConfig(filePath: string, data: unknown): string {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return filePath;
  }

  function isolatedOpts(overrides?: {
    cwd?: string;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
  }) {
    const base = makeTempDir('mcp-route-proxy-iso-');
    return {
      cwd: overrides?.cwd ?? path.join(base, 'cwd'),
      homeDir: overrides?.homeDir ?? path.join(base, 'home'),
      env: overrides?.env ?? {}
    };
  }

  it('parses repeated --target flags with sensible defaults', () => {
    const opts = isolatedOpts();
    const result = parseCliArgs(
      [
        '-t',
        'alpha=http://127.0.0.1:4001/mcp',
        '--target',
        'beta=http://127.0.0.1:4002/mcp'
      ],
      opts
    );

    expect(result.kind).toBe('run');
    if (result.kind !== 'run') return;

    expect(result.configSource).toBe('none');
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
    const opts = isolatedOpts();
    const result = parseCliArgs(
      [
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
      ],
      opts
    );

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

  it('discovers config by precedence (-c > env > ./config > ~/.mcp-route-proxy/config) and merges env/CLI overrides', () => {
    const base = makeTempDir();
    const cwd = path.join(base, 'proj');
    const homeDir = path.join(base, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    const userConfig = writeTempConfig(
      path.join(homeDir, DEFAULT_USER_CONFIG_DIRNAME, DEFAULT_CONFIG_FILENAME),
      {
        port: 3111,
        targets: { u1: 'http://127.0.0.1:4111/mcp' }
      }
    );
    const localConfig = writeTempConfig(
      path.join(cwd, DEFAULT_CONFIG_FILENAME),
      {
        port: 3222,
        targets: { l1: 'http://127.0.0.1:4222/mcp' }
      }
    );
    const envConfig = writeTempConfig(path.join(base, 'env.json'), {
      port: 3333,
      targets: { e1: 'http://127.0.0.1:4333/mcp' }
    });
    const cliConfig = writeTempConfig(path.join(base, 'cli.json'), {
      port: 3444,
      targets: { c1: 'http://127.0.0.1:4444/mcp' },
      auth: {
        enabled: true,
        clients: [{ clientId: 'c-agent', clientSecret: 'c-secret' }]
      }
    });

    // Only user config exists when cwd has none
    const otherCwd = path.join(base, 'empty-cwd');
    mkdirSync(otherCwd, { recursive: true });
    const fromUser = parseCliArgs([], { cwd: otherCwd, homeDir, env: {} });
    expect(fromUser.kind).toBe('run');
    if (fromUser.kind === 'run') {
      expect(fromUser.configPath).toBe(userConfig);
      expect(fromUser.configSource).toBe('user');
      expect(fromUser.config.port).toBe(3111);
    }

    // Local config beats user config
    const fromLocal = parseCliArgs([], { cwd, homeDir, env: {} });
    expect(fromLocal.kind).toBe('run');
    if (fromLocal.kind === 'run') {
      expect(fromLocal.configPath).toBe(localConfig);
      expect(fromLocal.configSource).toBe('local');
      expect(fromLocal.config.port).toBe(3222);
    }

    // Env MCP_ROUTE_PROXY_CONFIG beats local config, and env vars override file fields
    const fromEnv = parseCliArgs([], {
      cwd,
      homeDir,
      env: {
        MCP_ROUTE_PROXY_CONFIG: envConfig,
        MCP_ROUTE_PROXY_PORT: '3555',
        MCP_ROUTE_PROXY_STATELESS: 'true',
        MCP_ROUTE_PROXY_OAUTH_CLIENTS: 'env-agent:env-secret'
      }
    });
    expect(fromEnv.kind).toBe('run');
    if (fromEnv.kind === 'run') {
      expect(fromEnv.configPath).toBe(envConfig);
      expect(fromEnv.configSource).toBe('env');
      expect(fromEnv.config.port).toBe(3555);
      expect(fromEnv.config.stateless).toBe(true);
      expect(fromEnv.config.auth?.clients).toEqual([
        { clientId: 'env-agent', clientSecret: 'env-secret' }
      ]);
    }

    // -c beats env config, and CLI flags override env overrides
    const fromCli = parseCliArgs(['-c', cliConfig, '--port', '3999'], {
      cwd,
      homeDir,
      env: {
        MCP_ROUTE_PROXY_CONFIG: envConfig,
        MCP_ROUTE_PROXY_PORT: '3555',
        MCP_ROUTE_PROXY_OAUTH_SIGNING_SECRET: 'env-signing-secret-1234567890'
      }
    });
    expect(fromCli.kind).toBe('run');
    if (fromCli.kind === 'run') {
      expect(fromCli.configPath).toBe(cliConfig);
      expect(fromCli.configSource).toBe('cli');
      expect(fromCli.config.port).toBe(3999);
      expect(fromCli.config.auth?.signingSecret).toBe('env-signing-secret-1234567890');
    }
  });

  it('loads JSON config via --config and supports --no-auth override', () => {
    const opts = isolatedOpts();
    mkdirSync(opts.cwd, { recursive: true });
    const configPath = writeTempConfig(path.join(opts.cwd, 'proxy.json'), {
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

    const loaded = parseCliArgs(['-c', configPath], opts);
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

    const overridden = parseCliArgs(
      [
        '--config',
        configPath,
        '--port',
        '3999',
        '-t',
        'override=http://127.0.0.1:4999/mcp',
        '--oauth-token-ttl',
        String(DEFAULT_OAUTH_TOKEN_TTL_SECONDS)
      ],
      opts
    );
    expect(overridden.kind).toBe('run');
    if (overridden.kind !== 'run') return;
    expect(overridden.config.port).toBe(3999);
    expect(overridden.config.targets).toEqual([
      { id: 'override', transportType: 'http', url: 'http://127.0.0.1:4999/mcp' }
    ]);
    expect(overridden.config.auth?.tokenTtlSeconds).toBe(DEFAULT_OAUTH_TOKEN_TTL_SECONDS);

    const noAuth = parseCliArgs(['--config', configPath, '--no-auth'], opts);
    expect(noAuth.kind).toBe('run');
    if (noAuth.kind !== 'run') return;
    expect(noAuth.config.auth).toBeUndefined();
  });

  it('parses init-config and config subcommands (path, show, schema, validate)', () => {
    const opts = isolatedOpts();
    mkdirSync(opts.cwd, { recursive: true });

    expect(parseCliArgs(['init-config'], opts)).toEqual({
      kind: 'init-config',
      targetPath: path.join(
        opts.homeDir,
        DEFAULT_USER_CONFIG_DIRNAME,
        DEFAULT_CONFIG_FILENAME
      ),
      force: false
    });

    expect(
      parseCliArgs(
        ['init-config', '~/.mcp-route-proxy/custom.json', '--force'],
        opts
      )
    ).toEqual({
      kind: 'init-config',
      targetPath: path.join(opts.homeDir, '.mcp-route-proxy', 'custom.json'),
      force: true
    });

    expect(parseCliArgs(['config', 'schema'], opts)).toEqual({
      kind: 'config-schema'
    });

    expect(parseCliArgs(['config', 'targets-schema'], opts)).toEqual({
      kind: 'config-targets-schema'
    });

    const missingPath = parseCliArgs(['config', 'path'], opts);
    expect(missingPath).toEqual({
      kind: 'config-path',
      resolvedPath: undefined,
      source: 'none',
      searchedPaths: [
        path.join(opts.cwd, DEFAULT_CONFIG_FILENAME),
        path.join(opts.homeDir, DEFAULT_USER_CONFIG_DIRNAME, DEFAULT_CONFIG_FILENAME)
      ]
    });

    // config show works even with no config file or targets
    const showDefault = parseCliArgs(['config', 'show', '--port', '3888'], opts);
    expect(showDefault.kind).toBe('config-show');
    if (showDefault.kind === 'config-show') {
      expect(showDefault.resolvedPath).toBeUndefined();
      expect(showDefault.source).toBe('none');
      expect(showDefault.targetsMode).toBe('dynamic');
      expect(showDefault.targetsFile).toBe(
        path.join(opts.homeDir, DEFAULT_USER_CONFIG_DIRNAME, DEFAULT_TARGETS_FILENAME)
      );
      expect(showDefault.effectiveConfig.port).toBe(3888);
      expect(showDefault.effectiveConfig.targets).toEqual([]);
      expect(showDefault.showSecrets).toBe(false);
    }

    const showSecrets = parseCliArgs(['config', 'show', '--show-secrets'], opts);
    expect(showSecrets.kind).toBe('config-show');
    if (showSecrets.kind === 'config-show') {
      expect(showSecrets.showSecrets).toBe(true);
    }

    // config validate validates explicit or discovered config file (including empty targets)
    const validFile = writeTempConfig(path.join(opts.cwd, 'valid.json'), {
      targets: [{ id: 'a', url: 'http://127.0.0.1:4001/mcp' }]
    });
    const validated = parseCliArgs(['config', 'validate', validFile], opts);
    expect(validated.kind).toBe('config-validate');
    if (validated.kind === 'config-validate') {
      expect(validated.filePath).toBe(validFile);
      expect(validated.config.targets).toHaveLength(1);
    }

    const emptyTargetsFile = writeTempConfig(path.join(opts.cwd, 'empty-targets.json'), {
      targets: []
    });
    const validatedEmpty = parseCliArgs(['config', 'validate', emptyTargetsFile], opts);
    expect(validatedEmpty.kind).toBe('config-validate');
    if (validatedEmpty.kind === 'config-validate') {
      expect(validatedEmpty.config.targets).toEqual([]);
    }

    const badFile = writeTempConfig(path.join(opts.cwd, 'bad.json'), {
      unknownField: true
    });
    expect(() => parseCliArgs(['config', 'validate', badFile], opts)).toThrow(
      CliArgumentError
    );

    expect(() => parseCliArgs(['config', 'unknown'], opts)).toThrow(CliArgumentError);
  });

  it('respects auth.enabled=false in config file and validates auth edge cases', () => {
    const opts = isolatedOpts();
    mkdirSync(opts.cwd, { recursive: true });

    const disabledPath = writeTempConfig(path.join(opts.cwd, 'disabled-auth.json'), {
      targets: [{ id: 'a', url: 'http://127.0.0.1:4001/mcp' }],
      auth: {
        enabled: false,
        clients: []
      }
    });
    const disabledRes = parseCliArgs(['-c', disabledPath], opts);
    expect(disabledRes.kind).toBe('run');
    if (disabledRes.kind !== 'run') return;
    expect(disabledRes.config.auth).toBeUndefined();

    const emptyClientsPath = writeTempConfig(path.join(opts.cwd, 'empty-clients.json'), {
      targets: [{ id: 'a', url: 'http://127.0.0.1:4001/mcp' }],
      auth: {
        enabled: true,
        clients: []
      }
    });
    expect(() => parseCliArgs(['-c', emptyClientsPath], opts)).toThrow(CliArgumentError);

    expect(() =>
      parseCliArgs(
        ['-t', 'a=http://127.0.0.1:4001/mcp', '--no-auth', '--oauth-client', 'c:s'],
        opts
      )
    ).toThrow(CliArgumentError);

    expect(() =>
      parseCliArgs(
        [
          '-t',
          'a=http://127.0.0.1:4001/mcp',
          '--path',
          '/same',
          '--oauth-client',
          'c:s',
          '--oauth-token-path',
          '/same'
        ],
        opts
      )
    ).toThrow(CliArgumentError);
  });

  it('supports --help and --version without requiring targets', () => {
    expect(parseCliArgs(['--help'], isolatedOpts())).toEqual({ kind: 'help' });
    expect(parseCliArgs(['-v'], isolatedOpts())).toEqual({ kind: 'version' });
  });

  it('includes config commands, schema URL, and updated OAuth notes without SSE in help output', () => {
    const help = getHelpText();
    expect(help).toContain('Commands:');
    expect(help).toContain('init-config');
    expect(help).toContain('config path');
    expect(help).toContain('config show');
    expect(help).toContain('config schema');
    expect(help).toContain('config targets-schema');
    expect(help).toContain('config validate');
    expect(help).toContain(CONFIG_SCHEMA_URL);
    expect(help).toContain(TARGETS_SCHEMA_URL);
    expect(help).toContain('Endpoints (once listening):');
    expect(help).toContain('/mcp');
    expect(help).toContain(API_TARGETS_PATH);
    expect(help).toContain('/oauth/token');
    expect(help).toContain('/health');
    expect(help).toContain('--config');
    expect(help).toContain('--targets-file');
    expect(help).toContain('--oauth-client');
    expect(help).toContain('--oauth-client agent:super-secret');
    expect(help).not.toContain('/sse');
    expect(help).not.toContain('--no-sse');
  });

  it('resolves dynamic targetsFile precedence (cli > env > config.targetsFile > config-dir > home) and static override', () => {
    const base = makeTempDir();
    const cwd = path.join(base, 'proj');
    const homeDir = path.join(base, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(homeDir, { recursive: true });

    // 1. No config file, no targets -> dynamic mode using ~/.mcp-route-proxy/targets.json
    const bareRun = parseCliArgs([], { cwd, homeDir, env: {} });
    expect(bareRun.kind).toBe('run');
    if (bareRun.kind !== 'run') return;
    expect(bareRun.targetsMode).toBe('dynamic');
    expect(bareRun.config.targets).toEqual([]);
    expect(bareRun.targetsFile).toBe(
      path.join(homeDir, DEFAULT_USER_CONFIG_DIRNAME, DEFAULT_TARGETS_FILENAME)
    );

    // 2. Main config exists without targets -> same directory targets.json
    const localCfgDir = path.join(cwd, 'nested');
    const localCfg = writeTempConfig(path.join(localCfgDir, 'proxy.json'), {
      port: 3101
    });
    const sameDirRun = parseCliArgs(['-c', localCfg], { cwd, homeDir, env: {} });
    expect(sameDirRun.kind).toBe('run');
    if (sameDirRun.kind !== 'run') return;
    expect(sameDirRun.targetsMode).toBe('dynamic');
    expect(sameDirRun.targetsFile).toBe(path.join(localCfgDir, DEFAULT_TARGETS_FILENAME));

    // 3. Explicit targetsFile in config resolves relative to config file directory
    const cfgWithTargetsFile = writeTempConfig(path.join(localCfgDir, 'with-file.json'), {
      targetsFile: './custom/my-targets.json'
    });
    const fileFieldRun = parseCliArgs(['-c', cfgWithTargetsFile], { cwd, homeDir, env: {} });
    expect(fileFieldRun.kind).toBe('run');
    if (fileFieldRun.kind !== 'run') return;
    expect(fileFieldRun.targetsFile).toBe(path.join(localCfgDir, 'custom', 'my-targets.json'));

    // 4. Env overrides config.targetsFile, CLI --targets-file overrides env
    const envRun = parseCliArgs(['-c', cfgWithTargetsFile], {
      cwd,
      homeDir,
      env: { MCP_ROUTE_PROXY_TARGETS_FILE: './env-targets.json' }
    });
    expect(envRun.kind).toBe('run');
    if (envRun.kind !== 'run') return;
    expect(envRun.targetsFile).toBe(path.join(cwd, 'env-targets.json'));

    const cliOverrideRun = parseCliArgs(
      ['-c', cfgWithTargetsFile, '--targets-file', '~/cli-targets.json'],
      {
        cwd,
        homeDir,
        env: { MCP_ROUTE_PROXY_TARGETS_FILE: './env-targets.json' }
      }
    );
    expect(cliOverrideRun.kind).toBe('run');
    if (cliOverrideRun.kind !== 'run') return;
    expect(cliOverrideRun.targetsFile).toBe(path.join(homeDir, 'cli-targets.json'));

    // 5. Static targets present -> static mode, targetsFile ignored
    const staticRun = parseCliArgs(
      ['-c', cfgWithTargetsFile, '-t', 'a=http://127.0.0.1:4001/mcp'],
      { cwd, homeDir, env: {} }
    );
    expect(staticRun.kind).toBe('run');
    if (staticRun.kind !== 'run') return;
    expect(staticRun.targetsMode).toBe('static');
    expect(staticRun.targetsFile).toBeUndefined();
  });

  it('rejects duplicate ids, duplicate urls, and invalid param names', () => {
    const opts = isolatedOpts();
    expect(() =>
      parseCliArgs(
        [
          '-t',
          'dup=http://127.0.0.1:4001/mcp',
          '-t',
          'dup=http://127.0.0.1:4002/mcp'
        ],
        opts
      )
    ).toThrow(CliArgumentError);

    expect(() =>
      parseCliArgs(
        [
          '-t',
          'alpha=http://127.0.0.1:4001/mcp',
          '-t',
          'beta=http://127.0.0.1:4001/mcp'
        ],
        opts
      )
    ).toThrow(/Duplicate target url/);

    expect(() =>
      parseCliArgs(
        [
          '--targets',
          JSON.stringify([
            { id: 'alpha', url: 'http://127.0.0.1:4001/mcp' },
            { id: 'beta', url: 'http://127.0.0.1:4001/mcp' }
          ])
        ],
        opts
      )
    ).toThrow(/Duplicate target url/);

    expect(() =>
      parseCliArgs(['-t', 'a=http://127.0.0.1:4001/mcp', '--param', '$bad'], opts)
    ).toThrow(CliArgumentError);
  });
});
