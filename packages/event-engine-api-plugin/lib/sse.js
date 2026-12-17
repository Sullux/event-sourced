const { combinedPredicate, parsedPredicateParam, sendJson } = require('./http-utils')

const latestCursor = async ({ engine, db, rawDb }) => {
  if (rawDb && typeof rawDb.prepare === 'function') {
    const row = rawDb.prepare("SELECT id FROM events WHERE status != 'draft' ORDER BY id DESC LIMIT 1").get()
    return row ? row.id : ''
  }
  if (db && typeof db._getRawEvents === 'function') {
    const events = db._getRawEvents()
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].status !== 'draft') return events[i].id
    }
    return ''
  }
  const all = await engine.query({ predicate: {} })
  return all.length > 0 ? all[all.length - 1].id : ''
}

const formatSseEvent = (event) =>
  `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`

const resolvedInitialCursor = async ({ url, req, engine, db, rawDb, durableId }) => {
  const cursorParam = url.searchParams.get('cursor')
  const lastEventId = req.headers['last-event-id']
  const explicitCursor = cursorParam || (typeof lastEventId === 'string' ? lastEventId.trim() : '')
  if (explicitCursor) return explicitCursor

  const fromParam = url.searchParams.get('from')
  if (fromParam === '0') return durableId ? '0' : ''
  if (fromParam === 'now') return (await latestCursor({ engine, db, rawDb })) || '0'

  if (durableId && db && typeof db.getReplayState === 'function') {
    const saved = await db.getReplayState(`sub_${durableId}`)
    if (saved && saved.lastProcessedId) return ''
  }

  return (await latestCursor({ engine, db, rawDb })) || '0'
}

const handleSseSubscribe = async ({
  req,
  res,
  url,
  engine,
  db,
  rawDb,
  activeClients,
  heartbeatMs = 15000,
}) => {
  let predicateObj = null
  try {
    predicateObj = parsedPredicateParam(url.searchParams.get('predicate'))
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { error: err.message })
  }

  const type = url.searchParams.get('type')
  const effectivePredicate = combinedPredicate({ type, predicate: predicateObj })
  const durableId = url.searchParams.get('id') || null
  const cursor = await resolvedInitialCursor({ url, req, engine, db, rawDb, durableId })

  if (req.destroyed || res.destroyed) return

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  let closed = false
  let subHandle = null
  let heartbeatTimer = null

  const cleanup = () => {
    if (closed) return
    closed = true
    activeClients.delete(cleanup)
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    if (subHandle && typeof subHandle.unsubscribe === 'function') {
      subHandle.unsubscribe()
    }
    if (!durableId && subHandle?.subId && db && typeof db.deleteReplayState === 'function') {
      Promise.resolve(db.deleteReplayState(`sub_${subHandle.subId}`)).catch(() => {})
    }
    if (!res.writableEnded && !res.destroyed) {
      try { res.end() } catch (_) {}
    }
  }

  activeClients.add(cleanup)
  req.on('close', cleanup)
  res.on('close', cleanup)

  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) return cleanup()
      try {
        res.write(': keepalive\n\n')
      } catch (_) {
        cleanup()
      }
    }, heartbeatMs)
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
  }

  try {
    subHandle = await engine.subscribeActive({
      ...(durableId ? { id: durableId } : {}),
      predicate: effectivePredicate,
      cursor,
      onEvent: async (evt) => {
        if (closed || res.writableEnded || res.destroyed) return
        try {
          res.write(formatSseEvent(evt))
        } catch (_) {
          cleanup()
        }
      },
    })
    if (closed) {
      if (subHandle && typeof subHandle.unsubscribe === 'function') subHandle.unsubscribe()
      if (!durableId && subHandle?.subId && db && typeof db.deleteReplayState === 'function') {
        await db.deleteReplayState(`sub_${subHandle.subId}`).catch(() => {})
      }
    }
  } catch (_) {
    cleanup()
  }
}

module.exports = {
  handleSseSubscribe,
  formatSseEvent,
  latestCursor,
}
