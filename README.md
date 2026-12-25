# mcp-route-proxy

Unified MCP multiplexer/proxy server that converges multiple Streamable HTTP MCP instances (including heterogeneous tool sets) behind a single MCP endpoint, routes every tool call via an injected required parameter (default: `mcp_instance_id`), and optionally protects the proxy endpoint with self-issued OAuth 2.0 (`client_credentials`) authentication.

## Features

- **Single unified Streamable HTTP MCP entry point**: Exposes one fixed HTTP URL (`/mcp`, stateful by default or `--stateless`) while forwarding tools to multiple downstream Streamable HTTP MCP instances.
- **Dynamic target management & persistence (`/api/targets`)**: Supports starting with zero targets, dynamically adding/updating/removing downstream targets at runtime via REST API (`/api/targets`), persisting them to a standalone `targets.json` file (with [mcp-route-proxy.targets.schema.json](https://raw.githubusercontent.com/q32757468/mcp-route-proxy/main/mcp-route-proxy.targets.schema.json)), while preserving strict static-mode precedence when static targets are passed via CLI/env/config.
- **Self-issued OAuth 2.0 (`client_credentials`) authentication**: Built-in `client_id` + `client_secret` token issuance (`POST /oauth/token`), HS256 JWT Bearer verification, and RFC 9728 / RFC 8414 discovery metadata (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`).
- **JSON configuration file, CLI generators & JSON Schema**: Supports automatic config discovery, `init-config` scaffolding, `config path|show|schema|targets-schema|validate` inspection commands, strict validation, and accompanying JSON Schemas ([mcp-route-proxy.schema.json](https://raw.githubusercontent.com/q32757468/mcp-route-proxy/main/mcp-route-proxy.schema.json), [mcp-route-proxy.targets.schema.json](https://raw.githubusercontent.com/q32757468/mcp-route-proxy/main/mcp-route-proxy.targets.schema.json)) for IDE autocomplete and AI agent comprehension (see [mcp-route-proxy.example.json](mcp-route-proxy.example.json)).
- **Conflict-safe parameter injection**: Injects a required string parameter (`mcp_instance_id` by default, customizable via `--param`) without `enum` restrictions, detects schema naming collisions, and strips the routing parameter before forwarding calls downstream.

## Usage

### Build

```bash
pnpm install
pnpm build
```

### Generate, Inspect & Validate Configuration

```bash
# Generate default config at ~/.mcp-route-proxy/mcp-route-proxy.config.json (refuses to overwrite unless --force is passed)
npx -y mcp-route-proxy init-config
npx -y mcp-route-proxy init-config ./mcp-route-proxy.config.json --force

# Inspect resolved config path, dynamic targets store, & effective merged config
npx -y mcp-route-proxy config path
npx -y mcp-route-proxy config show

# Print full JSON Schemas (all fields, types, defaults, descriptions)
npx -y mcp-route-proxy config schema
npx -y mcp-route-proxy config targets-schema

# Validate a config file (catches unknown keys, bad types, out-of-range values)
npx -y mcp-route-proxy config validate ~/.mcp-route-proxy/mcp-route-proxy.config.json
```

**Config Discovery & Override Precedence** (lowest to highest):
1. Built-in defaults
2. Config file — searched in order:
   - `-c` / `--config <path>`
   - `MCP_ROUTE_PROXY_CONFIG` environment variable
   - `./mcp-route-proxy.config.json` (current working directory)
   - `~/.mcp-route-proxy/mcp-route-proxy.config.json` (user home directory)
3. Environment variables (`MCP_ROUTE_PROXY_*`)
4. CLI flags

**Targets Mode & Standalone Persistence (`targets.json`)**:
- **Static mode**: If non-empty static `targets` are supplied via `-t`/`--targets`, `MCP_ROUTE_PROXY_TARGETS`, or `targets` in the main config file, static targets take precedence (`targets.json` is neither read nor written, and `/api/targets` mutations return `409 Conflict`).
- **Dynamic mode**: When no static targets are configured (the default for `init-config`), targets are loaded from and persisted to a standalone `targets.json` file resolved in order: `--targets-file` > `MCP_ROUTE_PROXY_TARGETS_FILE` > `config.targetsFile` > `targets.json` in the resolved config file's directory > `~/.mcp-route-proxy/targets.json`.

Example config (see [mcp-route-proxy.example.json](mcp-route-proxy.example.json)):

```json
{
  "$schema": "https://raw.githubusercontent.com/q32757468/mcp-route-proxy/main/mcp-route-proxy.schema.json",
  "host": "127.0.0.1",
  "port": 3100,
  "mcpPath": "/mcp",
  "stateless": false,
  "routeParamName": "mcp_instance_id",
  "timeoutMs": 30000,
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

Start using the auto-discovered config or pass `-c`:

```bash
npx mcp-route-proxy
npx mcp-route-proxy -c ./mcp-route-proxy.config.json
```

### Run via CLI / npx

```bash
# Start mcp-route-proxy on http://127.0.0.1:3100 (Streamable HTTP: /mcp)
npx mcp-route-proxy -t alpha=http://127.0.0.1:4001/mcp -t beta=http://127.0.0.1:4002/mcp

# Enable self-issued OAuth 2.0 client_credentials authentication via CLI
npx mcp-route-proxy -t prod=http://127.0.0.1:4001/mcp \
  --oauth-client agent:super-secret-value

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

### CLI Commands & Options

- `init-config [path] [--force]`: Generate a starter JSON config file (default: `~/.mcp-route-proxy/mcp-route-proxy.config.json`, without static `targets` so dynamic mode works out of the box).
- `config path [-c <path>]`: Print the resolved config file path.
- `config show [options] [--show-secrets]`: Print the effective merged configuration, `targetsMode`, and `targetsFile` as JSON (secrets redacted by default).
- `config schema`: Print the full main config JSON Schema (`mcp-route-proxy.schema.json`) to stdout.
- `config targets-schema`: Print the dynamic `targets.json` JSON Schema (`mcp-route-proxy.targets.schema.json`) to stdout.
- `config validate [path]`: Validate a config file strictly.
- `-c, --config <path>`: Path to JSON configuration file.
- `--targets-file <path>`: Path to standalone dynamic targets JSON file.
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
- `--oauth-client <id:secret>`: Authorized OAuth 2.0 `client_id:client_secret` pair (repeatable).
- `--oauth-token-path <path>`: Self-issued OAuth 2.0 token endpoint path (default: `/oauth/token`).
- `--oauth-token-ttl <seconds>`: Access token lifetime in seconds (default: `3600`).
- `--oauth-issuer <url>`: Explicit OAuth issuer base URL (defaults to incoming request origin).
- `--oauth-signing-secret <secret>`: HMAC-SHA256 secret (min 16 chars) for signing JWT access tokens.
- `--oauth-scope <scope>`: Required OAuth scope on incoming Bearer tokens (repeatable).
- `--no-auth`: Disable OAuth authentication even if enabled in config/env.
- `-h, --help`: Show help.
- `-v, --version`: Show version.

### Environment Variables

- `MCP_ROUTE_PROXY_CONFIG`, `MCP_ROUTE_PROXY_TARGETS_FILE`, `MCP_ROUTE_PROXY_HOST`, `MCP_ROUTE_PROXY_PORT`, `MCP_ROUTE_PROXY_PATH`, `MCP_ROUTE_PROXY_STATELESS`, `MCP_ROUTE_PROXY_PARAM`, `MCP_ROUTE_PROXY_PARAM_DESCRIPTION`, `MCP_ROUTE_PROXY_ALLOWED_HOSTS`, `MCP_ROUTE_PROXY_TIMEOUT`, `MCP_ROUTE_PROXY_TARGETS`, `MCP_ROUTE_PROXY_OAUTH_CLIENTS`, `MCP_ROUTE_PROXY_OAUTH_TOKEN_PATH`, `MCP_ROUTE_PROXY_OAUTH_TOKEN_TTL`, `MCP_ROUTE_PROXY_OAUTH_ISSUER`, `MCP_ROUTE_PROXY_OAUTH_SIGNING_SECRET`, `MCP_ROUTE_PROXY_OAUTH_SCOPES`, `MCP_ROUTE_PROXY_NO_AUTH`.

### HTTP Endpoints & Agent Behavior

- **Streamable HTTP**: `POST` / `GET` / `DELETE` `http://<host>:<port>/mcp` (override path with `--path`)
- **Targets Management API** (unauthenticated REST API):
  - `GET /api/targets`: List all active targets (`mode`, `targetsFile`, `targets` with `connected` and optional `lastError`).
  - `GET /api/targets/schema`: Return JSON Schemas for `targets.json` and `POST`/`PUT` request bodies.
  - `GET /api/targets/:id`: Inspect a single target.
  - `POST /api/targets`: Create or upsert (`{ id, url }`; probes the target online via `connect + listTools` and checks for routing parameter conflicts before saving; returns `502` if unreachable and `409` on parameter collision without persisting; same `id` + same `url` is a no-op `200`, same `id` + different `url` updates `200`, new `id` creates `201`; in dynamic mode, if `url` is already used by another `id`, the previous entry is overwritten/removed and returned in `replacedIds`; returns `409` in static mode).
  - `PUT /api/targets/:id`: Update an existing target's `{ url }` (probes the new URL before saving; returns `502` if unreachable without persisting, `200 unchanged` for the same `url`, `404` if missing, `409` if `url` is already used by another `id`, on routing parameter collision, or in static mode).
  - `DELETE /api/targets/:id`: Remove a target, close its downstream connection, and recompute merged tools (`404` if missing, `409` in static mode).
  - `POST /api/targets/:id/reconnect`: Force reconnect, re-probe `listTools` (preserving the previous snapshot on failure with `lastError`), and recompute merged tools.
- **OAuth 2.0 Token (when enabled)**: `POST http://<host>:<port>/oauth/token` (`grant_type=client_credentials`)
- **OAuth Discovery (when enabled)**: `GET /.well-known/oauth-protected-resource/mcp` and `GET /.well-known/oauth-authorization-server`
- **Health check**: `GET http://<host>:<port>/health` -> `{ status, routeParam, targets, streamableHttp, auth }`
- **Routing, Heterogeneous Merging & Caching**: Downstream instances use Streamable HTTP (`http://` or `https://`). On startup, all configured targets are probed concurrently (individual offline targets do not block startup; routing parameter conflicts fail startup). Tool snapshots are stored per target and merged whenever targets change:
  - Tools present on all targets with identical descriptions and `inputSchema` keep their original definition (with the injected routing parameter).
  - Tools present only on a subset of targets are retained with availability notes in both the tool `description` and the injected routing parameter `description` (explicitly distinguishing unprobed targets when any startup probe failed).
  - Tools with the same name but different descriptions list grouped descriptions per instance ID.
  - Tools with the same name but different `inputSchema` merge `properties` as a union, intersect `required`, relax conflicting constraints, and document per-instance differences in parameter descriptions (omitting inconsistent `title`/`outputSchema`/`annotations`).
  - Clients listening on SSE receive `notifications/tools/list_changed` whenever the merged tool list changes. Missing or unknown routing parameter values return an MCP tool error listing available instance IDs; if a forwarded call fails on a probed instance known not to expose that tool, a soft hint lists known instances that do. (If an unprobed target comes online later, call `POST /api/targets/:id/reconnect` to refresh its tool snapshot.)

## Development & Tests

```bash
pnpm typecheck
pnpm build
pnpm test
```
