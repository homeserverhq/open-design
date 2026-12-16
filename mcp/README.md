# opendesign-mcp

Authenticated Streamable HTTP MCP sidecar for OpenDesign.

OpenDesign exposes MCP only over stdio (`od mcp`) and has no bearer-token
support for that client. This sidecar:

- exposes a Streamable HTTP MCP endpoint for multiple agents;
- allows anonymous discovery (`initialize`, `ping`, `tools/list`) so tool
  catalogs can be indexed without credentials;
- requires a bearer token for every action (`tools/call`, resources) and
  enforces `readonly`, `safewrite`, and `all` tool roles;
- preserves OpenDesign tool descriptions, schemas, annotations, and `_meta`;
- runs one isolated `od mcp` child process per downstream MCP session;
- shares OpenDesign's network namespace so the upstream child reaches the
  daemon over loopback without `OD_API_TOKEN`.

```text
Full-access client      -- token: all ------>  sidecar /mcp  --stdio--> od mcp
OpenCode instance       -- token: safewrite ->  sidecar /mcp  --stdio--> od mcp
Read-only agents        -- token: readonly -->  sidecar /mcp  --stdio--> od mcp
```

The sidecar does not apply confirmation prompts. That remains the client's job:
clients can use the preserved annotations for their own confirmation UI, while
agents are constrained by their role's tool set.

## Roles

The policy is reviewed against the target OpenDesign tool manifest. Restricted
roles also verify the live upstream annotations, so annotation changes fail
closed.

| Role | Access |
| --- | --- |
| `readonly` | Read tools only |
| `safewrite` | Read tools plus non-destructive local writes; no deletes and no external sign-in flow |
| `all` | Every tool exposed by the upstream server |

Current tool split:

- `readonly` (12): `list_projects`, `get_active_context`, `get_artifact`,
  `get_project`, `get_file`, `search_files`, `list_files`, `list_skills`,
  `list_plugins`, `get_vela_login_status`, `get_run`, `list_agents`
- `safewrite` adds (7): `collect_brief`, `confirm_brief`, `create_artifact`,
  `write_file`, `create_project`, `start_run`, `cancel_run`
- `all` adds (3): `delete_file`, `delete_project`, `start_vela_login`

`safewrite` deliberately excludes `start_vela_login` because it starts an
external sign-in flow. `delete_file` and `delete_project` are destructive and
are available only under `all`.

Resources are read-only, require a valid bearer token, and are available to all
roles.

## Endpoint

The sidecar listens on `MCP_PORT` (default `7457`) at `/mcp`. It is not
published to the host. Containers attached to the `opendesign-design` network
reach it at:

```text
http://open-design:7457/mcp
```

Health endpoints:

- `GET /healthz` — process liveness, no authentication
- `GET /readyz` — token roles configured and OpenDesign `/api/health` reachable

## Authentication

Discovery requests (`initialize`, `notifications/initialized`, `ping`, and
`tools/list`) do not require a token. They return the complete upstream tool
catalog when anonymous; a valid token filters the catalog to that token's role.
Missing or invalid credentials on discovery are treated as anonymous. This
catalog is public by design, while no OpenDesign data is read or modified.

Action requests (`tools/call`, `resources/list`, `resources/read`) require:

```http
Authorization: Bearer <token>
```

A missing or invalid bearer on an action returns `401` with
`WWW-Authenticate: Bearer`. An anonymous session can perform discovery, then is
bound to the first valid credential that performs an action on it; a different
credential cannot reuse that bound session.

Tokens are configured as SHA-256 hashes in a JSON file mounted read-only at
`OD_MCP_TOKENS_FILE`:

```json
{
  "tokens": [
    {
      "id": "full-access",
      "role": "all",
      "sha256": "<64 lowercase hex characters>"
    },
    {
      "id": "opencode",
      "role": "safewrite",
      "sha256": "<64 lowercase hex characters>",
      "expiresAt": "2027-01-01T00:00:00Z"
    }
  ]
}
```

- At least one active token is required for each role at startup.
- A token ID is an audit identity. Tokens may be rotated independently.
- `expiresAt` and `disabled: true` are optional.
- Authenticated sessions are bound to the token ID and role that created them;
  anonymous sessions bind on their first valid action.
