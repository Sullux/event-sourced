# @sullux/event-engine-schedules-plugin

Cron schedules, fixed-interval timers, delayed event triggers, and SQLite-projected scheduler runtime for `@sullux/event-engine` and `@sullux/event-engine-daemon`.

## Documentation

Full documentation, guides, and schema references are available at:
[https://sullux.com/projects/event-sourced/event-engine-schedules-plugin/](https://sullux.com/projects/event-sourced/event-engine-schedules-plugin/)

## Installation

```bash
npm install @sullux/event-engine @sullux/event-engine-schedules-plugin
# or
yarn add @sullux/event-engine @sullux/event-engine-schedules-plugin
```

## Quick Start

### With `@sullux/event-engine-daemon` (`daemon.yaml`)

```yaml
nodeId: local-bus
storage:
  db: ./var/events.db

plugins:
  - name: "@sullux/event-engine-schedules-plugin"
    config:
      pollIntervalMs: 1000
      utc: false
```

### Programmatic Usage

```javascript
const { EventsEngine } = require('@sullux/event-engine')
const { SqliteDb } = require('@sullux/event-engine/db/sqlite')
const { schedulesPluginFactory } = require('@sullux/event-engine-schedules-plugin')

const main = async () => {
  const db = SqliteDb({ dbPath: './events.db' })
  const plugin = schedulesPluginFactory({ pollIntervalMs: 1000, utc: false })
  await plugin.applySchema(db)

  const engine = EventsEngine({ db, plugins: [plugin] })

  // Register a recurring daily cron schedule
  const schedule = await engine.ingress({
    type: 'schedule.registered',
    version: '1.0.0',
    payload: {
      scheduleId: 'sched_daily_backup',
      cron: '0 0 * * *',
      missedPolicy: 'fire',
      targetEvent: {
        type: 'system.backup.requested',
        version: '1.0.0',
        payload: { full: true },
      },
      status: 'active',
    },
  })

  console.log('Schedule registered:', schedule.id)
}

main()
```

## Contributing

Contributions are welcome! Please ensure all code adheres to project guidelines (Vanilla JS, functional factories, minimal dependencies, thorough test coverage).

```bash
yarn test
```

## License

[MIT](https://sullux.com/projects/event-sourced/event-engine-schedules-plugin/LICENSE) © 2026 Charles Sullivan
