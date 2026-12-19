import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError
} from '@modelcontextprotocol/sdk/types.js';
import type { TargetRouter } from '../router.js';

export interface ProxyServerIdentity {
  name?: string;
  version?: string;
}

export function createProxyMcpServer(
  router: TargetRouter,
  identity: ProxyServerIdentity = {}
): Server {
  const server = new Server(
    {
      name: identity.name ?? 'mcp-route-proxy',
      version: identity.version ?? '0.1.0'
    },
    {
      capabilities: {
        tools: {
          listChanged: true
        }
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const tools = await router.getInjectedTools();
      return { tools };
    } catch (error) {
      throw new McpError(
        ErrorCode.InternalError,
        error instanceof Error ? error.message : String(error)
      );
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return router.routeToolCall(request.params.name, request.params.arguments);
  });

  return server;
}
