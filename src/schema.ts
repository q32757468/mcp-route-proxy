import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

export interface TargetToolSnapshot {
  id: string;
  tools: Tool[];
}

export class RouteParamConflictError extends Error {
  constructor(toolName: string, paramName: string) {
    super(
      `Tool "${toolName}" already defines parameter "${paramName}". Choose a different name via --param.`
    );
    this.name = 'RouteParamConflictError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

const SCHEMA_MAP_KEYS = new Set(['properties', '$defs', 'definitions', 'patternProperties']);
const SCHEMA_VALUE_KEYS = new Set([
  'items',
  'additionalItems',
  'not',
  'if',
  'then',
  'else',
  'additionalProperties'
]);
const SCHEMA_ARRAY_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);

function canonicalizeSchemaNode(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (!isPlainObject(value)) {
    return value;
  }

  const normalized: Record<string, unknown> = { ...value };
  const isObjectSchema =
    normalized.type === 'object' ||
    (Array.isArray(normalized.type) && normalized.type.includes('object')) ||
    isPlainObject(normalized.properties) ||
    Array.isArray(normalized.required);
  if (isObjectSchema) {
    if (normalized.properties === undefined) {
      normalized.properties = {};
    }
    if (normalized.required === undefined) {
      normalized.required = [];
    }
  }

  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(normalized).sort()) {
    const entry = normalized[key];
    if (entry === undefined) {
      continue;
    }

    if (key === 'required' && Array.isArray(entry)) {
      sorted[key] = [...entry].sort();
    } else if (key === 'enum' && Array.isArray(entry)) {
      sorted[key] = entry
        .map(canonicalizeValue)
        .sort((a, b) => {
          const sa = JSON.stringify(a);
          const sb = JSON.stringify(b);
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        });
    } else if (
      key === 'type' &&
      Array.isArray(entry) &&
      entry.every((item): item is string => typeof item === 'string')
    ) {
      sorted[key] = [...entry].sort();
    } else if (SCHEMA_MAP_KEYS.has(key) && isPlainObject(entry)) {
      const nestedMap: Record<string, unknown> = {};
      for (const propKey of Object.keys(entry).sort()) {
        const propVal = entry[propKey];
        if (propVal !== undefined) {
          nestedMap[propKey] = canonicalizeSchemaNode(propVal);
        }
      }
      sorted[key] = nestedMap;
    } else if (key === 'additionalProperties' && isPlainObject(entry)) {
      sorted[key] = canonicalizeSchemaNode(entry);
    } else if (SCHEMA_VALUE_KEYS.has(key) && key !== 'additionalProperties') {
      sorted[key] = Array.isArray(entry)
        ? entry.map(canonicalizeSchemaNode)
        : canonicalizeSchemaNode(entry);
    } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(entry)) {
      sorted[key] = entry.map(canonicalizeSchemaNode);
    } else {
      sorted[key] = canonicalizeValue(entry);
    }
  }

  return sorted;
}

function canonicalizeSchemaForComparison(schema: unknown): string {
  return JSON.stringify(canonicalizeSchemaNode(schema));
}

function canonicalizeKeywordValue(key: string, value: unknown): string {
  if (SCHEMA_MAP_KEYS.has(key) && isPlainObject(value)) {
    const nestedMap: Record<string, unknown> = {};
    for (const propKey of Object.keys(value).sort()) {
      const propVal = value[propKey];
      if (propVal !== undefined) {
        nestedMap[propKey] = canonicalizeSchemaNode(propVal);
      }
    }
    return JSON.stringify(nestedMap);
  }
  if (SCHEMA_VALUE_KEYS.has(key)) {
    if (isPlainObject(value)) {
      return canonicalizeSchemaForComparison(value);
    }
    if (Array.isArray(value)) {
      return JSON.stringify(value.map(canonicalizeSchemaNode));
    }
    return canonicalizeJson(value);
  }
  if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(value)) {
    return JSON.stringify(value.map(canonicalizeSchemaNode));
  }
  return canonicalizeJson(value);
}

