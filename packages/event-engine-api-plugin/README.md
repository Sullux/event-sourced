# @sullux/event-engine-api-plugin

Zero-dependency HTTP + Server-Sent Events (SSE) API plugin over Unix Domain Sockets (UDS) and TCP for `@sullux/event-engine` and `@sullux/event-engine-daemon`.

Built entirely on Node.js built-ins (`node:http`, `node:fs`, `node:path`, `node:crypto`), it turns an event-engine daemon into a local (and optionally remote) event bus for persistent AI agents, integrations, and webhooks.

## Installation

```bash
yarn add @sullux/event-engine-api-plugin
# or
npm install @sullux/event-engine-api-plugin
```

## Daemon Configuration (`daemon.yaml`)

Configure `@sullux/event-engine-api-plugin` in `daemon.yaml`:

```yaml
nodeId: local-bus
storage:
  db: ./var/events.db

plugins:
  - name: "@sullux/event-engine-api-plugin"
    config:
      # Local Unix Domain Socket (trusted by default, chmod 0600)
      socketPath: /tmp/event-bus.sock
      socketMode: 0o600
      requireAuthOnSocket: false

      # Optional TCP listener (Bearer token enforced when authToken/authTokens configured)
      host: 127.0.0.1
      port: 4100
      authToken: replace-with-strong-secret
      # authTokens:
      #   - token-a
      #   - token-b

      # Optional SSE & payload settings
      heartbeatMs: 15000
      maxBodyBytes: 10485760
```

Start the daemon:

```bash
npx event-engine-daemon -c daemon.yaml
```

## Programmatic Usage

### With `@sullux/event-engine-daemon`

```javascript
const { createDaemon } = require('@sullux/event-engine-daemon')
const apiPlugin = require('@sullux/event-engine-api-plugin')

const daemon = createDaemon({
  storage: { db: './var/events.db' },
  plugins: [
    {
      name: '@sullux/event-engine-api-plugin',
      module: apiPlugin,
      config: {
        socketPath: '/tmp/event-bus.sock',
        host: '127.0.0.1',
        port: 4100,
        authToken: 'my-secret',
      },
    },
  ],
})

await daemon.start()
```

### Standalone `ApiServer`

```javascript
const { EventsEngine } = require('@sullux/event-engine')
const { SqliteDb } = require('@sullux/event-engine/db/sqlite')
const { ApiServer } = require('@sullux/event-engine-api-plugin')

const db = SqliteDb({ dbPath: './events.db' })
const engine = EventsEngine({ db })
const server = ApiServer({
  engine,
  db,
  rawDb: db._getDb(),
  socketPath: '/tmp/event-bus.sock',
})

await server.start()
```

## Configuration Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `socketPath` | `string` | `undefined` | Path to Unix Domain Socket. Stale socket files are unlinked on start and removed on stop. |
| `socketMode` | `number` | `0o600` | File permissions applied to the Unix Domain Socket. |
| `host` | `string` | `'127.0.0.1'` | Host interface for optional TCP HTTP listener. |
| `port` | `number` | `undefined` | TCP port (`0` for ephemeral port). TCP listener is enabled whenever `port` is set. |
| `authToken` | `string` | `undefined` | Bearer token required on TCP requests (`Authorization: Bearer <token>`). |
| `authTokens` | `string[]` | `undefined` | Array of accepted Bearer tokens (supports rotation). |
| `requireAuthOnSocket` | `boolean` | `false` | When `true`, also enforces Bearer auth on Unix Domain Socket requests. |
| `heartbeatMs` | `number` | `15000` | Interval in milliseconds for `: keepalive\n\n` SSE comments (`0` disables). |
| `maxBodyBytes` | `number` | `10485760` | Maximum JSON body size for `POST /events` (10 MiB default). |

## HTTP & SSE Endpoints

### `GET /health`

Returns `200 OK`:

```json
{ "ok": true, "pid": 12345, "uptimeMs": 4200, "startedAt": 1700000000000 }
```

### `POST /events`

Ingresses a single event object `{ type, version?, payload?, id?, partitionKey?, deduplicationId?, timestamp? }` or an array batch of event objects.

- Single event returns `201 Created` (or `200 OK` if `status === 'duplicate'`) with the ingress receipt:
  `{ id, partitionKey, deduplicationId, timestamp, status }`
- Array batch returns `201 Created` (or `200 OK` if empty or all items are duplicates) with `{ receipts: [...] }`.
- Missing `type`, invalid JSON, or schema/validation failure returns `400 Bad Request`.

### `GET /events`

Queries stored events via `engine.query({ predicate, cursor, limit })`.

- Query params:
  - `cursor` (optional event ULID)
  - `limit` (default `100`)
  - `type` (exact type filter)
  - `predicate` (optional JSON-encoded `@sullux/event-engine` Predicate object)
- Returns `200 OK`: `{ events, nextCursor }`.

### `GET /events/subscribe`

Streams events as `Content-Type: text/event-stream` Server-Sent Events:

- Query params / headers:
  - `cursor` or `Last-Event-ID` header: replay missed events strictly after that ULID, then stream live events.
  - `from=now` (default when neither `cursor`, `Last-Event-ID`, `from=0`, nor an existing durable `id` state is present): attach strictly to new real-time events without flooding from historical backlogs.
  - `from=0`: replay from the beginning of the ledger, then stream live events.
  - `id`: optional durable subscription ID persisted in `replay_states` (if omitted, temporary `replay_states` entries are deleted on disconnect).
  - `type` and/or JSON-encoded `predicate` (e.g. `{"%2Etype":"message.sent",".payload.to":"Alpha"}`).
- Each event is formatted as:
  ```
  id: <event.id>
  event: <event.type>
  data: <JSON.stringify(event)>

  ```
- Sends `: keepalive\n\n` every `heartbeatMs` and unsubscribes immediately on client disconnect.

## Documentation

- [Documentation Overview](docs/README.md)
- [Quick Start](docs/getting-started/quick-start.md)
- [Listeners & Authentication](docs/guide/listeners-and-auth.md)
- [Endpoints & SSE Streaming](docs/guide/endpoints-and-sse.md)

## License

[MIT](LICENSE) © 2026 Charles Sullivan
