const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const schedulesPlugin = require('../index')
const { schedulesPluginFactory, nextCronOccurrence, parseCronExpression, applySchema } = schedulesPlugin
const { EventsEngine } = require('@sullux/event-engine')
const { MemoryDb } = require('@sullux/event-engine/db/memory')
const { SqliteDb } = require('@sullux/event-engine/db/sqlite')
const { MemoryFs } = require('@sullux/event-engine/fs/memory')
const { createDaemon } = require('@sullux/event-engine-daemon')

describe('Schedules Plugin', () => {
  it('registers schedule definitions and ingresses schedule events', async () => {
    const db = MemoryDb()
    const fs = MemoryFs()

    const engine = EventsEngine({
      db,
      fs,
      plugins: [schedulesPlugin],
    })

    const regRes = await engine.ingress({
      type: 'schedule.registered',
      version: '1.0.0',
      payload: {
        scheduleId: 'sched-123',
        name: 'Daily Backup Clean',
        cron: '0 2 * * *',
        targetEvent: {
          type: 'coms.backup.clean',
          version: '1.0.0',
          payload: { daysToKeep: 30 },
        },
      },
    })

    assert.equal(regRes.status, 'processed')
    assert.equal(regRes.partitionKey, 'schedule#sched-123')

    const triggerRes = await engine.ingress({
      type: 'schedule.triggered',
      version: '1.0.0',
      payload: {
        scheduleId: 'sched-123',
        occurrenceTimestamp: 1720000000000,
        targetEvent: {
          type: 'coms.backup.clean',
          version: '1.0.0',
          payload: { daysToKeep: 30 },
        },
      },
    })

    assert.equal(triggerRes.status, 'processed')
    assert.equal(triggerRes.deduplicationId, 'sched-123#1720000000000')
  })

  it('parses 5-field cron expressions in local time by default and supports utc: true', () => {
    const baseUtc = Date.UTC(2026, 2, 10, 8, 58, 15) // 2026-03-10 08:58:15 UTC
    const nextUtc = nextCronOccurrence('*/5 9 * * tue', baseUtc, { utc: true })
    assert.equal(nextUtc, Date.UTC(2026, 2, 10, 9, 0, 0))

    const nextUtc2 = nextCronOccurrence('0,30 9-10 * * *', nextUtc, { utc: true })
    assert.equal(nextUtc2, Date.UTC(2026, 2, 10, 9, 30, 0))

    const localRef = new Date(2026, 2, 10, 8, 55, 0).getTime()
    const nextLocal = nextCronOccurrence('0 9 * * *', localRef)
    const nextLocalDate = new Date(nextLocal)
    assert.equal(nextLocalDate.getHours(), 9)
    assert.equal(nextLocalDate.getMinutes(), 0)

    assert.throws(() => parseCronExpression('invalid cron'), /5 fields/)
    assert.throws(() => parseCronExpression('99 * * * *'), /out of range/)
  })

  it('allows pause -> resume -> pause -> resume -> update -> cancel without deduplication drops', async () => {
    let now = 1_700_000_000_000
    const db = SqliteDb({ dbPath: ':memory:' })
    const plugin = schedulesPluginFactory({ nowFn: () => now, pollIntervalMs: 0 })
    await plugin.applySchema(db)

    const engine = EventsEngine({ db, plugins: [plugin], nowFn: () => now })

    await engine.ingress({
      type: 'schedule.registered',
      version: '1.0.0',
      payload: {
        scheduleId: 'sched-toggle',
        intervalMs: 5000,
        targetEvent: { type: 'ping.sent', payload: { n: 1 } },
      },
    })

    const p1 = await engine.ingress({
      type: 'schedule.paused',
      version: '1.0.0',
      payload: { scheduleId: 'sched-toggle', reason: 'maintenance' },
    })
    assert.equal(p1.status, 'processed')

    now += 1000
    const r1 = await engine.ingress({
      type: 'schedule.resumed',
      version: '1.0.0',
      payload: { scheduleId: 'sched-toggle' },
    })
    assert.equal(r1.status, 'processed')

    now += 1000
    const p2 = await engine.ingress({
      type: 'schedule.paused',
      version: '1.0.0',
      payload: { scheduleId: 'sched-toggle', reason: 'second pause' },
    })
    assert.equal(p2.status, 'processed', 'Second pause must not be deduplicated')

    let row = db._getDb().prepare('SELECT status FROM engine_schedules WHERE schedule_id = ?').get('sched-toggle')
    assert.equal(row.status, 'paused')

    now += 1000
    const r2 = await engine.ingress({
      type: 'schedule.resumed',
      version: '1.0.0',
      payload: { scheduleId: 'sched-toggle' },
    })
    assert.equal(r2.status, 'processed')

    const u1 = await engine.ingress({
      type: 'schedule.updated',
      version: '1.0.0',
      payload: { scheduleId: 'sched-toggle', intervalMs: 10000, missedPolicy: 'skip' },
    })
    assert.equal(u1.status, 'processed')

    row = db._getDb().prepare('SELECT * FROM engine_schedules WHERE schedule_id = ?').get('sched-toggle')
    assert.equal(row.status, 'active')
    assert.equal(row.interval_ms, 10000)
    assert.equal(row.missed_policy, 'skip')

    const c1 = await engine.ingress({
      type: 'schedule.cancelled',
      version: '1.0.0',
      payload: { scheduleId: 'sched-toggle', reason: 'done' },
    })
    assert.equal(c1.status, 'processed')

    row = db._getDb().prepare('SELECT status, next_due_at FROM engine_schedules WHERE schedule_id = ?').get('sched-toggle')
    assert.equal(row.status, 'cancelled')
    assert.equal(row.next_due_at, null)

    await engine.close()
  })

  it('daemon integration - executes one-shot at, intervalMs, cron, missedPolicy skip/fire, failure handling, and stop cleanup', async () => {
    let now = Date.now()
    const firedTargets = []

    const plugin = schedulesPluginFactory({
      pollIntervalMs: 25,
      nowFn: () => now,
      utc: true,
    })

    const consumerPlugin = {
      name: 'consumer-plugin',
      definitions: [
        {
          type: 'job.run',
          version: '1.0.0',
          validate: (p) => {
            if (p.fail) throw new Error('boom')
          },
        },
      ],
      sideEffects: [
        {
          predicate: { '.type': 'job.run' },
          handler: (evt) => {
            firedTargets.push(evt.payload.tag)
          },
        },
      ],
    }

    const daemon = createDaemon({
      storage: { db: ':memory:' },
      plugins: [
        { name: '@sullux/event-engine-schedules-plugin', module: plugin },
        { name: 'consumer-plugin', module: consumerPlugin },
      ],
    })

    await daemon.start()
    const rawDb = daemon.db._getDb()

    // 1. One-shot `at` schedule due in 50ms of simulated time
    await daemon.engine.ingress({
      type: 'schedule.registered',
      version: '1.0.0',
      payload: {
        scheduleId: 'oneshot-1',
        at: now + 50,
        targetEvent: { type: 'job.run', payload: { tag: 'oneshot' } },
      },
    })

    // 2. Recurring `intervalMs` schedule (every 2000ms)
    await daemon.engine.ingress({
      type: 'schedule.registered',
      version: '1.0.0',
      payload: {
        scheduleId: 'interval-1',
        intervalMs: 2000,
        targetEvent: { type: 'job.run', payload: { tag: 'interval' } },
      },
    })

    // 3. Recurring `cron` schedule (every minute)
    await daemon.engine.ingress({
      type: 'schedule.registered',
      version: '1.0.0',
      payload: {
        scheduleId: 'cron-1',
        cron: '* * * * *',
        targetEvent: { type: 'job.run', payload: { tag: 'cron' } },
      },
    })

    // Advance clock past oneshot (50ms) and poll
    now += 100
    await new Promise((r) => setTimeout(r, 70))

    assert.ok(firedTargets.includes('oneshot'))
    const oneshotRow = rawDb.prepare('SELECT * FROM engine_schedules WHERE schedule_id = ?').get('oneshot-1')
    assert.equal(oneshotRow.status, 'completed')
    assert.equal(oneshotRow.fire_count, 1)
    assert.equal(oneshotRow.next_due_at, null)

    const completedEvts = await daemon.engine.query({ predicate: { '.type': 'schedule.completed' } })
    assert.equal(completedEvts.length, 1)

    // Advance clock by 2000ms -> interval-1 fires
    now += 2000
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(firedTargets.filter((t) => t === 'interval').length, 1)

    // Advance clock to next minute boundary + 5s -> interval-1 and cron-1 both fire
    now = Math.floor(now / 60_000) * 60_000 + 65_000
    await new Promise((r) => setTimeout(r, 70))
    assert.equal(firedTargets.filter((t) => t === 'cron').length, 1)

    // 4. Overdue recurring schedule with missedPolicy: 'skip'
    await daemon.engine.ingress({
      type: 'schedule.registered',
      version: '1.0.0',
      payload: {
        scheduleId: 'overdue-skip',
        at: now - 10_000, // already 10s overdue vs 2000ms interval
        intervalMs: 2000,
        missedPolicy: 'skip',
        targetEvent: { type: 'job.run', payload: { tag: 'should-not-fire' } },
      },
    })

    // 5. Overdue recurring schedule with missedPolicy: 'fire'
    await daemon.engine.ingress({
      type: 'schedule.registered',
      version: '1.0.0',
      payload: {
        scheduleId: 'overdue-fire',
        at: now - 10_000,
        intervalMs: 2000,
        missedPolicy: 'fire',
        targetEvent: { type: 'job.run', payload: { tag: 'overdue-fired' } },
      },
    })

    // 6. Failing targetEvent -> emits schedule.failed
    await daemon.engine.ingress({
      type: 'schedule.registered',
      version: '1.0.0',
      payload: {
        scheduleId: 'failing-1',
        at: now - 10,
        targetEvent: { type: 'job.run', payload: { tag: 'fail', fail: true } },
      },
    })

    await new Promise((r) => setTimeout(r, 70))

    assert.equal(firedTargets.includes('should-not-fire'), false)
    assert.equal(firedTargets.includes('overdue-fired'), true)

    const missedEvts = await daemon.engine.query({ predicate: { '.type': 'schedule.missed' } })
    assert.equal(missedEvts.some((e) => e.payload.scheduleId === 'overdue-skip'), true)

    const skipRow = rawDb.prepare('SELECT next_due_at, fire_count FROM engine_schedules WHERE schedule_id = ?').get('overdue-skip')
    assert.ok(skipRow.next_due_at > now)
    assert.equal(skipRow.fire_count, 0)

    const failedEvts = await daemon.engine.query({ predicate: { '.type': 'schedule.failed' } })
    assert.equal(failedEvts.length, 1)
    assert.match(failedEvts[0].payload.error, /boom/)

    const stoppedPlugins = []
    daemon.engine.subscribe({
      predicate: { '.type': 'daemon.plugin.stopped' },
      handler: (evt) => stoppedPlugins.push(evt.payload?.plugin),
      immediate: true,
    })

    await daemon.stop()
    assert.ok(stoppedPlugins.includes('@sullux/event-engine-schedules-plugin'))
  })

  it('daemon integration - loads @sullux/event-engine-schedules-plugin by package name and catches up pre-existing due schedules', async () => {
    const tmpDir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'sched-restart-'))
    const dbPath = require('node:path').join(tmpDir, 'events.db')

    try {
      const daemon1 = createDaemon({
        storage: { db: dbPath },
        plugins: [{ name: '@sullux/event-engine-schedules-plugin', config: { pollIntervalMs: 500 } }],
      })
      await daemon1.start()
      await daemon1.engine.ingress({
        type: 'schedule.registered',
        version: '1.0.0',
        payload: {
          scheduleId: 'due-on-restart',
          at: Date.now() - 1000, // immediately due
          targetEvent: { type: 'reminder.due', payload: { msg: 'wake up' } },
        },
      })
      await new Promise((r) => setTimeout(r, 50))
      await daemon1.stop()

      const daemon2 = createDaemon({
        storage: { db: dbPath },
        plugins: [{ name: '@sullux/event-engine-schedules-plugin', config: { pollIntervalMs: 500 } }],
      })
      await daemon2.start()
      const reminders = await daemon2.engine.query({ predicate: { '.type': 'reminder.due' } })
      assert.equal(reminders.length, 1)
      assert.equal(reminders[0].payload.msg, 'wake up')
      await daemon2.stop()
    } finally {
      require('node:fs').rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('applySchema migrates legacy 6-column engine_schedules tables', async () => {
    const db = SqliteDb({ dbPath: ':memory:' })
    const raw = db._getDb()
    raw.exec(`
      CREATE TABLE engine_schedules (
        schedule_id varchar(32) PRIMARY KEY,
        name varchar(128),
        cron varchar(64),
        at bigint,
        target_event TEXT NOT NULL,
        status varchar(16) NOT NULL DEFAULT 'active'
      );
    `)

    await applySchema(db)

    const cols = raw.prepare('PRAGMA table_info(engine_schedules)').all().map((c) => c.name)
    for (const expected of ['interval_ms', 'missed_policy', 'next_due_at', 'last_fired_at', 'fire_count', 'updated_at']) {
      assert.ok(cols.includes(expected), `Missing migrated column ${expected}`)
    }

    db.close()
  })
})
