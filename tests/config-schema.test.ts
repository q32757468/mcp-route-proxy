import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CONFIG_SCHEMA_URL,
  createDefaultConfigTemplate,
  generateConfigJsonSchema,
  generateTargetsJsonSchema,
  ProxyConfigFileSchema,
  redactProxyConfigSecrets,
  TARGETS_SCHEMA_URL,
  validateFinalProxyConfig
} from '../src/config-schema.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('config schema and JSON schema file', () => {
  it('keeps mcp-route-proxy.schema.json and mcp-route-proxy.targets.schema.json in sync with Zod schemas', () => {
    const schemaPath = path.join(rootDir, 'mcp-route-proxy.schema.json');
    const diskSchema = JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
    expect(diskSchema.$id).toBe(CONFIG_SCHEMA_URL);
    const generated = generateConfigJsonSchema();
    expect(diskSchema).toEqual(generated);

    const targetsSchemaPath = path.join(rootDir, 'mcp-route-proxy.targets.schema.json');
    const diskTargetsSchema = JSON.parse(
      readFileSync(targetsSchemaPath, 'utf8')
    ) as Record<string, unknown>;
    expect(diskTargetsSchema.$id).toBe(TARGETS_SCHEMA_URL);
    expect(diskTargetsSchema).toEqual(generateTargetsJsonSchema());
  });

  it('validates mcp-route-proxy.example.json cleanly', () => {
    const examplePath = path.join(rootDir, 'mcp-route-proxy.example.json');
    const exampleJson = JSON.parse(readFileSync(examplePath, 'utf8')) as {
      $schema?: string;
    };
    expect(exampleJson.$schema).toBe(CONFIG_SCHEMA_URL);
    const parsed = ProxyConfigFileSchema.parse(exampleJson);
    const finalConfig = validateFinalProxyConfig({
      host: parsed.host,
      port: parsed.port,
      mcpPath: parsed.mcpPath,
      stateless: parsed.stateless,
      routeParamName: parsed.routeParamName,
      routeParamDescription: parsed.routeParamDescription,
      allowedHosts: parsed.allowedHosts,
      timeoutMs: parsed.timeoutMs,
      eagerConnect: parsed.eagerConnect,
      targets: [
        { id: 'prod', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' },
        { id: 'staging', transportType: 'http', url: 'http://127.0.0.1:4002/mcp' }
      ],
      auth: parsed.auth
        ? {
            tokenPath: parsed.auth.tokenPath,
            tokenTtlSeconds: parsed.auth.tokenTtlSeconds,
            issuer: parsed.auth.issuer,
            signingSecret: parsed.auth.signingSecret,
            requiredScopes: parsed.auth.requiredScopes,
            clients: parsed.auth.clients
          }
        : undefined
    });

    expect(finalConfig.auth?.clients).toHaveLength(1);
    expect(finalConfig.targets).toHaveLength(2);
  });

  it('rejects unknown fields, invalid protocols, and malformed OAuth settings', () => {
    expect(
      ProxyConfigFileSchema.safeParse({
        unknownField: true
      }).success
    ).toBe(false);

    expect(
      ProxyConfigFileSchema.safeParse({
        targets: [{ id: 'a', url: 'sse+http://127.0.0.1:4001/sse' }]
      }).success
    ).toBe(false);

    expect(
      ProxyConfigFileSchema.safeParse({
        auth: {
          signingSecret: 'too-short',
          clients: [{ clientId: 'a', clientSecret: 's' }]
        }
      }).success
    ).toBe(false);

    expect(
      ProxyConfigFileSchema.safeParse({
        auth: {
          clients: [{ clientId: 'bad:id', clientSecret: 's' }]
        }
      }).success
    ).toBe(false);
  });

  it('creates a valid empty-targets default config template and redacts secrets safely', () => {
    const template = createDefaultConfigTemplate();
    expect(template.$schema).toBe(CONFIG_SCHEMA_URL);
    expect(template.targets).toBeUndefined();
    const parsed = ProxyConfigFileSchema.parse(template);
    const validated = validateFinalProxyConfig({
      host: parsed.host,
      port: parsed.port,
      mcpPath: parsed.mcpPath,
      stateless: parsed.stateless,
      routeParamName: parsed.routeParamName,
      routeParamDescription: parsed.routeParamDescription,
      allowedHosts: parsed.allowedHosts,
      timeoutMs: parsed.timeoutMs,
      eagerConnect: parsed.eagerConnect,
      targets: [],
      auth: parsed.auth
        ? {
            tokenPath: parsed.auth.tokenPath,
            tokenTtlSeconds: parsed.auth.tokenTtlSeconds,
            signingSecret: parsed.auth.signingSecret,
            clients: parsed.auth.clients
          }
        : undefined
    });

    expect(validated.targets).toEqual([]);
    const redacted = redactProxyConfigSecrets(validated) as {
      auth?: { signingSecret?: string; clients: Array<{ clientSecret: string }> };
    };
    expect(redacted.auth?.signingSecret).toBe('[REDACTED]');
    expect(redacted.auth?.clients[0]?.clientSecret).toBe('[REDACTED]');
    expect(validated.auth?.signingSecret).not.toBe('[REDACTED]');
    expect(validated.auth?.clients[0]?.clientSecret).not.toBe('[REDACTED]');
  });

  it('rejects mcpPath and OAuth tokenPath colliding with reserved /api prefix', () => {
    expect(() =>
      validateFinalProxyConfig({
        host: '127.0.0.1',
        port: 3100,
        mcpPath: '/api',
        stateless: false,
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'desc',
        timeoutMs: 10_000,
        eagerConnect: false,
        targets: []
      })
    ).toThrow(/reserved for management API/);

    expect(() =>
      validateFinalProxyConfig({
        host: '127.0.0.1',
        port: 3100,
        mcpPath: '/api/targets',
        stateless: false,
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'desc',
        timeoutMs: 10_000,
        eagerConnect: false,
        targets: []
      })
    ).toThrow(/reserved for management API/);

    expect(() =>
      validateFinalProxyConfig({
        host: '127.0.0.1',
        port: 3100,
        mcpPath: '/mcp',
        stateless: false,
        routeParamName: 'mcp_instance_id',
        routeParamDescription: 'desc',
        timeoutMs: 10_000,
        eagerConnect: false,
        targets: [],
        auth: {
          tokenPath: '/api/token',
          tokenTtlSeconds: 3600,
          clients: [{ clientId: 'a', clientSecret: 'b' }]
        }
      })
    ).toThrow(/collides with reserved path/);
  });
});
