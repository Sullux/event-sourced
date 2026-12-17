const { ApiServer, createApiServer } = require('./lib/api-server')

const PLUGIN_NAME = '@sullux/event-engine-api-plugin'
const PLUGIN_VERSION = '1.0.0'

const ApiPlugin = (factoryConfig = {}) => {
  const pluginName = factoryConfig.name || PLUGIN_NAME
  let activeServer = null

  const sideEffects = [
    {
      predicate: {
        '.type': 'daemon.plugin.start.requested',
        '.payload.plugin': pluginName,
      },
      handler: async (event, { engine, db, rawDb, context }) => {
        const mergedConfig = {
          ...factoryConfig,
          ...(context?.config || {}),
          ...(event.payload?.config || {}),
        }
        try {
          if (activeServer) {
            await activeServer.stop()
          }
          activeServer = ApiServer({
            ...mergedConfig,
            engine,
            db,
            rawDb,
          })
          await activeServer.start()

          if (engine) {
            await engine.ingress({
              type: 'daemon.plugin.started',
              version: '1.0.0',
              payload: { plugin: pluginName, startedAt: Date.now() },
            })
          }
        } catch (err) {
          if (engine) {
            await engine.ingress({
              type: 'daemon.plugin.failed',
              version: '1.0.0',
              payload: {
                plugin: pluginName,
                reason: err.message,
                failedAt: Date.now(),
              },
            })
          }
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
        if (activeServer) {
          await activeServer.stop()
          activeServer = null
        }
        if (engine) {
          await engine.ingress({
            type: 'daemon.plugin.stopped',
            version: '1.0.0',
            payload: { plugin: pluginName, stoppedAt: Date.now() },
          })
        }
      },
    },
  ]

  return {
    name: pluginName,
    version: PLUGIN_VERSION,
    definitions: [],
    sideEffects,
    getServer: () => activeServer,
  }
}

module.exports = Object.assign(ApiPlugin, {
  version: PLUGIN_VERSION,
  definitions: [],
  ApiPlugin,
  ApiServer,
  createApiServer,
})
