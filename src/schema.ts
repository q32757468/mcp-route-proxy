import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

export class RouteParamConflictError extends Error {
  constructor(toolName: string, paramName: string) {
    super(
      `Tool "${toolName}" already defines parameter "${paramName}". Choose a different name via --param.`
    );
    this.name = 'RouteParamConflictError';
  }
}

export function injectRouteParam(
  tools: Tool[],
  paramName: string,
  paramDescription: string
): Tool[] {
  return tools.map((tool) => {
    const cloned = structuredClone(tool);
    const schema = cloned.inputSchema ?? { type: 'object' as const };
    const existingProps =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, object>)
        : {};

    if (Object.hasOwn(existingProps, paramName)) {
      throw new RouteParamConflictError(cloned.name, paramName);
    }

    const existingRequired = Array.isArray(schema.required) ? schema.required : [];
    const nextRequired = existingRequired.includes(paramName)
      ? existingRequired
      : [...existingRequired, paramName];

    cloned.inputSchema = {
      ...schema,
      type: 'object',
      properties: {
        ...existingProps,
        [paramName]: {
          type: 'string',
          description: paramDescription
        }
      },
      required: nextRequired
    };

    return cloned;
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
