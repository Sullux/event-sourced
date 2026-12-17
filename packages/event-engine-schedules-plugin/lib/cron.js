const MONTH_NAMES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}

const DOW_NAMES = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
}

const replaceNames = (token, map) =>
  token.toLowerCase().replace(/[a-z]{3}/g, (m) => (map[m] !== undefined ? String(map[m]) : m))

const parseField = (rawField, min, max, nameMap = null, normalizeVal = null) => {
  const field = nameMap ? replaceNames(rawField.trim(), nameMap) : rawField.trim()
  if (field === '*') {
    const all = new Set()
    for (let i = min; i <= max; i++) {
      all.add(normalizeVal ? normalizeVal(i) : i)
    }
    return { values: all, isWildcard: true }
  }

  const values = new Set()
  const parts = field.split(',')
  for (const part of parts) {
    if (!part) throw new Error(`Invalid cron field "${rawField}"`)
    const [rangePart, stepPart] = part.split('/')
    if (part.split('/').length > 2) {
      throw new Error(`Invalid cron step "${part}" in "${rawField}"`)
    }

    const step = stepPart !== undefined ? Number(stepPart) : 1
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepPart}" in "${rawField}"`)
    }

    let start
    let end
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-')
      if (rangePart.split('-').length !== 2) {
        throw new Error(`Invalid cron range "${rangePart}" in "${rawField}"`)
      }
      start = Number(a)
      end = Number(b)
    } else {
      start = Number(rangePart)
      end = stepPart !== undefined ? max : start
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`Cron value out of range [${min}..${max}] in "${rawField}"`)
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeVal ? normalizeVal(v) : v)
    }
  }

  return { values, isWildcard: false }
}

const parseCronExpression = (expr) => {
  if (typeof expr !== 'string' || !expr.trim()) {
    throw new Error('Cron expression must be a non-empty string')
  }
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have 5 fields, got ${fields.length}: "${expr}"`)
  }

  return {
    minute: parseField(fields[0], 0, 59),
    hour: parseField(fields[1], 0, 23),
    dom: parseField(fields[2], 1, 31),
    month: parseField(fields[3], 1, 12, MONTH_NAMES),
    dow: parseField(fields[4], 0, 7, DOW_NAMES, (v) => (v === 7 ? 0 : v)),
  }
}

const matchesDay = (parsed, domVal, dowVal) => {
  if (parsed.dom.isWildcard && parsed.dow.isWildcard) return true
  if (!parsed.dom.isWildcard && !parsed.dow.isWildcard) {
    return parsed.dom.values.has(domVal) || parsed.dow.values.has(dowVal)
  }
  if (!parsed.dom.isWildcard) return parsed.dom.values.has(domVal)
  return parsed.dow.values.has(dowVal)
}

const nextCronOccurrence = (expr, afterMs, { utc = false } = {}) => {
  const parsed = parseCronExpression(expr)
  let candidateMs = Math.floor(afterMs / 60000) * 60000 + 60000
  const maxMs = afterMs + 4 * 366 * 24 * 60 * 60 * 1000

  while (candidateMs <= maxMs) {
    const d = new Date(candidateMs)
    const monthVal = (utc ? d.getUTCMonth() : d.getMonth()) + 1
    const domVal = utc ? d.getUTCDate() : d.getDate()
    const dowVal = utc ? d.getUTCDay() : d.getDay()
    const hourVal = utc ? d.getUTCHours() : d.getHours()
    const minVal = utc ? d.getUTCMinutes() : d.getMinutes()

    if (!parsed.month.values.has(monthVal) || !matchesDay(parsed, domVal, dowVal)) {
      if (hourVal === 0 && minVal === 0) {
        candidateMs += 23 * 60 * 60000
      } else if (minVal === 0) {
        candidateMs += 30 * 60000
      } else {
        candidateMs += 60000
      }
      continue
    }

    if (!parsed.hour.values.has(hourVal)) {
      if (minVal === 0) {
        candidateMs += 30 * 60000
      } else {
        candidateMs += 60000
      }
      continue
    }

    if (!parsed.minute.values.has(minVal)) {
      candidateMs += 60000
      continue
    }

    return candidateMs
  }

  return null
}

module.exports = {
  parseCronExpression,
  nextCronOccurrence,
}
