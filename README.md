# mcp-route-proxy

Unified MCP multiplexer/proxy server that converges multiple homogeneous Streamable HTTP MCP instances behind a single MCP endpoint, routes every tool call via an injected required parameter (default: `mcp_instance_id`), and optionally protects the proxy endpoint with self-issued OAuth 2.0 (`client_credentials`) authentication.

## Features

- **Single unified Streamable HTTP MCP entry point**: Exposes one fixed HTTP URL (`/mcp`, stateful by default or `--stateless`) while forwarding tools to multiple downstream Streamable HTTP MCP instances.
- **Self-issued OAuth 2.0 (`client_credentials`) authentication**: Built-in `client_id` + `client_secret` token issuance (`POST /oauth/token`), HS256 JWT Bearer verification, and RFC 9728 / RFC 8414 discovery metadata (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`).
- **JSON configuration file + JSON Schema**: Supports full configuration via `-c, --config <path>` with strict validation and an accompanying [mcp-route-proxy.schema.json](https://raw.githubusercontent.com/q32757468/mcp-route-proxy/main/mcp-route-proxy.schema.json) for IDE autocomplete and AI agent comprehension (see [mcp-route-proxy.example.json](mcp-route-proxy.example.json)).
- **Conflict-safe parameter injection**: Injects a required string parameter (`mcp_instance_id` by default, customizable via `--param`) without `enum` restrictions, detects schema naming collisions, and strips the routing parameter before forwarding calls downstream.

## Usage

### Build

```bash
pnpm install
pnpm build
```

### Run via Config File

Create a config file based on [mcp-route-proxy.example.json](mcp-route-proxy.example.json):

```json
{
  "$schema": "https://raw.githubusercontent.com/q32757468/mcp-route-proxy/main/mcp-route-proxy.schema.json",
  "host": "127.0.0.1",
  "port": 3100,
  "mcpPath": "/mcp",
  "stateless": false,
  "routeParamName": "mcp_instance_id",
  "timeoutMs": 30000,
  "eagerConnect": false,
  "targets": {
    "prod": "http://127.0.0.1:4001/mcp",
    "staging": "http://127.0.0.1:4002/mcp"
  },
  "auth": {
    "enabled": true,
    "tokenPath": "/oauth/token",
    "tokenTtlSeconds": 3600,
    "signingSecret": "replace-with-random-secret-at-least-16-chars",
    "clients": [
      {
        "clientId": "agent-1",
        "clientSecret": "replace-with-strong-client-secret"
      }
    ]
  }
}
```

Start with `-c` / `--config` (CLI flags override values from the config file):

```bash
npx mcp-route-proxy -c ./mcp-route-proxy.config.json
```

### Run via CLI / npx

```bash
# Start mcp-route-proxy on http://127.0.0.1:3100 (Streamable HTTP: /mcp)
npx mcp-route-proxy -t alpha=http://127.0.0.1:4001/mcp -t beta=http://127.0.0.1:4002/mcp

# Enable self-issued OAuth 2.0 client_credentials authentication via CLI
npx mcp-route-proxy -t prod=http://127.0.0.1:4001/mcp \
  --oauth-client agent=super-secret-value

# Custom port and route parameter name
npx mcp-route-proxy -p 3200 --param target_id \
  -t prod=http://127.0.0.1:4001/mcp \
  -t staging=http://127.0.0.1:4002/mcp

# Pass targets as JSON
npx mcp-route-proxy --targets '{"prod":"http://127.0.0.1:4001/mcp","staging":"http://127.0.0.1:4002/mcp"}'
```

### OAuth 2.0 Client Credentials Flow

When `auth` is enabled, unauthenticated requests to `/mcp` receive `401 Unauthorized` with a `WWW-Authenticate` header pointing to `/.well-known/oauth-protected-resource/mcp`.

Clients can obtain a Bearer access token via either `client_secret_basic` or `client_secret_post`:

```bash
curl -s -X POST http://127.0.0.1:3100/oauth/token \
  -u "agent-1:replace-with-strong-client-secret" \
  -d "grant_type=client_credentials"
```

Then pass `Authorization: Bearer <access_token>` to `/mcp` (or use `@modelcontextprotocol/sdk`'s `ClientCredentialsProvider`).

### CLI Options

- `-c, --config <path>`: Path to JSON configuration file.
- `-t, --target <id=url>`: Downstream Streamable HTTP target mapping (repeatable; `<id>` cannot contain spaces or `=`).
- `--targets <json>`: JSON object (`{"id":"url"}`) or array (`[{"id":"...","url":"..."}]`).
- `-p, --port <number>`: HTTP listen port (default: `3100`).
- `-H, --host <host>`: HTTP bind host (default: `127.0.0.1`).
- `--path <path>`: Streamable HTTP MCP endpoint path (default: `/mcp`).
- `--stateless`: Run Streamable HTTP in stateless mode.
- `--param <name>`: Injected required routing parameter name (default: `mcp_instance_id`).
- `--param-description <text>`: Custom description for the injected routing parameter.
- `--allowed-hosts <csv>`: Comma-separated allowed `Host` header values (recommended when binding `0.0.0.0` / `::`; also overrides automatic localhost `Host` validation).
- `--timeout <ms>`: Downstream connect/request timeout in milliseconds (default: `30000`).
- `--eager`: Connect to all downstream targets eagerly at startup (default: lazy).
- `--oauth-client <id:secret>`: Authorized OAuth 2.0 `client_id:client_secret` pair (repeatable).
- `--oauth-token-path <path>`: Self-issued OAuth 2.0 token endpoint path (default: `/oauth/token`).
- `--oauth-token-ttl <seconds>`: Access token lifetime in seconds (default: `3600`).
- `--oauth-issuer <url>`: Explicit OAuth issuer base URL (defaults to incoming request origin).
- `--oauth-signing-secret <secret>`: HMAC-SHA256 secret (min 16 chars) for signing JWT access tokens.
- `--oauth-scope <scope>`: Required OAuth scope on incoming Bearer tokens (repeatable).
- `--no-auth`: Disable OAuth authentication even if enabled in `--config`.
- `-h, --help`: Show help.
- `-v, --version`: Show version.

### HTTP Endpoints & Agent Behavior

- **Streamable HTTP**: `POST` / `GET` / `DELETE` `http://<host>:<port>/mcp` (override path with `--path`)
- **OAuth 2.0 Token (when enabled)**: `POST http://<host>:<port>/oauth/token` (`grant_type=client_credentials`)
- **OAuth Discovery (when enabled)**: `GET /.well-known/oauth-protected-resource/mcp` and `GET /.well-known/oauth-authorization-server`
- **Health check**: `GET http://<host>:<port>/health` -> `{ status, routeParam, targets, streamableHttp, auth }`
- **Routing & Caching**: Downstream instances must share identical tool schemas over Streamable HTTP (`http://` or `https://`). Schemas are fetched once from the first reachable target and cached (retried lazily on `tools/list` if unreachable at startup). Missing or unknown routing parameter values return an MCP tool error listing available instance IDs.

## Development & Tests

```bash
pnpm typecheck
pnpm build
pnpm test
```
