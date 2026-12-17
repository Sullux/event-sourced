const compiledPlugin = require('./dist/index')
const { schemaSql, applySchema, createScheduleProjections } = require('./lib/projections')
const { createScheduler } = require('./lib/scheduler')
const { parseCronExpression, nextCronOccurrence } = require('./lib/cron')

const PLUGIN_NAME = '@sullux/event-engine-schedules-plugin'
const PLUGIN_VERSION = '1.0.2'

const schedulesPluginFactory = (options = {}) => {
  const pluginName = options.name || PLUGIN_NAME
  const { pollIntervalMs = 1000, nowFn = Date.now, utc = false, cronParser } = options

  const projections = createScheduleProjections({ utc, cronParser })
  const scheduler = createScheduler({
    pluginName,
    pollIntervalMs,
    nowFn,
    utc,
    cronParser,
  })

  return {
    ...compiledPlugin,
    name: pluginName,
    version: PLUGIN_VERSION,
    schemaSql,
    applySchema,
    projections,
    sideEffects: scheduler.sideEffects,
    runTick: scheduler.runTick,
  }
}

const defaultPlugin = schedulesPluginFactory()

module.exports = Object.assign(schedulesPluginFactory, {
  version: PLUGIN_VERSION,
  context: defaultPlugin.context,
  definitions: defaultPlugin.definitions,
  upcasters: defaultPlugin.upcasters,
  schemaSql,
  applySchema,
  projections: defaultPlugin.projections,
  sideEffects: defaultPlugin.sideEffects,
  schedulesPluginFactory,
  parseCronExpression,
  nextCronOccurrence,
})
