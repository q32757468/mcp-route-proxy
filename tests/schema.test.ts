import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
  extractAndStripRouteParam,
  mergeToolsAcrossTargets,
  RouteParamConflictError
} from '../src/schema.js';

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

describe('mergeToolsAcrossTargets', () => {
  it('keeps identical tools untouched across all targets', () => {
    const toolA: Tool = {
      name: 'shared_tool',
      description: 'Same description',
      title: 'Shared Tool',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q']
      }
    };
    const toolB: Tool = {
      name: 'shared_tool',
      description: 'Same description',
      title: 'Shared Tool',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        required: ['q'],
        properties: { q: { type: 'string' } }
      }
    };

    const merged = mergeToolsAcrossTargets(
      [
        { id: 'alpha', tools: [toolA] },
        { id: 'beta', tools: [toolB] }
      ],
      ['alpha', 'beta'],
      'mcp_instance_id',
      'Target instance ID'
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual({
      name: 'shared_tool',
      description: 'Same description',
      title: 'Shared Tool',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string' },
          mcp_instance_id: { type: 'string', description: 'Target instance ID' }
        },
        required: ['q', 'mcp_instance_id']
      }
    });
  });

  it('merges unique tools and annotates ownership (distinguishing unprobed targets)', () => {
    const mergedAllProbed = mergeToolsAcrossTargets(
      [
        {
          id: 'alpha',
          tools: [{ name: 'only_a', description: 'Tool A', inputSchema: { type: 'object' } }]
        },
        {
          id: 'beta',
          tools: [{ name: 'only_b', description: 'Tool B', inputSchema: { type: 'object' } }]
        }
      ],
      ['alpha', 'beta'],
      'mcp_instance_id',
      'Target instance ID'
    );

    expect(mergedAllProbed.map((t) => t.name)).toEqual(['only_a', 'only_b']);
    expect(mergedAllProbed[0]?.description).toBe(
      'Tool A\n\nAvailable only on instances: alpha.'
    );
    expect(mergedAllProbed[0]?.inputSchema.properties?.mcp_instance_id).toEqual({
      type: 'string',
      description: 'Target instance ID (Available on: alpha)'
    });
    expect(mergedAllProbed[1]?.description).toBe(
      'Tool B\n\nAvailable only on instances: beta.'
    );

    const mergedWithUnprobed = mergeToolsAcrossTargets(
      [
        {
          id: 'alpha',
          tools: [{ name: 'only_a', description: 'Tool A', inputSchema: { type: 'object' } }]
        }
      ],
      ['alpha', 'beta'],
      'mcp_instance_id',
      'Target instance ID'
    );
    expect(mergedWithUnprobed[0]?.description).toBe(
      'Tool A\n\nConfirmed available on instances: alpha (not yet probed: beta).'
    );
    expect(mergedWithUnprobed[0]?.inputSchema.properties?.mcp_instance_id).toEqual({
      type: 'string',
      description: 'Target instance ID (Confirmed on: alpha; not yet probed: beta)'
    });
  });

  it('groups different descriptions by content and omits inconsistent metadata', () => {
    const merged = mergeToolsAcrossTargets(
      [
        {
          id: 'a',
          tools: [
            {
              name: 'search',
              description: 'Searches docs',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: {} }
            }
          ]
        },
        {
          id: 'b',
          tools: [
            {
              name: 'search',
              description: 'Searches docs',
              annotations: { readOnlyHint: false },
              inputSchema: { type: 'object' }
            }
          ]
        },
        {
          id: 'c',
          tools: [
            {
              name: 'search',
              description: 'Searches database records',
              annotations: { readOnlyHint: false },
              inputSchema: { type: 'object' }
            }
          ]
        }
      ],
      ['a', 'b', 'c'],
      'mcp_instance_id',
      'Target instance ID'
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.description).toBe(
      'Description varies by instance:\n- [a, b]: Searches docs\n- [c]: Searches database records'
    );
    expect(merged[0]?.annotations).toBeUndefined();
    expect(merged[0]?.inputSchema.required).toEqual(['mcp_instance_id']);
  });

  it('unions divergent inputSchema properties, intersects required, relaxes conflicts, and explains differences', () => {
    const merged = mergeToolsAcrossTargets(
      [
        {
          id: 'a',
          tools: [
            {
              name: 'deploy',
              description: 'Deploy service',
              inputSchema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  service: { type: 'string', description: 'Service name' },
                  target: { type: 'string', enum: ['prod', 'stage'] },
                  retries: { type: 'integer', minimum: 1 },
                  dryRun: { type: 'boolean', description: 'Simulate only' },
                  meta: {
                    type: 'object',
                    properties: { owner: { type: 'string' } },
                    required: ['owner']
                  }
                },
                required: ['service', 'target']
              }
            }
          ]
        },
        {
          id: 'b',
          tools: [
            {
              name: 'deploy',
              description: 'Deploy service',
              inputSchema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  service: { type: 'string', description: 'Service name' },
                  target: { type: 'string', enum: ['stage', 'canary'] },
                  retries: { type: 'string' },
                  force: { type: 'boolean' },
                  meta: {
                    type: 'object',
                    properties: { env: { type: 'string' } },
                    required: ['env']
                  }
                },
                required: ['service', 'retries']
              }
            }
          ]
        }
      ],
      ['a', 'b'],
      'mcp_instance_id',
      'Target instance ID'
    );

    const deploy = merged[0]!;
    expect(deploy.description).toContain('Input schema varies by instance');
    expect(deploy.inputSchema.additionalProperties).toBeUndefined();
    expect(deploy.inputSchema.required).toEqual(['service', 'mcp_instance_id']);

    const props = deploy.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.service).toEqual({ type: 'string', description: 'Service name' });
    expect(props.target?.type).toBe('string');
    expect(props.target?.enum).toEqual(['prod', 'stage', 'canary']);
    expect(String(props.target?.description)).toContain('Required on instances: a.');
    expect(String(props.target?.description)).toContain('Schema varies by instance:');

    expect(props.retries?.type).toEqual(['integer', 'string']);
    expect(props.retries?.minimum).toBeUndefined();
    expect(String(props.retries?.description)).toContain('Required on instances: b.');

    expect(String(props.dryRun?.description)).toContain('Only on instances: a.');
    expect(String(props.force?.description)).toContain('Only on instances: b.');

    const meta = props.meta as {
      type: string;
      properties: Record<string, { description?: string }>;
      required?: string[];
    };
    expect(meta.type).toBe('object');
    expect(meta.required).toBeUndefined();
    expect(meta.properties.owner?.description).toContain('Only on instances: a.');
    expect(meta.properties.env?.description).toContain('Only on instances: b.');
  });

  it('treats reordered required/enum/type arrays and nested omitted empty required as identical', () => {
    const merged = mergeToolsAcrossTargets(
      [
        {
          id: 'a',
          tools: [
            {
              name: 'query',
              description: 'Run query',
              inputSchema: {
                type: 'object',
                properties: {
                  mode: { type: ['string', 'null'], enum: ['fast', 'full'] },
                  filter: {
                    type: 'object',
                    properties: { tag: { type: 'string' } }
                  }
                },
                required: ['mode', 'filter']
              }
            }
          ]
        },
        {
          id: 'b',
          tools: [
            {
              name: 'query',
              description: 'Run query',
              inputSchema: {
                type: 'object',
                properties: {
                  mode: { type: ['null', 'string'], enum: ['full', 'fast'] },
                  filter: {
                    type: 'object',
                    properties: { tag: { type: 'string' } },
                    required: []
                  }
                },
                required: ['filter', 'mode']
              }
            }
          ]
        }
      ],
      ['a', 'b'],
      'mcp_instance_id',
      'Target instance ID'
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.description).toBe('Run query');
  });

  it('preserves map additionalProperties, canonicalizes items/outputSchema, recursively merges array items, and deduplicates duplicate tools per snapshot', () => {
    const merged = mergeToolsAcrossTargets(
      [
        {
          id: 'a',
          tools: [
            {
              name: 'complex',
              description: 'Complex tool',
              outputSchema: {
                type: 'object',
                properties: { ok: { type: 'boolean' }, msg: { type: 'string' } },
                required: ['ok', 'msg']
              },
              inputSchema: {
                type: 'object',
                properties: {
                  tags: {
                    type: 'object',
                    description: 'Tags A',
                    additionalProperties: { type: 'string' }
                  },
                  records: {
                    type: 'array',
                    description: 'Records A',
                    items: {
                      type: 'object',
                      properties: { x: { type: 'string' }, y: { type: 'string' } },
                      required: ['x', 'y']
                    }
                  },
                  mixedItems: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { id: { type: 'string' } },
                      required: ['id']
                    }
                  },
                  nested: {
                    type: 'object',
                    properties: { host: { type: 'string' } },
                    required: ['host']
                  }
                }
              }
            },
            // Duplicate entry in same snapshot must not inflate target count
            {
              name: 'dup_only_a',
              description: 'Only A',
              inputSchema: { type: 'object' }
            },
            {
              name: 'dup_only_a',
              description: 'Only A',
              inputSchema: { type: 'object' }
            }
          ]
        },
        {
          id: 'b',
          tools: [
            {
              name: 'complex',
              description: 'Complex tool',
              outputSchema: {
                type: 'object',
                properties: { msg: { type: 'string' }, ok: { type: 'boolean' } },
                required: ['msg', 'ok']
              },
              inputSchema: {
                type: 'object',
                properties: {
                  tags: {
                    type: 'object',
                    description: 'Tags B',
                    additionalProperties: { type: 'string' }
                  },
                  records: {
                    type: 'array',
                    description: 'Records B',
                    items: {
                      type: 'object',
                      properties: { x: { type: 'string' }, y: { type: 'string' } },
                      required: ['y', 'x']
                    }
                  },
                  mixedItems: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: { code: { type: 'number' } },
                      required: ['code']
                    }
                  },
                  nested: {
                    type: 'object',
                    properties: { port: { type: 'number' } },
                    required: ['port']
                  }
                }
              }
            }
          ]
        }
      ],
      ['a', 'b'],
      'mcp_instance_id',
      'Target instance ID'
    );

    const complex = merged.find((t) => t.name === 'complex')!;
    expect(complex.outputSchema).toBeDefined();
    const props = complex.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props.tags?.additionalProperties).toEqual({ type: 'string' });
    expect(props.records?.items).toEqual({
      type: 'object',
      properties: { x: { type: 'string' }, y: { type: 'string' } },
      required: ['x', 'y']
    });
    expect(props.mixedItems?.items).toMatchObject({
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Only on instances: a. Required on instances: a.' },
        code: { type: 'number', description: 'Only on instances: b. Required on instances: b.' }
      }
    });
    // Parent nested description omits noisy raw JSON dump when only properties/required differed
    expect(String(props.nested?.description ?? '')).not.toContain('Schema varies by instance:');

    const dup = merged.find((t) => t.name === 'dup_only_a')!;
    expect(dup.description).toContain('Available only on instances: a.');
  });

  it('throws RouteParamConflictError when routeParamName appears only in required', () => {
    expect(() =>
      mergeToolsAcrossTargets(
        [
          {
            id: 'a',
            tools: [
              {
                name: 'bad_req',
                inputSchema: {
                  type: 'object',
                  required: ['mcp_instance_id']
                }
              }
            ]
          }
        ],
        ['a'],
        'mcp_instance_id',
        'desc'
      )
    ).toThrow(RouteParamConflictError);
  });

  it('throws RouteParamConflictError when any target tool collides with routeParamName', () => {
    expect(() =>
      mergeToolsAcrossTargets(
        [
          {
            id: 'a',
            tools: [{ name: 'ok', inputSchema: { type: 'object' } }]
          },
          {
            id: 'b',
            tools: [
              {
                name: 'bad',
                inputSchema: {
                  type: 'object',
                  properties: { mcp_instance_id: { type: 'string' } }
                }
              }
            ]
          }
        ],
        ['a', 'b'],
        'mcp_instance_id',
        'desc'
      )
    ).toThrow(RouteParamConflictError);
  });
});