function getSchemaProperties(schema: unknown): Record<string, unknown> {
  if (isPlainObject(schema) && isPlainObject(schema.properties)) {
    return schema.properties;
  }
  return {};
}

function getSchemaRequired(schema: unknown): string[] {
  if (isPlainObject(schema) && Array.isArray(schema.required)) {
    return schema.required.filter((item): item is string => typeof item === 'string');
  }
  return [];
}

function normalizeInputSchema(schema: Tool['inputSchema'] | undefined): Record<string, unknown> {
  if (!isPlainObject(schema)) {
    return { type: 'object' };
  }
  const cloned = structuredClone(schema) as Record<string, unknown>;
  if (cloned.type === undefined) {
    cloned.type = 'object';
  }
  return cloned;
}

/**
 * Canonicalizes an inputSchema for equivalence checking so omitted empty properties/required
 * are treated identically to `{}` / `[]`.
 */
function canonicalizeInputSchemaForComparison(schema: Record<string, unknown>): string {
  return canonicalizeSchemaForComparison(schema);
}

export function validateNoRouteParamConflict(tools: Tool[], paramName: string): void {
  for (const tool of tools) {
    const existingProps = getSchemaProperties(tool.inputSchema);
    const existingRequired = getSchemaRequired(tool.inputSchema);
    if (Object.hasOwn(existingProps, paramName) || existingRequired.includes(paramName)) {
      throw new RouteParamConflictError(tool.name, paramName);
    }
  }
}

function groupByText(
  items: ReadonlyArray<{ id: string; text: string }>
): Array<{ text: string; ids: string[] }> {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const existing = groups.get(item.text);
    if (existing) {
      existing.push(item.id);
    } else {
      groups.set(item.text, [item.id]);
    }
  }
  return Array.from(groups.entries()).map(([text, ids]) => ({ text, ids }));
}

function stripDescription(schema: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key !== 'description') {
      copy[key] = value;
    }
  }
  return copy;
}

function formatSchemaSummary(schema: Record<string, unknown>): string {
  return canonicalizeSchemaForComparison(stripDescription(schema));
}

function mergeTypes(schemas: Record<string, unknown>[]): string | string[] | undefined {
  const types: string[] = [];
  for (const schema of schemas) {
    const rawType = schema.type;
    if (typeof rawType === 'string') {
      if (!types.includes(rawType)) {
        types.push(rawType);
      }
    } else if (
      Array.isArray(rawType) &&
      rawType.every((item): item is string => typeof item === 'string')
    ) {
      for (const item of rawType) {
        if (!types.includes(item)) {
          types.push(item);
        }
      }
    } else {
      // At least one occurrence does not constrain type; keep merged schema permissive.
      return undefined;
    }
  }

  if (types.length === 0) {
    return undefined;
  }
  return types.length === 1 ? types[0] : types;
}

function mergeEnums(schemas: Record<string, unknown>[]): unknown[] | undefined {
  if (!schemas.every((schema) => Array.isArray(schema.enum))) {
    return undefined;
  }
  const seen = new Set<string>();
  const merged: unknown[] = [];
  for (const schema of schemas) {
    for (const item of schema.enum as unknown[]) {
      const key = canonicalizeJson(item);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(structuredClone(item));
      }
    }
  }
  return merged;
}

