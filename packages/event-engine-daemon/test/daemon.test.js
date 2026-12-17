const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createDaemon } = require('../index')

test('Daemon - executes full daemon.* event lifecycle and processes plugin side-effects', async () => {
  const daemonEvents = []

  const mockPlugin = {
    name: 'test-plugin',
    version: '1.0.0',
    definitions: [
      {
        type: 'test.plugin.item.created',
        version: '1.0.0',
        validate: (p) => { if (!p?.name) throw new Error('name required') },
      },
    ],
    sideEffects: [
      {
        predicate: 'daemon.plugin.start.requested',
        handler: async (evt, { engine }) => {
          if (evt.payload?.plugin === 'test-plugin') {
            await engine.ingress({
              type: 'daemon.plugin.started',
              version: '1.0.0',
              payload: { plugin: 'test-plugin', startedAt: Date.now() },
            })
          }
        },
      },
      {
        predicate: 'daemon.plugin.stop.requested',
        handler: async (evt, { engine }) => {
          if (evt.payload?.plugin === 'test-plugin') {
            await engine.ingress({
              type: 'daemon.plugin.stopped',
              version: '1.0.0',
              payload: { plugin: 'test-plugin', stoppedAt: Date.now() },
            })
          }
        },
      },
    ],
  }

  const daemon = createDaemon({
    storage: { db: ':memory:' },
    plugins: [
      { name: 'test-plugin', module: mockPlugin, config: { foo: 'bar' } },
    ],
  })

  daemon.engine.subscribe({
    predicate: 'daemon.*',
    handler: (evt) => {
      daemonEvents.push(evt.type)
    },
    immediate: true,
  })

  await daemon.start()

  assert.ok(daemonEvents.includes('daemon.start.requested'))
  assert.ok(daemonEvents.includes('daemon.plugin.start.requested'))
  assert.ok(daemonEvents.includes('daemon.plugin.started'))
  assert.ok(daemonEvents.includes('daemon.started'))

  const res = await daemon.engine.ingress({
    type: 'test.plugin.item.created',
    version: '1.0.0',
    payload: { name: 'Item Alpha' },
  })

  assert.strictEqual(res.status, 'processed')

  await daemon.stop()

  assert.ok(daemonEvents.includes('daemon.stop.requested'))
  assert.ok(daemonEvents.includes('daemon.plugin.stop.requested'))
  assert.ok(daemonEvents.includes('daemon.plugin.stopped'))
  assert.ok(daemonEvents.includes('daemon.stopped'))
})

test('Daemon - persists SQLite events across restarts and passes db/rawDb to factory plugins', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-persist-'))
  const dbPath = path.join(tmpDir, 'nested', 'state', 'events.db')

  try {
    const startCount = []
    const factoryPlugin = async (cfg) => ({
      name: 'factory-plugin',
      definitions: [
        {
          type: 'note.recorded',
          version: '1.0.0',
        },
      ],
      sideEffects: [
        {
          predicate: { '.type': 'daemon.plugin.start.requested', '.payload.plugin': 'factory-plugin' },
          handler: async (evt, ctx) => {
            assert.ok(ctx.db, 'db should be provided in plugin side-effect context')
            assert.ok(ctx.rawDb, 'rawDb should be provided in plugin side-effect context')
            assert.equal(ctx.context.config.label, cfg.label)
            startCount.push(cfg.label)
            await ctx.engine.ingress({
              type: 'daemon.plugin.started',
              version: '1.0.0',
              payload: { plugin: 'factory-plugin', startedAt: Date.now() },
            })
          },
        },
        {
          predicate: { '.type': 'daemon.plugin.stop.requested', '.payload.plugin': 'factory-plugin' },
          handler: async (evt, { engine }) => {
            await engine.ingress({
              type: 'daemon.plugin.stopped',
              version: '1.0.0',
              payload: { plugin: 'factory-plugin', stoppedAt: Date.now() },
            })
          },
        },
      ],
    })

    const daemon1 = createDaemon({
      storage: { db: dbPath },
      plugins: [{ name: 'factory-plugin', module: factoryPlugin, config: { label: 'run-1' } }],
    })
    await daemon1.start()
    await daemon1.engine.ingress({
      type: 'note.recorded',
      version: '1.0.0',
      payload: { text: 'persisted across restarts' },
    })
    await daemon1.stop()

    assert.equal(fs.existsSync(dbPath), true, 'SQLite file should exist on disk')

    const daemon2 = createDaemon({
      storage: { db: dbPath },
      plugins: [{ name: 'factory-plugin', module: factoryPlugin, config: { label: 'run-2' } }],
    })
    await daemon2.start()

    const notes = await daemon2.engine.query({ predicate: { '.type': 'note.recorded' } })
    assert.equal(notes.length, 1)
    assert.equal(notes[0].payload.text, 'persisted across restarts')

    const startedEvents = await daemon2.engine.query({ predicate: { '.type': 'daemon.started' } })
    assert.equal(startedEvents.length, 2, 'Both daemon runs should record daemon.started events')
    assert.deepEqual(startCount, ['run-1', 'run-2'])

    await daemon2.stop()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Daemon - applies plugin schemaSql / applySchema and executes array & object-map projections', async () => {
  const syncSchemaPlugin = {
    name: 'tasks-schema-sql-plugin',
    schemaSql: `
      CREATE TABLE IF NOT EXISTS daemon_tasks (
        task_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0
      );
    `,
    projections: [
      {
        predicate: { '.type': 'task.created' },
        run: (evt, { db }) => {
          const raw = db._getDb()
          raw.prepare('INSERT INTO daemon_tasks (task_id, title, done) VALUES (?, ?, 0)').run(
            evt.payload.taskId,
            evt.payload.title
          )
        },
      },
    ],
  }

  const asyncApplySchemaPlugin = async () => ({
    name: 'task-metrics-plugin',
    applySchema: async (db) => {
      await Promise.resolve()
      db._getDb().exec(`
        CREATE TABLE IF NOT EXISTS daemon_task_metrics (
          metric_key TEXT PRIMARY KEY,
          total INTEGER NOT NULL DEFAULT 0
        );
      `)
    },
    projections: {
      'task.*': (evt, { db }) => {
        db._getDb().prepare(`
          INSERT INTO daemon_task_metrics (metric_key, total) VALUES (?, 1)
          ON CONFLICT(metric_key) DO UPDATE SET total = total + 1
        `).run(evt.type)
      },
    },
  })

  const daemon = createDaemon({
    storage: { db: ':memory:' },
    plugins: [
      { name: 'tasks-schema-sql-plugin', module: syncSchemaPlugin },
      { name: 'task-metrics-plugin', module: asyncApplySchemaPlugin },
    ],
  })

  await daemon.start()

  await daemon.engine.ingress({
    type: 'task.created',
    version: '1.0.0',
    payload: { taskId: 't-1', title: 'Wire daemon projections' },
  })

  const rawDb = daemon.db._getDb()
  const taskRow = rawDb.prepare('SELECT task_id, title, done FROM daemon_tasks WHERE task_id = ?').get('t-1')
  assert.deepEqual({ ...taskRow }, { task_id: 't-1', title: 'Wire daemon projections', done: 0 })

  const metricRow = rawDb
    .prepare('SELECT metric_key, total FROM daemon_task_metrics WHERE metric_key = ?')
    .get('task.created')
  assert.deepEqual({ ...metricRow }, { metric_key: 'task.created', total: 1 })

  await daemon.stop()
})
