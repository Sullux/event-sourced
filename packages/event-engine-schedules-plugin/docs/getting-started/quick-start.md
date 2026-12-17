# Quick Start

Get started scheduling events with `@sullux/event-engine-schedules-plugin`.

---

## 1. Installation

```bash
npm install @sullux/event-engine @sullux/event-engine-schedules-plugin
# or
yarn add @sullux/event-engine @sullux/event-engine-schedules-plugin
```

---

## 2. Hosting in `@sullux/event-engine-daemon`

Configure the plugin in `daemon.yaml`:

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

The daemon automatically runs `applySchema(db)`, registers `projections` onto the engine, and starts/stops the scheduler loop on `daemon.plugin.start.requested` / `daemon.plugin.stop.requested`.

---

## 3. Registering Schedules

```javascript
const { EventsEngine } = require('@sullux/event-engine')
const { SqliteDb } = require('@sullux/event-engine/db/sqlite')
const { schedulesPluginFactory } = require('@sullux/event-engine-schedules-plugin')

const main = async () => {
  const db = SqliteDb({ dbPath: './events.db' })
  const plugin = schedulesPluginFactory({ pollIntervalMs: 1000 })
  await plugin.applySchema(db)

  const engine = EventsEngine({ db, plugins: [plugin] })

  // 1. One-time delayed trigger (fires in 1 hour)
  await engine.ingress({
    type: 'schedule.registered',
    version: '1.0.0',
    payload: {
      scheduleId: 'sched_trial_reminder_user_1',
      at: Date.now() + 60 * 60 * 1000,
      targetEvent: {
        type: 'notification.email.send',
        version: '1.0.0',
        payload: { userId: 'user_1', template: 'trial-ending' },
      },
      status: 'active',
    },
  })

  // 2. Recurring 5-field cron schedule (local time by default; pass utc: true for UTC)
  await engine.ingress({
    type: 'schedule.registered',
    version: '1.0.0',
    payload: {
      scheduleId: 'sched_weekly_summary',
      cron: '0 9 * * 1', // Mondays at 9:00 AM
      missedPolicy: 'skip',
      targetEvent: {
        type: 'report.summary.generated',
        version: '1.0.0',
        payload: { type: 'weekly' },
      },
      status: 'active',
    },
  })

  // 3. Fixed interval schedule (every 45 seconds)
  await engine.ingress({
    type: 'schedule.registered',
    version: '1.0.0',
    payload: {
      scheduleId: 'sched_heartbeat',
      intervalMs: 45000,
      missedPolicy: 'fire',
      targetEvent: {
        type: 'agent.heartbeat',
        version: '1.0.0',
        payload: { source: 'scheduler' },
      },
    },
  })
}

main()
```