function mergePropertySchemas(
  occurrences: ReadonlyArray<{ id: string; schema: unknown; isRequired: boolean }>,
  allPresentIds: readonly string[]
): Record<string, unknown> {
  const normalized = occurrences.map((occ) => ({
    id: occ.id,
    schema: isPlainObject(occ.schema)
      ? (structuredClone(occ.schema) as Record<string, unknown>)
      : {},
    isRequired: occ.isRequired
  }));

  const presentOnIds = normalized.map((occ) => occ.id);
  const requiredOnIds = normalized.filter((occ) => occ.isRequired).map((occ) => occ.id);
  const isPresentOnAll = presentOnIds.length === allPresentIds.length;
  const isRequiredInconsistent =
    requiredOnIds.length > 0 && requiredOnIds.length < allPresentIds.length;

  const firstSchema = normalized[0]!.schema;
  const firstCanonical = canonicalizeSchemaForComparison(firstSchema);
  const allSchemasIdentical = normalized.every(
    (occ) => canonicalizeSchemaForComparison(occ.schema) === firstCanonical
  );

  const firstNonDescCanonical = formatSchemaSummary(firstSchema);
  const nonDescDiffers = !normalized.every(
    (occ) => formatSchemaSummary(occ.schema) === firstNonDescCanonical
  );

  let merged: Record<string, unknown>;
  let didMergeNestedObject = false;
  if (allSchemasIdentical) {
    merged = structuredClone(firstSchema);
  } else {
    const schemasOnly = normalized.map((occ) => occ.schema);
    merged = {};

    const mergedType = mergeTypes(schemasOnly);
    if (mergedType !== undefined) {
      merged.type = mergedType;
    }

    const mergedEnum = mergeEnums(schemasOnly);
    if (mergedEnum !== undefined) {
      merged.enum = mergedEnum;
    }

    // Recursively merge nested object properties when every occurrence is an object schema.
    const allHaveObjectProps = schemasOnly.every(
      (schema) =>
        isPlainObject(schema.properties) ||
        schema.type === 'object' ||
        (Array.isArray(schema.type) && schema.type.includes('object'))
    );
    const anyHasProps = schemasOnly.some((schema) => isPlainObject(schema.properties));
    if (allHaveObjectProps && anyHasProps) {
      didMergeNestedObject = true;
      const nestedUnion = mergeObjectSchemas(
        normalized.map((occ) => ({ id: occ.id, schema: occ.schema })),
        false
      );
      merged.properties = nestedUnion.properties;
      if (Array.isArray(nestedUnion.required) && nestedUnion.required.length > 0) {
        merged.required = nestedUnion.required;
      }
      if (nestedUnion.additionalProperties !== undefined) {
        merged.additionalProperties = nestedUnion.additionalProperties;
      }
    }

    // Keep other constraints only when every occurrence agrees on the canonically normalized value.
    const handledKeys = new Set(['type', 'enum', 'description']);
    if (didMergeNestedObject) {
      handledKeys.add('properties');
      handledKeys.add('required');
      handledKeys.add('additionalProperties');
    }
    for (const key of Object.keys(firstSchema)) {
      if (handledKeys.has(key)) {
        continue;
      }
      const firstVal = firstSchema[key];
      const firstValKey = canonicalizeKeywordValue(key, firstVal);
      const allMatch = schemasOnly.every(
        (schema) =>
          Object.hasOwn(schema, key) &&
          canonicalizeKeywordValue(key, schema[key]) === firstValKey
      );
      if (allMatch && firstVal !== undefined) {
        merged[key] = structuredClone(firstVal);
      }
    }

    // Keep strict LLM validators happy when type includes "array" and items diverged across instances.
    const mergedIncludesArray =
      merged.type === 'array' || (Array.isArray(merged.type) && merged.type.includes('array'));
    if (mergedIncludesArray && !Object.hasOwn(merged, 'items')) {
      const allHaveObjectItems = schemasOnly.every((schema) => isPlainObject(schema.items));
      if (allHaveObjectItems) {
        merged.items = mergePropertySchemas(
          normalized.map((occ) => ({
            id: occ.id,
            schema: occ.schema.items,
            isRequired: false
          })),
          presentOnIds
        );
      } else {
        merged.items = {};
      }
    }

    const descGroups = groupByText(
      normalized.map((occ) => ({
        id: occ.id,
        text: typeof occ.schema.description === 'string' ? occ.schema.description.trim() : ''
      }))
    );
    if (descGroups.length === 1) {
      if (descGroups[0]!.text.length > 0) {
        merged.description = descGroups[0]!.text;
      }
    } else {
      merged.description = descGroups
        .map((group) => `[${group.ids.join(', ')}]: ${group.text || '(no description)'}`)
        .join('; ');
    }
  }

  const notes: string[] = [];
  if (!isPresentOnAll) {
    notes.push(`Only on instances: ${presentOnIds.join(', ')}.`);
  }
  if (isRequiredInconsistent) {
    notes.push(`Required on instances: ${requiredOnIds.join(', ')}.`);
  }
  if (nonDescDiffers) {
    // Skip dumping the entire nested object JSON into the parent description when child fields
    // were already recursively merged and annotated individually.
    const skipParentSchemaDump =
      didMergeNestedObject &&
      normalized.every((occ) => {
        const stripNested = (obj: Record<string, unknown>) =>
          Object.fromEntries(
            Object.entries(obj).filter(
              ([key]) => key !== 'description' && key !== 'properties' && key !== 'required'
            )
          );
        return (
          canonicalizeSchemaForComparison(stripNested(occ.schema)) ===
          canonicalizeSchemaForComparison(stripNested(firstSchema))
        );
      });
    if (!skipParentSchemaDump) {
      const schemaGroups = groupByText(
        normalized.map((occ) => ({
          id: occ.id,
          text: formatSchemaSummary(occ.schema)
        }))
      );
      if (schemaGroups.length > 1) {
        notes.push(
          `Schema varies by instance: ${schemaGroups
            .map((group) => `[${group.ids.join(', ')}]: ${group.text}`)
            .join('; ')}.`
        );
      }
    }
  }

  if (notes.length > 0) {
    const baseDesc = typeof merged.description === 'string' ? merged.description.trim() : '';
    merged.description = baseDesc ? `${baseDesc} (${notes.join(' ')})` : notes.join(' ');
  }

  return merged;
}

