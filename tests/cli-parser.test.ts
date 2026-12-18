import { describe, expect, it } from 'vitest';
import {
  CliArgumentError,
  DEFAULT_HOST,
  DEFAULT_MCP_PATH,
  DEFAULT_PORT,
  DEFAULT_ROUTE_PARAM,
  DEFAULT_SSE_PATH,
  getHelpText,
  parseCliArgs,
  parseTargetSpec
} from '../src/cli-parser.js';

describe('parseTargetSpec', () => {
  it('parses standard id=url including query params with =', () => {
    const parsed = parseTargetSpec('env_a=http://127.0.0.1:4001/mcp?token=abc==');
    expect(parsed).toEqual({
      id: 'env_a',
      transportType: 'http',
      url: 'http://127.0.0.1:4001/mcp?token=abc==',
      httpTransport: 'auto'
    });
  });

  it('parses explicit sse+ and streamable+ prefixes', () => {
    expect(parseTargetSpec('a=sse+http://localhost:4001/sse').httpTransport).toBe('sse');
    expect(parseTargetSpec('a=sse+http://localhost:4001/sse').url).toBe(
      'http://localhost:4001/sse'
    );
    expect(
      parseTargetSpec('b=streamable+https://example.com/mcp').httpTransport
    ).toBe('streamable-http');
  });

  it('rejects malformed target specs', () => {
    expect(() => parseTargetSpec('no-equals')).toThrow(CliArgumentError);
    expect(() => parseTargetSpec('=http://localhost:4001')).toThrow(CliArgumentError);
    expect(() => parseTargetSpec('bad id=http://localhost:4001')).toThrow(CliArgumentError);
    expect(() => parseTargetSpec('a=ftp://localhost:4001')).toThrow(CliArgumentError);
  });
});

describe('parseCliArgs', () => {
  it('parses repeated --target flags with sensible defaults', () => {
    const result = parseCliArgs([
      '-t',
      'alpha=http://127.0.0.1:4001/mcp',
      '--target',
      'beta=http://127.0.0.1:4002/sse'
    ]);

    expect(result.kind).toBe('run');
    if (result.kind !== 'run') return;

    expect(result.config.host).toBe(DEFAULT_HOST);
    expect(result.config.port).toBe(DEFAULT_PORT);
    expect(result.config.mcpPath).toBe(DEFAULT_MCP_PATH);
    expect(result.config.ssePath).toBe(DEFAULT_SSE_PATH);
    expect(result.config.enableSse).toBe(true);
    expect(result.config.stateless).toBe(false);
    expect(result.config.routeParamName).toBe(DEFAULT_ROUTE_PARAM);
    expect(result.config.targets).toHaveLength(2);
    expect(result.config.targets.map((t) => t.id)).toEqual(['alpha', 'beta']);
  });

  it('parses --targets json and custom server options', () => {
    const result = parseCliArgs([
      '--targets',
      '{"a":"http://127.0.0.1:5001/mcp","b":"sse+http://127.0.0.1:5002/sse"}',
      '-p',
      '3200',
      '-H',
      '0.0.0.0',
      '--param',
      'proxy_target_id',
      '--allowed-hosts',
      'localhost,my-host.internal',
      '--no-sse',
      '--stateless',
      '--eager',
      '--timeout',
      '5000'
    ]);

    expect(result.kind).toBe('run');
    if (result.kind !== 'run') return;

    expect(result.config.port).toBe(3200);
    expect(result.config.host).toBe('0.0.0.0');
    expect(result.config.routeParamName).toBe('proxy_target_id');
    expect(result.config.allowedHosts).toEqual(['localhost', 'my-host.internal']);
    expect(result.config.enableSse).toBe(false);
    expect(result.config.stateless).toBe(true);
    expect(result.config.eagerConnect).toBe(true);
    expect(result.config.timeoutMs).toBe(5000);
    expect(result.config.targets[1]?.httpTransport).toBe('sse');
  });

  it('supports --targets array with explicit transport and rejects conflicting prefixes', () => {
    const ok = parseCliArgs([
      '--targets',
      '[{"id":"a","url":"sse+http://127.0.0.1:5001/sse","transport":"sse"},{"id":"b","url":"http://127.0.0.1:5002/mcp","transport":"streamable-http"}]'
    ]);
    expect(ok.kind).toBe('run');
    if (ok.kind !== 'run') return;
    expect(ok.config.targets).toEqual([
      {
        id: 'a',
        transportType: 'http',
        url: 'http://127.0.0.1:5001/sse',
        httpTransport: 'sse'
      },
      {
        id: 'b',
        transportType: 'http',
        url: 'http://127.0.0.1:5002/mcp',
        httpTransport: 'streamable-http'
      }
    ]);

    expect(() =>
      parseCliArgs([
        '--targets',
        '[{"id":"a","url":"sse+http://127.0.0.1:5001/sse","transport":"streamable-http"}]'
      ])
    ).toThrow(CliArgumentError);
  });

  it('supports --help and --version without requiring targets', () => {
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['-v'])).toEqual({ kind: 'version' });
  });

  it('includes endpoints and agent usage notes in help output', () => {
    const help = getHelpText();
    expect(help).toContain('Endpoints (once listening):');
    expect(help).toContain('/mcp');
    expect(help).toContain('/sse');
    expect(help).toContain('/health');
    expect(help).toContain('--targets');
    expect(help).toContain('--allowed-hosts');
    expect(help).toContain('Notes for Agents & Operators:');
  });

  it('rejects duplicate ids, invalid param names, and colliding paths', () => {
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

    expect(() =>
      parseCliArgs([
        '-t',
        'a=http://127.0.0.1:4001/mcp',
        '--path',
        '/same',
        '--sse-path',
        '/same'
      ])
    ).toThrow(CliArgumentError);

    expect(() => parseCliArgs([])).toThrow(CliArgumentError);
  });
});
