const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const yaml = require('js-yaml')
const { EventsEngine } = require('@sullux/event-engine')
const { SqliteDb } = require('@sullux/event-engine/db/sqlite')
const compiledDaemonOntology = require('../dist/index')

const loadConfigFile = (configPath) => {
  const absPath = path.resolve(configPath)
  const raw = fs.readFileSync(absPath, 'utf8')
  if (absPath.endsWith('.yaml') || absPath.endsWith('.yml')) {
    return yaml.load(raw) || {}
  }
  return JSON.parse(raw)
}

const isThenable = (val) => val !== null && typeof val === 'object' && typeof val.then === 'function'

const resolvedPluginModule = (pluginSpec) => {
  if (typeof pluginSpec === 'function') {
    return { pluginName: pluginSpec.name || 'anonymous-plugin', pluginConfig: {}, pluginModule: pluginSpec }
  }
  if (typeof pluginSpec === 'string') {
    return { pluginName: pluginSpec, pluginConfig: {}, pluginModule: require(pluginSpec) }
  }
  if (pluginSpec && typeof pluginSpec === 'object') {
    const pluginConfig = pluginSpec.config || {}
    if (pluginSpec.module) {
      return { pluginName: pluginSpec.name, pluginConfig, pluginModule: pluginSpec.module }
    }
    if (
      pluginSpec.definitions ||
      pluginSpec.sideEffects ||
      pluginSpec.projections ||
      pluginSpec.schemaSql ||
      pluginSpec.applySchema ||
      pluginSpec.upcasters
    ) {
      return { pluginName: pluginSpec.name, pluginConfig, pluginModule: pluginSpec }
    }
    const pluginName = pluginSpec.name
    try {
      return { pluginName, pluginConfig, pluginModule: require(pluginName) }
    } catch (err) {
      throw new Error(`Failed to load plugin "${pluginName}": ${err.message}`)
    }
  }
  throw new Error('Invalid plugin specification')
}