function mergeObjectSchemas(
  entries: ReadonlyArray<{ id: string; schema: Record<string, unknown> }>,
  isTopLevel: boolean
): Record<string, unknown> {
  const allPresentIds = entries.map((entry) => entry.id);
  const propKeys: string[] = [];
  const seenKeys = new Set<string>();

  for (const entry of entries) {
    const props = getSchemaProperties(entry.schema);
    for (const key of Object.keys(props)) {
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        propKeys.push(key);
      }
    }
  }

  const mergedProps: Record<string, unknown> = {};
  for (const propKey of propKeys) {
    const occurrences: Array<{ id: string; schema: unknown; isRequired: boolean }> = [];
    for (const entry of entries) {
      const props = getSchemaProperties(entry.schema);
      if (!Object.hasOwn(props, propKey)) {
        continue;
      }
      const requiredSet = new Set(getSchemaRequired(entry.schema));
      occurrences.push({
        id: entry.id,
        schema: props[propKey],
        isRequired: requiredSet.has(propKey)
      });
    }
    mergedProps[propKey] = mergePropertySchemas(occurrences, allPresentIds);
  }

  // Required is the intersection across all instances so callers aren't forced to send instance-only params.
  const requiredSets = entries.map((entry) => new Set(getSchemaRequired(entry.schema)));
  const intersectionRequired = propKeys.filter((key) =>
    requiredSets.every((set) => set.has(key))
  );

  const result: Record<string, unknown> = {
    type: 'object',
    properties: mergedProps
  };

  if (intersectionRequired.length > 0 || isTopLevel) {
    result.required = intersectionRequired;
  }

  // Keep additionalProperties only when all instances agree and doing so won't reject union properties.
  const firstAdditional = entries[0]!.schema.additionalProperties;
  const firstAdditionalCanonical = canonicalizeKeywordValue(
    'additionalProperties',
    firstAdditional
  );
  const allAdditionalSame = entries.every(
    (entry) =>
      Object.hasOwn(entry.schema, 'additionalProperties') &&
      canonicalizeKeywordValue('additionalProperties', entry.schema.additionalProperties) ===
        firstAdditionalCanonical
  );
  if (allAdditionalSame && firstAdditional !== undefined) {
    const expandedProps = entries.some(
      (entry) => Object.keys(getSchemaProperties(entry.schema)).length < propKeys.length
    );
    if (!(firstAdditional === false && expandedProps)) {
      result.additionalProperties = structuredClone(firstAdditional);
    }
  }

  if (isTopLevel) {
    const handled = new Set(['type', 'properties', 'required', 'additionalProperties']);
    for (const key of Object.keys(entries[0]!.schema)) {
      if (handled.has(key)) {
        continue;
      }
      const firstVal = entries[0]!.schema[key];
      const firstKey = canonicalizeKeywordValue(key, firstVal);
      const allMatch = entries.every(
        (entry) =>
          Object.hasOwn(entry.schema, key) &&
          canonicalizeKeywordValue(key, entry.schema[key]) === firstKey
      );
      if (allMatch && firstVal !== undefined) {
        result[key] = structuredClone(firstVal);
      }
    }
  }

  return result;
}

