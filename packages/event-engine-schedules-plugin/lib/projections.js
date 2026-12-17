const fs = require('node:fs')
const path = require('node:path')
const { nextCronOccurrence } = require('./cron')

const SCHEMA_SQL_PATH = path.join(__dirname, '../dist/schema.sql')
const schemaSql = fs.readFileSync(SCHEMA_SQL_PATH, 'utf8')

const REQUIRED_COLUMNS = [
  { name: 'interval_ms', ddl: 'INTEGER' },
  { name: 'missed_policy', ddl: "varchar(16) NOT NULL DEFAULT 'fire'" },
  { name: 'next_due_at', ddl: 'bigint' },
  { name: 'last_fired_at', ddl: 'bigint' },
  { name: 'fire_count', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { name: 'updated_at', ddl: 'bigint' },
]

const getRawDb = (db) => {
  if (!db) return null
  if (typeof db._getDb === 'function') return db._getDb()
  if (db._rawDb) return db._rawDb
  return null
}

const applySchema = async (db) => {
  const rawDb = getRawDb(db)
  if (rawDb && typeof rawDb.exec === 'function') {
    rawDb.exec(schemaSql)
    const existingCols = new Set(
      rawDb.prepare('PRAGMA table_info(engine_schedules)').all().map((c) => c.name)
    )
    for (const col of REQUIRED_COLUMNS) {
      if (!existingCols.has(col.name)) {
        rawDb.exec(`ALTER TABLE engine_schedules ADD COLUMN ${col.name} ${col.ddl};`)
      }
    }
    return
  }

  if (db && typeof db.query === 'function') {
    const statements = schemaSql
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    for (const stmt of statements) {
      await db.query(stmt)
    }
  }
}

const computeInitialNextDueAt = ({ status, at, cron, intervalMs, refTime, resolveNextCron }) => {
  if (status === 'cancelled' || status === 'completed' || status === 'missed') {
    return null
  }
  if (at !== undefined && at !== null) return at
  if (cron) return resolveNextCron(cron, refTime)
  if (intervalMs) return refTime + intervalMs
  return null
}

const computeFollowingDueAt = ({ cron, intervalMs, occurrenceTimestamp, eventTimestamp, resolveNextCron }) => {
  const refTime = Math.max(occurrenceTimestamp, eventTimestamp)
  if (cron) {
    return resolveNextCron(cron, refTime)
  }
  if (intervalMs) {
    const steps = Math.floor(Math.max(0, refTime - occurrenceTimestamp) / intervalMs) + 1
    return occurrenceTimestamp + steps * intervalMs
  }
  return null
}

const createScheduleProjections = ({ utc = false, cronParser } = {}) => {
  const resolveNextCron = (expr, afterMs) =>
    typeof cronParser === 'function'
      ? cronParser(expr, afterMs)
      : nextCronOccurrence(expr, afterMs, { utc })

  return [
    {
      predicate: { '.type': 'schedule.registered' },
      run: (event, { db }) => {
        const rawDb = getRawDb(db)
        if (!rawDb) return

        const p = event.payload
        const status = p.status || 'active'
        const missedPolicy = p.missedPolicy || 'fire'
        const nextDueAt = computeInitialNextDueAt({
          status,
          at: p.at,
          cron: p.cron,
          intervalMs: p.intervalMs,
          refTime: event.timestamp,
          resolveNextCron,
        })

        rawDb.prepare(`
          INSERT INTO engine_schedules (
            schedule_id, name, cron, at, interval_ms, missed_policy,
            target_event, status, next_due_at, last_fired_at, fire_count, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)
          ON CONFLICT(schedule_id) DO UPDATE SET
            name = excluded.name,
            cron = excluded.cron,
            at = excluded.at,
            interval_ms = excluded.interval_ms,
            missed_policy = excluded.missed_policy,
            target_event = excluded.target_event,
            status = excluded.status,
            next_due_at = excluded.next_due_at,
            updated_at = excluded.updated_at
        `).run(
          p.scheduleId,
          p.name ?? null,
          p.cron ?? null,
          p.at ?? null,
          p.intervalMs ?? null,
          missedPolicy,
          JSON.stringify(p.targetEvent),
          status,
          nextDueAt,
          event.timestamp
        )
      },
    },
    {
      predicate: { '.type': 'schedule.updated' },
      run: (event, { db }) => {
        const rawDb = getRawDb(db)
        if (!rawDb) return

        const p = event.payload
        const existing = rawDb.prepare('SELECT * FROM engine_schedules WHERE schedule_id = ?').get(p.scheduleId)
        if (!existing) return

        const name = p.name !== undefined ? p.name : existing.name
        const cron = p.cron !== undefined ? p.cron : existing.cron
        const at = p.at !== undefined ? p.at : existing.at
        const intervalMs = p.intervalMs !== undefined ? p.intervalMs : existing.interval_ms
        const missedPolicy = p.missedPolicy !== undefined ? p.missedPolicy : existing.missed_policy
        const targetEvent = p.targetEvent !== undefined ? JSON.stringify(p.targetEvent) : existing.target_event
        const status = p.status !== undefined ? p.status : existing.status

        const timingChanged =
          p.at !== undefined || p.cron !== undefined || p.intervalMs !== undefined || p.status !== undefined
        const nextDueAt = timingChanged
          ? computeInitialNextDueAt({
              status,
              at,
              cron,
              intervalMs,
              refTime: event.timestamp,
              resolveNextCron,
            })
          : existing.next_due_at

        rawDb.prepare(`
          UPDATE engine_schedules
          SET name = ?, cron = ?, at = ?, interval_ms = ?, missed_policy = ?,
              target_event = ?, status = ?, next_due_at = ?, updated_at = ?
          WHERE schedule_id = ?
        `).run(
          name,
          cron,
          at,
          intervalMs,
          missedPolicy,
          targetEvent,
          status,
          nextDueAt,
          event.timestamp,
          p.scheduleId
        )
      },
    },
    {
      predicate: { '.type': 'schedule.paused' },
      run: (event, { db }) => {
        const rawDb = getRawDb(db)
        if (!rawDb) return
        rawDb.prepare(`
          UPDATE engine_schedules SET status = 'paused', updated_at = ? WHERE schedule_id = ?
        `).run(event.timestamp, event.payload.scheduleId)
      },
    },
    {
      predicate: { '.type': 'schedule.resumed' },
      run: (event, { db }) => {
        const rawDb = getRawDb(db)
        if (!rawDb) return

        const existing = rawDb
          .prepare('SELECT * FROM engine_schedules WHERE schedule_id = ?')
          .get(event.payload.scheduleId)
        if (!existing) return

        let nextDueAt = existing.next_due_at
        if (nextDueAt === null || nextDueAt === undefined || nextDueAt < event.timestamp) {
          if (existing.cron) {
            nextDueAt = resolveNextCron(existing.cron, event.timestamp)
          } else if (existing.interval_ms) {
            nextDueAt = event.timestamp + existing.interval_ms
          } else if (existing.at !== null && existing.at !== undefined) {
            nextDueAt = existing.at
          }
        }

        rawDb.prepare(`
          UPDATE engine_schedules SET status = 'active', next_due_at = ?, updated_at = ? WHERE schedule_id = ?
        `).run(nextDueAt, event.timestamp, event.payload.scheduleId)
      },
    },
    {
      predicate: { '.type': 'schedule.cancelled' },
      run: (event, { db }) => {
        const rawDb = getRawDb(db)
        if (!rawDb) return
        rawDb.prepare(`
          UPDATE engine_schedules SET status = 'cancelled', next_due_at = NULL, updated_at = ? WHERE schedule_id = ?
        `).run(event.timestamp, event.payload.scheduleId)
      },
    },
    {
      predicate: { '.type': 'schedule.triggered' },
      run: (event, { db }) => {
        const rawDb = getRawDb(db)
        if (!rawDb) return

        const p = event.payload
        const existing = rawDb
          .prepare('SELECT * FROM engine_schedules WHERE schedule_id = ?')
          .get(p.scheduleId)
        if (!existing) return

        const isRecurring = Boolean(existing.cron || existing.interval_ms)
        const nextDueAt = isRecurring
          ? computeFollowingDueAt({
              cron: existing.cron,
              intervalMs: existing.interval_ms,
              occurrenceTimestamp: p.occurrenceTimestamp,
              eventTimestamp: event.timestamp,
              resolveNextCron,
            })
          : null
        const nextStatus = isRecurring ? existing.status : 'completed'

        rawDb.prepare(`
          UPDATE engine_schedules
          SET fire_count = fire_count + 1,
              last_fired_at = ?,
              next_due_at = ?,
              status = ?,
              updated_at = ?
          WHERE schedule_id = ?
        `).run(p.occurrenceTimestamp, nextDueAt, nextStatus, event.timestamp, p.scheduleId)
      },
    },
    {
      predicate: { '.type': 'schedule.completed' },
      run: (event, { db }) => {
        const rawDb = getRawDb(db)
        if (!rawDb) return
        rawDb.prepare(`
          UPDATE engine_schedules SET status = 'completed', next_due_at = NULL, updated_at = ? WHERE schedule_id = ?
        `).run(event.timestamp, event.payload.scheduleId)
      },
    },
    {
      predicate: { '.type': 'schedule.missed' },
      run: (event, { db }) => {
        const rawDb = getRawDb(db)
        if (!rawDb) return

        const p = event.payload
        const existing = rawDb
          .prepare('SELECT * FROM engine_schedules WHERE schedule_id = ?')
          .get(p.scheduleId)
        if (!existing) return

        const isRecurring = Boolean(existing.cron || existing.interval_ms)
        const nextDueAt = isRecurring
          ? computeFollowingDueAt({
              cron: existing.cron,
              intervalMs: existing.interval_ms,
              occurrenceTimestamp: p.occurrenceTimestamp,
              eventTimestamp: event.timestamp,
              resolveNextCron,
            })
          : null
        const nextStatus = isRecurring ? existing.status : 'missed'

        rawDb.prepare(`
          UPDATE engine_schedules
          SET next_due_at = ?, status = ?, updated_at = ?
          WHERE schedule_id = ?
        `).run(nextDueAt, nextStatus, event.timestamp, p.scheduleId)
      },
    },
  ]
}

module.exports = {
  schemaSql,
  applySchema,
  createScheduleProjections,
  getRawDb,
}
