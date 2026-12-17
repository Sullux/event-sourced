const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { EventsEngine } = require('@sullux/event-engine')
const { SqliteDb } = require('@sullux/event-engine/db/sqlite')
const { createDaemon } = require('@sullux/event-engine-daemon')
const apiPlugin = require('../index')

const requestHttp = (target, { method = 'GET', path: reqPath = '/', headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null
    const opts = {
      ...target,
      method,
      path: reqPath,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }
    const req = http.request(opts, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })

const openSse = (target, reqPath, headers = {}) =>
  new Promise((resolve, reject) => {
    const events = []
    const comments = []
    let buffer = ''

    const req = http.request({ ...target, method: 'GET', path: reqPath, headers }, (res) => {
      if (res.statusCode !== 200) {
        const errChunks = []
        res.on('data', (c) => errChunks.push(c))
        res.on('end', () => {
          reject(new Error(`SSE status ${res.statusCode}: ${Buffer.concat(errChunks).toString('utf8')}`))
        })
        return
      }

      res.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        const frames = buffer.split('\n\n')
        buffer = frames.pop()
        for (const frame of frames) {
          if (!frame.trim()) continue
          if (frame.startsWith(':')) {
            comments.push(frame)
            continue
          }
          const parsed = {}
          for (const line of frame.split('\n')) {
            if (line.startsWith('id: ')) parsed.id = line.slice(4)
            else if (line.startsWith('event: ')) parsed.event = line.slice(7)
            else if (line.startsWith('data: ')) parsed.data = JSON.parse(line.slice(6))
          }
          events.push(parsed)
        }
      })

      resolve({
        req,
        res,
        events,
        comments,
        close: () =>
          new Promise((done) => {
            if (res.destroyed && req.destroyed) return done()
            res.once('close', done)
            req.destroy()
          }),
      })
    })

    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err)
    })
    req.end()
  })

const waitFor = async (predicate, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('Timed out waiting for condition')
}

