import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TARGETS_SCHEMA_URL } from '../src/config-schema.js';
import { TargetStore } from '../src/target-store.js';

describe('TargetStore', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeStorePath(filename = 'targets.json'): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'mcp-route-proxy-store-'));
    tempDirs.push(dir);
    return path.join(dir, 'nested', filename);
  }

  it('returns empty list when file does not exist and persists targets with $schema', async () => {
    const filePath = makeStorePath();
    const store = new TargetStore(filePath);

    await expect(store.load()).resolves.toEqual([]);

    await store.save([
      { id: 'alpha', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' },
      { id: 'beta', transportType: 'http', url: 'http://127.0.0.1:4002/mcp' }
    ]);

    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as {
      $schema?: string;
      targets?: Array<{ id: string; url: string }>;
    };
    expect(raw.$schema).toBe(TARGETS_SCHEMA_URL);
    expect(raw.targets).toEqual([
      { id: 'alpha', url: 'http://127.0.0.1:4001/mcp' },
      { id: 'beta', url: 'http://127.0.0.1:4002/mcp' }
    ]);

    await expect(store.load()).resolves.toEqual([
      { id: 'alpha', transportType: 'http', url: 'http://127.0.0.1:4001/mcp' },
      { id: 'beta', transportType: 'http', url: 'http://127.0.0.1:4002/mcp' }
    ]);
  });

  it('serializes concurrent save calls cleanly without leaving temp files', async () => {
    const filePath = makeStorePath();
    const store = new TargetStore(filePath);

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        store.save([
          {
            id: `inst-${idx}`,
            transportType: 'http',
            url: `http://127.0.0.1:${4100 + idx}/mcp`
          }
        ])
      )
    );

    const loaded = await store.load();
    expect(loaded).toEqual([
      { id: 'inst-9', transportType: 'http', url: 'http://127.0.0.1:4109/mcp' }
    ]);
    expect(readdirSync(path.dirname(filePath))).toEqual(['targets.json']);
  });

  it('throws clear errors on malformed JSON, invalid schema, duplicate target IDs, or duplicate target URLs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mcp-route-proxy-store-err-'));
    tempDirs.push(dir);

    const badJsonPath = path.join(dir, 'bad-json.json');
    writeFileSync(badJsonPath, '{bad', 'utf8');
    await expect(new TargetStore(badJsonPath).load()).rejects.toThrow(/Invalid JSON/);

    const badSchemaPath = path.join(dir, 'bad-schema.json');
    writeFileSync(badSchemaPath, JSON.stringify({ targets: [], extra: 1 }), 'utf8');
    await expect(new TargetStore(badSchemaPath).load()).rejects.toThrow(
      /Invalid targets file/
    );

    const dupIdsPath = path.join(dir, 'dup-ids.json');
    writeFileSync(
      dupIdsPath,
      JSON.stringify({
        targets: [
          { id: 'dup', url: 'http://127.0.0.1:4001/mcp' },
          { id: 'dup', url: 'http://127.0.0.1:4002/mcp' }
        ]
      }),
      'utf8'
    );
    await expect(new TargetStore(dupIdsPath).load()).rejects.toThrow(/Duplicate target id/);

    const dupUrlsPath = path.join(dir, 'dup-urls.json');
    writeFileSync(
      dupUrlsPath,
      JSON.stringify({
        targets: [
          { id: 'alpha', url: 'http://127.0.0.1:4001/mcp' },
          { id: 'beta', url: 'http://127.0.0.1:4001/mcp' }
        ]
      }),
      'utf8'
    );
    await expect(new TargetStore(dupUrlsPath).load()).rejects.toThrow(/Duplicate target url/);
  });
});
