const { Predicate } = require('./predicate')

const toPredicate = (pred) =>
  pred && typeof pred.testJs === 'function' ? pred : Predicate(pred || null)

const normalizeProjections = (projectionsInput) => {
  if (!projectionsInput) return []
  if (typeof projectionsInput === 'function') {
    return [{ predicate: Predicate(null), run: projectionsInput }]
  }
  if (Array.isArray(projectionsInput)) {
    return projectionsInput.map((p) => {
      if (typeof p === 'function') {
        return { predicate: Predicate(null), run: p }
      }
      if (p && p.type && (typeof p.handler === 'function' || typeof p.run === 'function')) {
        const predSchema = { '.type': p.type, ...(p.version ? { '.version': p.version } : {}) }
        return {
          predicate: Predicate(predSchema),
          run: p.run || p.handler,
        }
      }
      return {
        predicate: toPredicate(p.predicate || null),
        run: p.run || p.handler || p,
      }
    })
  }

  if (typeof projectionsInput === 'object') {
    if (
      ('predicate' in projectionsInput &&
        (typeof projectionsInput.run === 'function' || typeof projectionsInput.handler === 'function')) ||
      ('type' in projectionsInput &&
        (typeof projectionsInput.run === 'function' || typeof projectionsInput.handler === 'function'))
    ) {
      return normalizeProjections([projectionsInput])
    }

    const list = []
    for (const [key, val] of Object.entries(projectionsInput)) {
      if (!val) continue
      const isObj =
        typeof val === 'object' &&
        (typeof val.run === 'function' || typeof val.handler === 'function')
      const predSchema = isObj && val.predicate ? val.predicate : key
      const runFn = isObj ? val.run || val.handler : val
      if (typeof runFn !== 'function') continue

      list.push({
        predicate: toPredicate(predSchema),
        run: runFn,
      })
    }
    return list
  }

  return []
}

const runProjections = async (event, activeProjections, { registry, projections, db, filesystem, context }) => {
  const def = registry.getDefinition(event.type, event.version)

  if (def && typeof def.projections === 'function') {
    await def.projections(event, { db, filesystem, context })
  }

  const targetProjections = activeProjections || projections
  const normalized = normalizeProjections(targetProjections)

  for (const proj of normalized) {
    if (proj.predicate.testJs(event)) {
      await proj.run(event, { db, filesystem, context })
    }
  }
}

module.exports = { runProjections, normalizeProjections }
