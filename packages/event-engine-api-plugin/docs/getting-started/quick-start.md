# Quick Start

## Running with `@sullux/event-engine-daemon`

Create a `daemon.yaml`:

```yaml
nodeId: local-bus
storage:
  db: ./var/events.db
plugins:
  - name: "@sullux/event-engine-api-plugin"
    config:
      socketPath: /tmp/event-bus.sock
      host: 127.0.0.1
      port: 4100
      authToken: dev-secret
```

Launch the daemon:

```bash
npx event-engine-daemon -c daemon.yaml
```

Test over UDS with `curl`:

```bash
curl --unix-socket /tmp/event-bus.sock http://localhost/health
```