function pickIdenticalOptionalField<K extends 'title' | 'outputSchema' | 'annotations'>(
  present: ReadonlyArray<{ id: string; tool: Tool }>,
  field: K
): Tool[K] | undefined {
  const serialize = field === 'outputSchema' ? canonicalizeSchemaForComparison : canonicalizeJson;
  const firstVal = present[0]!.tool[field];
  const firstHas = firstVal !== undefined;
  const firstKey = firstHas ? serialize(firstVal) : undefined;
  const allMatch = present.every((entry) => {
    const val = entry.tool[field];
    if (firstHas) {
      return val !== undefined && serialize(val) === firstKey;
    }
    return val === undefined;
  });
  return allMatch && firstHas ? structuredClone(firstVal) : undefined;
}

function formatAvailabilityNote(
  presentIds: readonly string[],
  unprobedIds: readonly string[]
): string {
  if (unprobedIds.length === 0) {
    return `Available only on instances: ${presentIds.join(', ')}.`;
  }
  return `Confirmed available on instances: ${presentIds.join(', ')} (not yet probed: ${unprobedIds.join(', ')}).`;
}

/**
 * Merges tool definitions from heterogeneous downstream targets into a single unified list
 * and injects the required routing parameter on every resulting tool.
 */
export function mergeToolsAcrossTargets(
  snapshots: readonly TargetToolSnapshot[],
  allTargetIds: readonly string[],
  paramName: string,
  paramDescription: string
): Tool[] {
  for (const snapshot of snapshots) {
    validateNoRouteParamConflict(snapshot.tools, paramName);
  }

  if (snapshots.length === 0) {
    return [];
  }

  const probedIdSet = new Set(snapshots.map((snapshot) => snapshot.id));
  const unprobedIds = allTargetIds.filter((id) => !probedIdSet.has(id));

  const toolOrder: string[] = [];
  const toolEntries = new Map<string, Array<{ id: string; tool: Tool }>>();

  for (const snapshot of snapshots) {
    const seenInSnapshot = new Set<string>();
    for (const tool of snapshot.tools) {
      if (seenInSnapshot.has(tool.name)) {
        continue;
      }
      seenInSnapshot.add(tool.name);
      let bucket = toolEntries.get(tool.name);
      if (!bucket) {
        bucket = [];
        toolEntries.set(tool.name, bucket);
        toolOrder.push(tool.name);
      }
      bucket.push({ id: snapshot.id, tool });
    }
  }

  return toolOrder.map((toolName) => {
    const present = toolEntries.get(toolName)!;
    const presentIds = present.map((entry) => entry.id);
    const isAllTargets =
      unprobedIds.length === 0 && presentIds.length === allTargetIds.length;

    const descGroups = groupByText(
      present.map((entry) => ({
        id: entry.id,
        text: typeof entry.tool.description === 'string' ? entry.tool.description.trim() : ''
      }))
    );

    const normalizedSchemas = present.map((entry) => ({
      id: entry.id,
      schema: normalizeInputSchema(entry.tool.inputSchema)
    }));
    const firstSchemaCanonical = canonicalizeInputSchemaForComparison(
      normalizedSchemas[0]!.schema
    );
    const schemaIdentical = normalizedSchemas.every(
      (entry) => canonicalizeInputSchemaForComparison(entry.schema) === firstSchemaCanonical
    );

    let description: string | undefined;
    if (isAllTargets && descGroups.length === 1 && schemaIdentical) {
      description = present[0]!.tool.description;
    } else {
      const sections: string[] = [];
      if (descGroups.length === 1) {
        if (descGroups[0]!.text.length > 0) {
          sections.push(descGroups[0]!.text);
        }
      } else {
        sections.push(
          [
            'Description varies by instance:',
            ...descGroups.map(
              (group) => `- [${group.ids.join(', ')}]: ${group.text || '(no description)'}`
            )
          ].join('\n')
        );
      }

      if (!isAllTargets) {
        sections.push(formatAvailabilityNote(presentIds, unprobedIds));
      }

      if (!schemaIdentical) {
        sections.push(
          'Input schema varies by instance (merged union of parameters; check parameter descriptions for instance-specific fields and requirements).'
        );
      }

      description = sections.length > 0 ? sections.join('\n\n') : undefined;
    }

    const baseSchema = schemaIdentical
      ? structuredClone(normalizedSchemas[0]!.schema)
      : mergeObjectSchemas(normalizedSchemas, true);

    const existingProps = getSchemaProperties(baseSchema) as Record<string, object>;
    const existingRequired = getSchemaRequired(baseSchema);
    const nextRequired = existingRequired.includes(paramName)
      ? existingRequired
      : [...existingRequired, paramName];

    const routeParamDesc = isAllTargets
      ? paramDescription
      : unprobedIds.length === 0
        ? `${paramDescription} (Available on: ${presentIds.join(', ')})`
        : `${paramDescription} (Confirmed on: ${presentIds.join(', ')}; not yet probed: ${unprobedIds.join(', ')})`;

    const mergedTool: Tool = {
      name: toolName,
      ...(description !== undefined ? { description } : {}),
      inputSchema: {
        ...baseSchema,
        type: 'object',
        properties: {
          ...existingProps,
          [paramName]: {
            type: 'string',
            description: routeParamDesc
          }
        },
        required: nextRequired
      }
    };

    const title = pickIdenticalOptionalField(present, 'title');
    if (title !== undefined) {
      mergedTool.title = title;
    }
    const outputSchema = pickIdenticalOptionalField(present, 'outputSchema');
    if (outputSchema !== undefined) {
      mergedTool.outputSchema = outputSchema;
    }
    const annotations = pickIdenticalOptionalField(present, 'annotations');
    if (annotations !== undefined) {
      mergedTool.annotations = annotations;
    }

    return mergedTool;
  });
}

