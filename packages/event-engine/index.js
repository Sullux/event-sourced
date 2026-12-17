const { ulidFactory } = require('./lib/ulid')
const { createDefinitionsRegistry } = require('./lib/definitions')
const { createBackupManager } = require('./lib/backup')
const { runProjections, normalizeProjections } = require('./lib/projections')
const { runSideEffectsDirect, createSideEffectProcessor } = require('./lib/side-effects')
const { createSubscriptionsManager } = require('./lib/subscriptions')
const { createIngress } = require('./lib/ingress')
const { createReplay } = require('./lib/replay')

const EventsEngine = (options = {}) => {
  const {
    eventDefinitions = {},
    projections = {},
    effects = {},
    db,
    filesystem,
    backup,
    backupDebounceMs = 5000,
    asyncSideEffects = false,
    onReplayContinue,
    nowFn = Date.now,
    randomFn,
  } = options

  const generateUlid = ulidFactory(nowFn, randomFn)
  const registry = createDefinitionsRegistry(eventDefinitions)
  const registeredProjections = [...normalizeProjections(projections)]
  const backupMgr = createBackupManager({ driver: backup, debounceMs: backupDebounceMs })

  const bootCleanupPromise =
    db && typeof db.cleanOrphanedDraftEvents === 'function'
      ? db.cleanOrphanedDraftEvents().catch(err => console.error('[EventEngine Boot Cleanup Error]', err))
      : Promise.resolve()

  const { subscriptions, subscribe, unsubscribe, subscribeActive } = createSubscriptionsManager({ generateUlid, db })

  const registerProjection = (projInput) => {
    if (!projInput) return
    registeredProjections.push(...normalizeProjections(projInput))
  }

  const registerUpcaster = (upcasterInput) => {
    registry.registerUpcaster(upcasterInput)
  }

  const registerPlugin = (plugin) => {
    if (!plugin) return
    const defs = plugin.definitions || (Array.isArray(plugin) ? plugin : [])
    defs.forEach(def => registry.registerDefinition(def))
    if (plugin.upcasters) {
      registerUpcaster(plugin.upcasters)
    }
    if (plugin.projections) {
      registerProjection(plugin.projections)
    }
    if (Array.isArray(plugin.sideEffects)) {
      plugin.sideEffects.forEach(eff => {
        if (eff && eff.predicate && typeof eff.handler === 'function') {
          subscribe({
            predicate: eff.predicate,
            handler: eff.handler,
            immediate: eff.immediate ?? true,
          })
        }
      })
    }
  }

  if (Array.isArray(options.plugins)) {
    options.plugins.forEach(registerPlugin)
  }

  const runProj = (evt, activeProj, ctx) => runProjections(evt, activeProj, { registry, projections: registeredProjections, db, filesystem, context: ctx })
  const runSideEffDirect = (evt, activeEff, ctx) => runSideEffectsDirect(evt, activeEff, { registry, effects, filesystem, context: ctx })

  const { processSideEffects, scheduleSideEffects, stopScheduling } = createSideEffectProcessor({ db, registry, effects, subscriptions, filesystem, backupMgr })

  const rawIngress = createIngress({
    registry,
    generateUlid,
    nowFn,
    db,
    filesystem,
    backupMgr,
    subscriptions,
    effects,
    asyncSideEffects,
    runProjections: runProj,
    runSideEffectsDirect: runSideEffDirect,
    processSideEffects,
    scheduleSideEffects,
  })

  const inFlightIngress = new Set()
  let isClosing = false
  let isClosed = false
  let closePromise

  const ingress = (input) => {
    if (isClosing) {
      return Promise.reject(new Error('EventEngine is closed'))
    }
    const promise = rawIngress(input)
    inFlightIngress.add(promise)
    return promise.finally(() => {
      inFlightIngress.delete(promise)
    })
  }

  const safeProcessSideEffects = () => (isClosed ? Promise.resolve() : processSideEffects())

  const flush = () => {
    if (closePromise) return closePromise
    if (isClosed) return Promise.resolve()
    return processSideEffects()
  }

  const close = () => {
    if (closePromise) return closePromise
    isClosing = true
    stopScheduling()
    closePromise = (async () => {
      await Promise.allSettled([bootCleanupPromise, ...inFlightIngress])
      await processSideEffects()
      isClosed = true
      if (backupMgr) {
        await backupMgr.close()
      }
      if (db && typeof db.close === 'function') {
        await db.close()
      }
    })()
    return closePromise
  }

  const replay = createReplay({
    db,
    runProjections: runProj,
    runSideEffectsDirect: runSideEffDirect,
    onReplayContinue,
  })

  const query = async ({ predicate, cursor = '', limit }) => {
    const results = []
    let count = 0
    await subscribeActive({
      predicate,
      cursor,
      replayOnly: true,
      onEvent: async (evt) => {
        if (!limit || count < limit) {
          results.push(evt)
          count++
        }
      },
    })
    return results
  }

  return {
    ingress,
    replay,
    query,
    registerDefinition: (def) => registry.registerDefinition(def),
    registerProjection,
    registerUpcaster,
    registerPlugin,
    processSideEffects: safeProcessSideEffects,
    flush,
    close,
    subscribe,
    unsubscribe,
    subscribeActive,
    _getRegistry: () => registry,
  }
}

module.exports = { EventsEngine, ulidFactory }
