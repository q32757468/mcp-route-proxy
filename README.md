# mcp-route-proxy

Unified MCP multiplexer/proxy server that converges multiple homogeneous MCP instances behind a single MCP endpoint and routes every tool call via an injected required parameter (default: `mcp_instance_id`).

## Features

- **Single unified MCP entry point**: Exposes one fixed HTTP URL while forwarding tools to multiple downstream MCP instances.
- **Dual HTTP transport support (upstream & downstream)**:
  - Streamable HTTP (`/mcp`, stateful by default or `--stateless`)
  - Legacy HTTP + SSE (`/sse` + `/messages`, disable via `--no-sse`)
  - Automatic Streamable HTTP -> SSE fallback for downstream targets (or explicit `sse+http://...` / `streamable+http://...`)
- **Conflict-safe parameter injection**: Injects a required string parameter (`mcp_instance_id` by default, customizable via `--param`) without `enum` restrictions, detects schema naming collisions, and strips the routing parameter before forwarding calls downstream.
- **Pure CLI startup**: Ready to run via `npx` without a config file; cleanly extensible for future `stdio` downstream support.

## Usage

### Build

```bash
pnpm install
pnpm build
```

### Run via CLI / npx

```bash
# Start mcp-route-proxy on http://127.0.0.1:3100 (Streamable HTTP: /mcp, SSE: /sse)
npx mcp-route-proxy -t alpha=http://127.0.0.1:4001/mcp -t beta=http://127.0.0.1:4002/sse

# Or run from the local repository checkout after building
npx . -t alpha=http://127.0.0.1:4001/mcp -t beta=http://127.0.0.1:4002/sse

# Custom port and route parameter name
npx mcp-route-proxy -p 3200 --param target_id \
  -t prod=http://127.0.0.1:4001/mcp \
  -t staging=sse+http://127.0.0.1:4002/sse

# Pass targets as JSON
npx mcp-route-proxy --targets '{"prod":"http://127.0.0.1:4001/mcp","staging":"http://127.0.0.1:4002/mcp"}'
```

### CLI Options

- `-t, --target <id=url>`: Downstream target mapping (repeatable; `<id>` cannot contain spaces or `=`). Optional URL prefix: `sse+http(s)://...` or `streamable+http(s)://...` (`auto` by default).
- `--targets <json>`: JSON object (`{"id":"url"}`) or array (`[{"id":"...","url":"...","transport":"auto|streamable-http|sse"}]`).
- `-p, --port <number>`: HTTP listen port (default: `3100`).
- `-H, --host <host>`: HTTP bind host (default: `127.0.0.1`).
- `--path <path>`: Streamable HTTP endpoint path (default: `/mcp`).
- `--sse-path <path>`: Legacy SSE endpoint path (default: `/sse`).
- `--messages-path <path>`: Legacy SSE POST messages path (default: `/messages`).
- `--no-sse`: Disable legacy SSE transport endpoints.
- `--stateless`: Run Streamable HTTP in stateless mode.
- `--param <name>`: Injected required routing parameter name (default: `mcp_instance_id`).
- `--param-description <text>`: Custom description for the injected routing parameter.
- `--allowed-hosts <csv>`: Comma-separated allowed `Host` header values (recommended when binding `0.0.0.0` / `::`; also overrides automatic localhost `Host` validation).
- `--timeout <ms>`: Downstream connect/request timeout in milliseconds (default: `30000`).
- `--eager`: Connect to all downstream targets eagerly at startup (default: lazy).
- `-h, --help`: Show help.
- `-v, --version`: Show version.

### HTTP Endpoints & Agent Behavior

- **Streamable HTTP**: `POST` / `GET` / `DELETE` `http://<host>:<port>/mcp` (override path with `--path`)
- **Legacy SSE**: `GET http://<host>:<port>/sse` + `POST http://<host>:<port>/messages` (unless `--no-sse`)
- **Health check**: `GET http://<host>:<port>/health` -> `{ status, routeParam, targets, streamableHttp, sse }`
- **Routing & Caching**: Downstream instances must share identical tool schemas over `http://` or `https://` (`stdio` not yet supported). Schemas are fetched once from the first reachable target and cached (retried lazily on `tools/list` if unreachable at startup). Missing or unknown routing parameter values return an MCP tool error listing available instance IDs.

## Development & Tests

```bash
pnpm typecheck
pnpm build
pnpm test
```