test('API Plugin - UDS & TCP listeners, bearer auth, permissions, and daemon lifecycle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-plugin-daemon-'))
  const dbPath = path.join(tmpDir, 'events.db')
  const socketPath = path.join(tmpDir, 'bus.sock')

  // Create stale socket file to verify cleanup on start
  fs.writeFileSync(socketPath, 'stale')

  const daemon = createDaemon({
    storage: { db: dbPath },
    plugins: [
      {
        name: '@sullux/event-engine-api-plugin',
        module: apiPlugin,
        config: {
          socketPath,
          host: '127.0.0.1',
          port: 0,
          authTokens: ['token-alpha', 'token-beta'],
        },
      },
    ],
  })

  try {
    const { plugins } = await daemon.start()
    const pluginEntry = plugins.get('@sullux/event-engine-api-plugin')
    const server = pluginEntry.plugin.getServer()
    const { tcp } = server.getAddresses()

    assert.equal(fs.existsSync(socketPath), true)
    const mode = fs.statSync(socketPath).mode & 0o777
    assert.equal(mode, 0o600)

    // UDS trusts local requests without auth by default
    const udsHealth = await requestHttp({ socketPath }, { path: '/health' })
    assert.equal(udsHealth.status, 200)
    assert.equal(udsHealth.json.ok, true)
    assert.equal(udsHealth.json.pid, process.pid)
    assert.equal(typeof udsHealth.json.uptimeMs, 'number')
    assert.equal(typeof udsHealth.json.startedAt, 'number')

    // TCP enforces Bearer auth
    const tcpUnauth = await requestHttp({ host: '127.0.0.1', port: tcp.port }, { path: '/health' })
    assert.equal(tcpUnauth.status, 401)

    const tcpBadAuth = await requestHttp(
      { host: '127.0.0.1', port: tcp.port },
      { path: '/health', headers: { Authorization: 'Bearer wrong-token' } }
    )
    assert.equal(tcpBadAuth.status, 401)

    const tcpGoodAuth = await requestHttp(
      { host: '127.0.0.1', port: tcp.port },
      { path: '/health', headers: { Authorization: 'Bearer token-beta' } }
    )
    assert.equal(tcpGoodAuth.status, 200)
    assert.equal(tcpGoodAuth.json.ok, true)

    await daemon.stop()
    assert.equal(fs.existsSync(socketPath), false, 'Socket file should be unlinked on stop')
  } finally {
    await daemon.stop().catch(() => {})
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('API Plugin - UDS requireAuthOnSocket enforces bearer auth on socket', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-plugin-uds-auth-'))
  const socketPath = path.join(tmpDir, 'bus.sock')
  const db = SqliteDb({ dbPath: ':memory:' })
  const engine = EventsEngine({ db })
  const server = apiPlugin.ApiServer({
    engine,
    db,
    rawDb: db._getDb(),
    socketPath,
    authToken: 'sock-secret',
    requireAuthOnSocket: true,
  })

  try {
    await server.start()
    const denied = await requestHttp({ socketPath }, { path: '/health' })
    assert.equal(denied.status, 401)

    const allowed = await requestHttp(
      { socketPath },
      { path: '/health', headers: { Authorization: 'Bearer sock-secret' } }
    )
    assert.equal(allowed.status, 200)
  } finally {
    await server.stop()
    await engine.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('API Plugin - POST /events deduplication, validation, batching, and GET /events querying', async () => {
  const db = SqliteDb({ dbPath: ':memory:' })
  const engine = EventsEngine({ db })
  engine.registerDefinition({
    type: 'message.sent',
    version: '1.0.0',
    validate: (payload) => {
      if (!payload?.to || !payload?.text) throw new Error('to and text are required')
    },
  })

  const server = apiPlugin.ApiServer({
    engine,
    db,
    rawDb: db._getDb(),
    host: '127.0.0.1',
    port: 0,
  })

  try {
    const { addresses } = await server.start()
    const tcp = { host: '127.0.0.1', port: addresses.tcp.port }

    // Validation errors -> 400
    const missingType = await requestHttp(tcp, { method: 'POST', path: '/events', body: { payload: {} } })
    assert.equal(missingType.status, 400)

    const schemaErr = await requestHttp(tcp, {
      method: 'POST',
      path: '/events',
      body: { type: 'message.sent', payload: { to: 'Alpha' } },
    })
    assert.equal(schemaErr.status, 400)
    assert.match(schemaErr.json.error, /to and text are required/)

    // Single event ingress -> 201, duplicate -> 200
    const created = await requestHttp(tcp, {
      method: 'POST',
      path: '/events',
      body: {
        type: 'message.sent',
        deduplicationId: 'msg-dedup-1',
        payload: { to: 'Alpha', text: 'Hello Alpha' },
      },
    })
    assert.equal(created.status, 201)
    assert.equal(created.json.status, 'processed')
    assert.equal(created.json.deduplicationId, 'msg-dedup-1')

    const duplicate = await requestHttp(tcp, {
      method: 'POST',
      path: '/events',
      body: {
        type: 'message.sent',
        deduplicationId: 'msg-dedup-1',
        payload: { to: 'Alpha', text: 'Hello Alpha' },
      },
    })
    assert.equal(duplicate.status, 200)
    assert.equal(duplicate.json.status, 'duplicate')
    assert.equal(duplicate.json.id, created.json.id)

    // Batch ingress -> 201
    const batch = await requestHttp(tcp, {
      method: 'POST',
      path: '/events',
      body: [
        { type: 'message.sent', payload: { to: 'Beta', text: 'Hi Beta' } },
        { type: 'task.created', payload: { title: 'Follow up' } },
      ],
    })
    assert.equal(batch.status, 201)
    assert.equal(batch.json.receipts.length, 2)

    // GET /events with pagination, type, and predicate
    const page1 = await requestHttp(tcp, { path: '/events?limit=2' })
    assert.equal(page1.status, 200)
    assert.equal(page1.json.events.length, 2)
    assert.ok(page1.json.nextCursor)

    const page2 = await requestHttp(tcp, { path: `/events?limit=2&cursor=${page1.json.nextCursor}` })
    assert.equal(page2.status, 200)
    assert.equal(page2.json.events.length, 1)
    assert.equal(page2.json.events[0].type, 'task.created')

    const predQuery = encodeURIComponent(JSON.stringify({ '.type': 'message.sent', '.payload.to': 'Beta' }))
    const filtered = await requestHttp(tcp, { path: `/events?predicate=${predQuery}` })
    assert.equal(filtered.status, 200)
    assert.equal(filtered.json.events.length, 1)
    assert.equal(filtered.json.events[0].payload.text, 'Hi Beta')

    const byType = await requestHttp(tcp, { path: '/events?type=task.created' })
    assert.equal(byType.status, 200)
    assert.equal(byType.json.events.length, 1)

    const badPred = await requestHttp(tcp, { path: '/events?predicate=%7Bbad' })
    assert.equal(badPred.status, 400)
  } finally {
    await server.stop()
    await engine.close()
  }
})

test('API Plugin - GET /events/subscribe SSE modes, filtering, Last-Event-ID, heartbeat, and cleanup', async () => {
  const db = SqliteDb({ dbPath: ':memory:' })
  const engine = EventsEngine({ db })
  const server = apiPlugin.ApiServer({
    engine,
    db,
    rawDb: db._getDb(),
    host: '127.0.0.1',
    port: 0,
    heartbeatMs: 50,
  })

  try {
    const { addresses } = await server.start()
    const tcp = { host: '127.0.0.1', port: addresses.tcp.port }

    // Seed 2 historical events
    const e1 = await engine.ingress({
      type: 'message.sent',
      version: '1.0.0',
      payload: { to: 'Alpha', seq: 1 },
    })
    const e2 = await engine.ingress({
      type: 'message.sent',
      version: '1.0.0',
      payload: { to: 'Beta', seq: 2 },
    })

    // 1. Default (from=now) skips e1 and e2, receives only live e3
    const liveOnlySub = await openSse(tcp, '/events/subscribe')
    // 2. from=0 replays e1 and e2, then receives live e3
    const replayAllSub = await openSse(tcp, '/events/subscribe?from=0')
    // 3. Last-Event-ID + predicate filters strictly after e1 for Alpha
    const predParam = encodeURIComponent(JSON.stringify({ '.type': 'message.sent', '.payload.to': 'Alpha' }))
    const alphaReconnectSub = await openSse(
      tcp,
      `/events/subscribe?predicate=${predParam}`,
      { 'Last-Event-ID': e1.id }
    )
    // 4. Durable ID subscription
    const durableSub = await openSse(tcp, '/events/subscribe?id=agent-alpha&from=0')

    await waitFor(() => replayAllSub.events.length === 2 && durableSub.events.length === 2)
    await waitFor(() => liveOnlySub.comments.some((c) => c === ': keepalive'))

    assert.equal(liveOnlySub.events.length, 0, 'from=now must skip historical backlog')
    assert.equal(alphaReconnectSub.events.length, 0, 'e2 was for Beta, filtered out for Alpha')

    // Ingress live event for Alpha
    const e3 = await engine.ingress({
      type: 'message.sent',
      version: '1.0.0',
      payload: { to: 'Alpha', seq: 3 },
    })

    await waitFor(() =>
      liveOnlySub.events.length === 1 &&
      replayAllSub.events.length === 3 &&
      alphaReconnectSub.events.length === 1 &&
      durableSub.events.length === 3
    )

    assert.equal(liveOnlySub.events[0].id, e3.id)
    assert.equal(liveOnlySub.events[0].event, 'message.sent')
    assert.equal(liveOnlySub.events[0].data.payload.seq, 3)
    assert.equal(alphaReconnectSub.events[0].id, e3.id)

    // Close ephemeral subscriptions and durable subscription
    await Promise.all([
      liveOnlySub.close(),
      replayAllSub.close(),
      alphaReconnectSub.close(),
      durableSub.close(),
    ])

    await waitFor(() => server.activeClientCount() === 0)

    // Temporary replay_states cleaned up, durable replay_states preserved
    const replayRows = db._getDb().prepare('SELECT id FROM replay_states').all().map((r) => r.id)
    assert.deepEqual(replayRows, ['sub_agent-alpha'])

    // Ingress e4 while durable agent-alpha is offline, then reconnect with id=agent-alpha
    const e4 = await engine.ingress({
      type: 'message.sent',
      version: '1.0.0',
      payload: { to: 'Alpha', seq: 4 },
    })

    const durableReconnect = await openSse(tcp, '/events/subscribe?id=agent-alpha')
    await waitFor(() => durableReconnect.events.length === 1)
    assert.equal(durableReconnect.events[0].id, e4.id)
    await durableReconnect.close()

    // Query-param cursor replay on SSE
    const cursorSub = await openSse(tcp, `/events/subscribe?cursor=${e2.id}`)
    await waitFor(() => cursorSub.events.length === 2)
    assert.equal(cursorSub.events[0].id, e3.id)
    assert.equal(cursorSub.events[1].id, e4.id)
    await cursorSub.close()
  } finally {
    await server.stop()
    await engine.close()
  }
})

test('API Plugin - loads by package name in daemon and streams SSE over UDS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-plugin-uds-sse-'))
  const dbPath = path.join(tmpDir, 'events.db')
  const socketPath = path.join(tmpDir, 'bus.sock')

  const daemon = createDaemon({
    storage: { db: dbPath },
    plugins: [
      {
        name: '@sullux/event-engine-api-plugin',
        config: { socketPath },
      },
    ],
  })

  try {
    await daemon.start()

    const sse = await openSse({ socketPath }, '/events/subscribe')
    const postRes = await requestHttp(
      { socketPath },
      {
        method: 'POST',
        path: '/events',
        body: { type: 'agent.ping', payload: { agent: 'Alpha' } },
      }
    )
    assert.equal(postRes.status, 201)

    await waitFor(() => sse.events.length === 1)
    assert.equal(sse.events[0].id, postRes.json.id)
    assert.equal(sse.events[0].data.payload.agent, 'Alpha')

    await sse.close()
  } finally {
    await daemon.stop().catch(() => {})
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