- Send `SIGHUP` after replacing the token file to reload it. Unknown, removed,
  or rotated credentials have their sessions closed. An invalid reload leaves
  the previous configuration active.

Generate a token and its entry:

```bash
node scripts/hash-token.mjs --id full-access --role all
```

The command prints both the raw token (give this to the client exactly once)
and the entry to add to the token file. Do not commit the raw token or
`config/tokens.json`.

## Docker Compose example

The included `docker-compose.yml` runs the stock OpenDesign image and the
sidecar in one stack. The sidecar shares OpenDesign's network namespace.

```bash
cp .env.example .env
# Set OD_API_TOKEN in .env

cp config/tokens.example.json config/tokens.json
# Generate one token per role and replace the placeholder hashes in
# config/tokens.json. Keep the raw tokens for the client configurations.

docker compose up -d --build
docker compose ps
```

The embedded OpenCode runtime is intentionally not part of this stack yet.
Stock OpenDesign has no agent CLI installed; add it later on top of the pinned
OpenDesign base image.

The image version is controlled by `OD_VERSION` in `.env`. Compose passes it to
both the OpenDesign container and the sidecar's build arg, so updating that one
value updates the whole stack. The Dockerfile also pins a default `OD_VERSION`
for standalone builds. Re-run `docker compose up -d --build` after changing it,
and review the tool policy if the OpenDesign version changes the tool manifest.

To connect another stack, attach its containers to the
`opendesign-design` network (declared by this compose file). The sidecar has no
separate service endpoint because it shares OpenDesign's network namespace.

## Client examples

### OpenCode V2

Give OpenCode a `safewrite` or `readonly` token:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "open-design": {
        "type": "remote",
        "url": "http://open-design:7457/mcp",
        "oauth": false,
        "headers": {
          "Authorization": "Bearer {env:OPENDESIGN_MCP_TOKEN}"
        }
      }
    }
  }
}
```

### Other MCP clients

Connect any Streamable HTTP MCP client to `http://open-design:7457/mcp` with a
bearer token. Use an `all` token for clients that provide their own
confirmation UI based on the preserved OpenDesign annotations.

## Local development

Requires Node 22+.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

The tests run the real Streamable HTTP server and SDK client against a mock
stdio upstream (`tests/fixtures/mock-od-mcp.mjs`), so no OpenDesign daemon is
needed.

For running the compiled sidecar directly, point `OD_CLI_PATH` at an installed
OpenDesign daemon CLI and `OD_DAEMON_URL` at a running daemon.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `MCP_HOST` | `0.0.0.0` | HTTP bind host |
| `MCP_PORT` | `7457` | HTTP bind port |
| `OD_DAEMON_URL` | `http://127.0.0.1:7456` | OpenDesign daemon URL used by each `od mcp` child |
| `OD_CLI_PATH` | `/app/apps/daemon/dist/cli.js` | OpenDesign CLI entry used for the upstream child |
| `OD_MCP_TOKENS_FILE` | `/run/secrets/opendesign-mcp-tokens.json` | Token hash configuration |
| `OD_MCP_SESSION_IDLE_MS` | `1800000` | Idle session timeout (30 minutes) |
| `OD_MCP_MAX_SESSIONS` | `64` | Concurrent downstream sessions/upstream processes |
| `OD_MCP_MAX_BODY_BYTES` | `16777216` | Maximum JSON request body size |
| `OD_MCP_UPSTREAM_TIMEOUT_MS` | `30000` | Upstream startup/request timeout |
| `OD_MCP_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |

The sidecar logs structured JSON audit events for authentication failures,
session lifecycle, tool calls, policy denials, and upstream failures. It never
logs bearer tokens, file contents, prompts, or full tool arguments. Upstream
`od mcp` stderr is forwarded with a length cap.

## Security notes

- Do not publish port 7457. Keep the sidecar on an internal network; use TLS
  or mTLS in front of it if traffic can cross an untrusted network.
- The `all` token is privileged. Store it in the client's server-side configuration.
- The sidecar reaches OpenDesign over loopback and therefore does not need
  OpenDesign's API token. It does not mount the OpenDesign data volume.
- Policy denials are enforced on `tools/call`, not just by filtering
  `tools/list`.
- Unreviewed upstream tools are hidden from `readonly` and `safewrite` until
  the policy is reviewed. `all` continues to expose everything upstream
  advertises.
