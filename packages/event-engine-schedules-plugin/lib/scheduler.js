const { nextCronOccurrence } = require('./cron')
const { getRawDb } = require('./projections')

const createScheduler = ({
  pluginName = '@sullux/event-engine-schedules-plugin',
  pollIntervalMs = 1000,
  nowFn = Date.now,
  utc = false,
  cronParser,
} = {}) => {
  let timer = null
  let stopped = true
  let inFlightTick = null

  const resolveNextCron = (expr, afterMs) =>
    typeof cronParser === 'function'
      ? cronParser(expr, afterMs)
      : nextCronOccurrence(expr, afterMs, { utc })

  const stepMsForSchedule = (row) => {
    if (row.interval_ms) return row.interval_ms
    if (row.cron && row.next_due_at !== null && row.next_due_at !== undefined) {
      const next = resolveNextCron(row.cron, row.next_due_at)
      if (next !== null && next > row.next_due_at) {
        return next - row.next_due_at
      }
    }
    return null
  }

  const runTick = async ({ engine, db, rawDb }) => {
    if (stopped) return
    const sqliteDb = rawDb || getRawDb(db)
    if (!sqliteDb) return

    const now = nowFn()
    const dueRows = sqliteDb
      .prepare(`
        SELECT * FROM engine_schedules
        WHERE status = 'active' AND next_due_at IS NOT NULL AND next_due_at <= ?
        ORDER BY next_due_at ASC
      `)
      .all(now)

    for (const row of dueRows) {
      if (stopped) break

      const occurrenceTimestamp = Number(row.next_due_at)
      const isRecurring = Boolean(row.cron || row.interval_ms)
      const stepMs = isRecurring ? stepMsForSchedule(row) : null
      const isOverdue = isRecurring && stepMs !== null && now - occurrenceTimestamp > stepMs

      if (isOverdue && row.missed_policy === 'skip') {
        await engine.ingress({
          type: 'schedule.missed',
          version: '1.0.0',
          timestamp: now,
          payload: {
            scheduleId: row.schedule_id,
            occurrenceTimestamp,
          },
        })
        continue
      }

      const targetEvent = JSON.parse(row.target_event)

      const triggerReceipt = await engine.ingress({
        type: 'schedule.triggered',
        version: '1.0.0',
        timestamp: now,
        payload: {
          scheduleId: row.schedule_id,
          occurrenceTimestamp,
          targetEvent,
        },
      })

      if (triggerReceipt.status === 'duplicate') continue

      try {
        await engine.ingress({
          type: targetEvent.type,
          version: targetEvent.version || '1.0.0',
          payload: targetEvent.payload || {},
        })

        if (!isRecurring) {
          await engine.ingress({
            type: 'schedule.completed',
            version: '1.0.0',
            timestamp: now,
            payload: {
              scheduleId: row.schedule_id,
              occurrenceTimestamp,
            },
          })
        }
      } catch (err) {
        await engine.ingress({
          type: 'schedule.failed',
          version: '1.0.0',
          timestamp: now,
          payload: {
            scheduleId: row.schedule_id,
            occurrenceTimestamp,
            error: err.message || String(err),
          },
        })
      }
    }
  }

  const executeTick = (ctx) => {
    if (inFlightTick) return inFlightTick
    inFlightTick = runTick(ctx).finally(() => {
      inFlightTick = null
    })
    return inFlightTick
  }

  const sideEffects = [
    {
      predicate: {
        '.type': 'daemon.plugin.start.requested',
        '.payload.plugin': pluginName,
      },
      handler: async (event, ctx) => {
        const { engine, db, rawDb, context } = ctx
        const effectivePollMs =
          event.payload?.config?.pollIntervalMs ??
          context?.config?.pollIntervalMs ??
          pollIntervalMs

        if (timer) {
          clearInterval(timer)
          timer = null
        }
        stopped = false

        try {
          await executeTick({ engine, db, rawDb })

          if (!stopped && effectivePollMs > 0) {
            timer = setInterval(() => {
              executeTick({ engine, db, rawDb }).catch(() => {})
            }, effectivePollMs)
            if (typeof timer.unref === 'function') timer.unref()
          }

          await engine.ingress({
            type: 'daemon.plugin.started',
            version: '1.0.0',
            payload: { plugin: pluginName, startedAt: nowFn() },
          })
        } catch (err) {
          await engine.ingress({
            type: 'daemon.plugin.failed',
            version: '1.0.0',
            payload: {
              plugin: pluginName,
              reason: err.message,
              failedAt: nowFn(),
            },
          })
          throw err
        }
      },
    },
    {
      predicate: {
        '.type': 'daemon.plugin.stop.requested',
        '.payload.plugin': pluginName,
      },
      handler: async (event, { engine }) => {
        stopped = true
        if (timer) {
          clearInterval(timer)
          timer = null
        }
        if (inFlightTick) {
          await inFlightTick.catch(() => {})
        }
        await engine.ingress({
          type: 'daemon.plugin.stopped',
          version: '1.0.0',
          payload: { plugin: pluginName, stoppedAt: nowFn() },
        })
      },
    },
  ]

  return {
    sideEffects,
    runTick: (ctx) => executeTick(ctx),
  }
}

module.exports = {
  createScheduler,
}
