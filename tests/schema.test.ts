import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
  extractAndStripRouteParam,
  injectRouteParam,
  RouteParamConflictError
} from '../src/schema.js';

describe('injectRouteParam', () => {
  it('injects required string property without enum and preserves original tools', () => {
    const original: Tool[] = [
      {
        name: 'get_item',
        description: 'Gets an item',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            includeMeta: { type: 'boolean' }
          },
          required: ['id']
        }
      },
      {
        name: 'ping',
        inputSchema: {
          type: 'object'
        }
      }
    ];

    const injected = injectRouteParam(
      original,
      'mcp_instance_id',
      'Target instance ID'
    );

    // Original remains untouched
    expect(original[0]?.inputSchema.required).toEqual(['id']);
    expect(original[0]?.inputSchema.properties).not.toHaveProperty('mcp_instance_id');

    expect(injected[0]?.inputSchema.required).toEqual(['id', 'mcp_instance_id']);
    expect(injected[0]?.inputSchema.properties).toHaveProperty('id');
    expect(injected[0]?.inputSchema.properties?.mcp_instance_id).toEqual({
      type: 'string',
      description: 'Target instance ID'
    });
    expect(injected[0]?.inputSchema.properties?.mcp_instance_id).not.toHaveProperty(
      'enum'
    );

    expect(injected[1]?.inputSchema.required).toEqual(['mcp_instance_id']);
    expect(injected[1]?.inputSchema.properties).toHaveProperty('mcp_instance_id');
  });

  it('throws RouteParamConflictError when tool already defines the route parameter', () => {
    const tools: Tool[] = [
      {
        name: 'get_user',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' }
          },
          required: ['id']
        }
      }
    ];

    expect(() => injectRouteParam(tools, 'id', 'desc')).toThrow(
      RouteParamConflictError
    );
  });
});

describe('extractAndStripRouteParam', () => {
  const known = new Set(['alpha', 'beta']);

  it('extracts valid instance id and strips it without mutating input', () => {
    const input = { mcp_instance_id: 'alpha', id: 'user-123', limit: 10 };
    const result = extractAndStripRouteParam(input, 'mcp_instance_id', known);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.instanceId).toBe('alpha');
    expect(result.forwardArgs).toEqual({ id: 'user-123', limit: 10 });
    expect(input).toHaveProperty('mcp_instance_id', 'alpha');
  });

  it('returns clear error results for missing, empty, invalid type, or unknown id', () => {
    const cases: unknown[] = [
      undefined,
      null,
      'not-an-object',
      {},
      { mcp_instance_id: '' },
      { mcp_instance_id: '   ' },
      { mcp_instance_id: 123 },
      { mcp_instance_id: 'gamma' }
    ];

    for (const raw of cases) {
      const res = extractAndStripRouteParam(raw, 'mcp_instance_id', known);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errorResult.isError).toBe(true);
        expect(res.errorResult.content[0]).toMatchObject({ type: 'text' });
      }
    }

    // Prototype property names must not leak Object.prototype values when omitted.
    const protoMissing = extractAndStripRouteParam({}, 'constructor', known);
    expect(protoMissing.ok).toBe(false);
  });
});