const createDaemon = (config = {}) => {
  const dbPath = config.storage?.db || config.databasePath || ':memory:'
  const socketPath = config.ipc?.socket || null
  const pluginTimeoutMs = config.pluginTimeoutMs || 5000
  const nodeId = config.nodeId || 'default'

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  }

  const db = SqliteDb({ dbPath })
  const rawDb = typeof db._getDb === 'function' ? db._getDb() : db._rawDb
  const loadedPlugins = new Map()
  const pendingPlugins = []

  const engine = EventsEngine({ db })

  if (Array.isArray(compiledDaemonOntology.definitions)) {
    compiledDaemonOntology.definitions.forEach((def) => engine.registerDefinition(def))
  }

  const registerLoadedPlugin = ({ plugin, pluginName, pluginConfig }) => {
    const name = plugin.name || pluginName
    let schemaPromise = null
    if (typeof plugin.applySchema === 'function') {
      const res = plugin.applySchema(db)
      if (isThenable(res)) schemaPromise = res
    } else if (typeof plugin.schemaSql === 'string' && plugin.schemaSql.trim()) {
      if (rawDb && typeof rawDb.exec === 'function') {
        rawDb.exec(plugin.schemaSql)
      }
    }
    if (Array.isArray(plugin.definitions)) {
      plugin.definitions.forEach((def) => engine.registerDefinition(def))
    }
    if (plugin.upcasters) {
      engine.registerUpcaster(plugin.upcasters)
    }
    if (plugin.projections) {
      engine.registerProjection(plugin.projections)
    }
    if (Array.isArray(plugin.sideEffects)) {
      plugin.sideEffects.forEach((eff) => {
        engine.subscribe({
          predicate: eff.predicate,
          handler: (evt, ctx) =>
            eff.handler(evt, {
              ...ctx,
              engine,
              db,
              rawDb,
              context: { ...(ctx?.context || {}), config: pluginConfig },
            }),
          immediate: eff.immediate ?? true,
        })
      })
    }
    loadedPlugins.set(name, { name, plugin, config: pluginConfig })
    return schemaPromise
  }

  if (Array.isArray(config.plugins)) {
    for (const pluginSpec of config.plugins) {
      const { pluginName, pluginConfig, pluginModule } = resolvedPluginModule(pluginSpec)
      const produced = typeof pluginModule === 'function' ? pluginModule(pluginConfig) : pluginModule
      if (isThenable(produced)) {
        pendingPlugins.push(
          produced.then((plugin) => registerLoadedPlugin({ plugin, pluginName, pluginConfig }))
        )
      } else {
        const schemaPromise = registerLoadedPlugin({ plugin: produced, pluginName, pluginConfig })
        if (schemaPromise) pendingPlugins.push(schemaPromise)
      }
    }
  }

  let ipcServer = null

  const waitForPluginEvents = (expectedType, expectedPlugins, timeoutMs) => {
    return new Promise((resolve, reject) => {
      const remaining = new Set(expectedPlugins)
      if (remaining.size === 0) return resolve()

      const unsubscribe = () => {
        if (typeof engine.unsubscribe === 'function') {
          engine.unsubscribe(subId)
          engine.unsubscribe(failSubId)
        }
      }

      const timer = setTimeout(() => {
        unsubscribe()
        resolve()
      }, timeoutMs)

      const subId = engine.subscribe({
        predicate: { '.type': expectedType },
        handler: (evt) => {
          if (evt.payload?.plugin && remaining.has(evt.payload.plugin)) {
            remaining.delete(evt.payload.plugin)
            if (remaining.size === 0) {
              clearTimeout(timer)
              unsubscribe()
              resolve()
            }
          }
        },
        immediate: true,
      })

      const failSubId = engine.subscribe({
        predicate: { '.type': 'daemon.plugin.failed' },
        handler: (evt) => {
          if (evt.payload?.plugin && remaining.has(evt.payload.plugin)) {
            clearTimeout(timer)
            unsubscribe()
            reject(new Error(`Plugin "${evt.payload.plugin}" failed: ${evt.payload.reason}`))
          }
        },
        immediate: true,
      })
    })
  }

  const hasLifecycleHandler = (plugin, expectedEventType) =>
    Array.isArray(plugin.sideEffects) &&
    plugin.sideEffects.some((eff) => {
      const pred = eff?.predicate
      if (!pred) return false
      if (typeof pred === 'string') return pred === expectedEventType || pred === 'daemon.*'
      if (typeof pred === 'object') return pred['.type'] === expectedEventType
      return false
    })

  const activePluginNames = (expectedEventType) =>
    Array.from(loadedPlugins.entries())
      .filter(([, { plugin }]) => hasLifecycleHandler(plugin, expectedEventType))
      .map(([name]) => name)

  const start = async () => {
    if (pendingPlugins.length > 0) {
      await Promise.all(pendingPlugins.splice(0, pendingPlugins.length))
    }

    if (socketPath) {
      fs.mkdirSync(path.dirname(socketPath), { recursive: true })
      try { if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath) } catch (_) {}
      ipcServer = net.createServer((socket) => {
        socket.on('data', async (data) => {
          try {
            const req = JSON.parse(data.toString('utf8'))
            if (req.action === 'ingress') {
              const res = await engine.ingress(req.payload)
              socket.write(JSON.stringify({ status: 'ok', data: res }) + '\n')
            } else if (req.action === 'query') {
              const res = await engine.query(req.payload || {})
              socket.write(JSON.stringify({ status: 'ok', data: res }) + '\n')
            }
          } catch (err) {
            socket.write(JSON.stringify({ status: 'error', message: err.message }) + '\n')
          }
        })
      })
      await new Promise((resolve, reject) => {
        ipcServer.once('error', reject)
        ipcServer.listen(socketPath, () => {
          ipcServer.removeListener('error', reject)
          resolve()
        })
      })
    }

    const pluginNames = Array.from(loadedPlugins.keys())
    const lifecyclePlugins = activePluginNames('daemon.plugin.start.requested')

    await engine.ingress({
      type: 'daemon.start.requested',
      version: '1.0.0',
      payload: { plugins: pluginNames },
    })

    const startWaitPromise = waitForPluginEvents('daemon.plugin.started', lifecyclePlugins, pluginTimeoutMs)

    for (const [name, { config: pluginConfig }] of loadedPlugins.entries()) {
      await engine.ingress({
        type: 'daemon.plugin.start.requested',
        version: '1.0.0',
        payload: { plugin: name, config: pluginConfig },
      })
    }

    await startWaitPromise

    await engine.ingress({
      type: 'daemon.started',
      version: '1.0.0',
      payload: { plugins: pluginNames, startedAt: Date.now() },
    })

    return { engine, db, plugins: loadedPlugins }
  }

  const stop = async () => {
    const lifecyclePlugins = activePluginNames('daemon.plugin.stop.requested')

    await engine.ingress({
      type: 'daemon.stop.requested',
      version: '1.0.0',
      payload: {},
    })

    const stopWaitPromise = waitForPluginEvents('daemon.plugin.stopped', lifecyclePlugins, pluginTimeoutMs)

    for (const name of loadedPlugins.keys()) {
      await engine.ingress({
        type: 'daemon.plugin.stop.requested',
        version: '1.0.0',
        payload: { plugin: name },
      })
    }

    await stopWaitPromise

    await engine.ingress({
      type: 'daemon.stopped',
      version: '1.0.0',
      payload: { stoppedAt: Date.now() },
    })

    if (ipcServer) {
      await new Promise((resolve) => ipcServer.close(resolve))
      ipcServer = null
      try { if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath) } catch (_) {}
    }

    await engine.close()
  }

  return {
    nodeId,
    engine,
    db,
    start,
    stop,
  }
}

module.exports = {
  createDaemon,
  loadConfigFile,
}