export type ExtractRouteParamResult =
  | {
      ok: true;
      instanceId: string;
      forwardArgs: Record<string, unknown>;
    }
  | {
      ok: false;
      errorResult: CallToolResult;
    };

function makeTextError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }]
  };
}

export function extractAndStripRouteParam(
  rawArgs: unknown,
  paramName: string,
  knownIds: ReadonlySet<string>
): ExtractRouteParamResult {
  if (rawArgs === undefined || rawArgs === null) {
    return {
      ok: false,
      errorResult: makeTextError(
        `Missing required routing parameter "${paramName}". Available instances: ${formatKnownIds(knownIds)}`
      )
    };
  }

  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return {
      ok: false,
      errorResult: makeTextError(
        `Tool arguments must be a JSON object containing required parameter "${paramName}".`
      )
    };
  }

  const record = rawArgs as Record<string, unknown>;
  const rawId = Object.hasOwn(record, paramName) ? record[paramName] : undefined;

  if (typeof rawId !== 'string' || rawId.trim().length === 0) {
    return {
      ok: false,
      errorResult: makeTextError(
        `Missing or invalid required parameter "${paramName}" (must be a non-empty string). Available instances: ${formatKnownIds(knownIds)}`
      )
    };
  }

  const instanceId = rawId.trim();
  if (!knownIds.has(instanceId)) {
    return {
      ok: false,
      errorResult: makeTextError(
        `Unknown ${paramName} "${instanceId}". Available instances: ${formatKnownIds(knownIds)}`
      )
    };
  }

  const forwardArgs: Record<string, unknown> = { ...record };
  delete forwardArgs[paramName];

  return {
    ok: true,
    instanceId,
    forwardArgs
  };
}

function formatKnownIds(knownIds: ReadonlySet<string>): string {
  return knownIds.size > 0 ? Array.from(knownIds).join(', ') : '(none)';
}
