const createHttpError = (statusCode, message, errors) => {
  const err = new Error(message)
  err.statusCode = statusCode
  if (errors) err.errors = errors
  return err
}

const sendJson = (res, statusCode, body, extraHeaders = {}) => {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  })
  res.end(payload)
}

const readJsonBody = (req, maxBytes = 10 * 1024 * 1024) => {
  return new Promise((resolve, reject) => {
    const chunks = []
    let totalBytes = 0
    let settled = false

    const fail = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }

    req.on('data', (chunk) => {
      if (settled) return
      totalBytes += chunk.length
      if (totalBytes > maxBytes) {
        req.destroy()
        return fail(createHttpError(413, 'Request payload exceeds maxBodyBytes'))
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return fail(createHttpError(400, 'Request body is required'))
      try {
        resolve(JSON.parse(raw))
      } catch (_) {
        fail(createHttpError(400, 'Invalid JSON request body'))
      }
    })

    req.on('error', (err) => fail(createHttpError(400, err.message)))
  })
}

const parsedPredicateParam = (rawPredicate) => {
  if (rawPredicate === null || rawPredicate === undefined || rawPredicate === '') return null
  try {
    return JSON.parse(rawPredicate)
  } catch (_) {
    throw createHttpError(400, 'Invalid JSON in "predicate" query parameter')
  }
}

const normalizedPredicateObj = (pred) => {
  if (typeof pred === 'string') {
    return pred.includes('*') || pred.includes('?') ? { '.type': { match: pred } } : { '.type': pred }
  }
  return pred
}

const combinedPredicate = ({ type, predicate }) => {
  if (type && predicate) {
    return { every: [{ '.type': type }, normalizedPredicateObj(predicate)] }
  }
  if (type) return { '.type': type }
  if (predicate) return predicate
  return {}
}

module.exports = {
  createHttpError,
  sendJson,
  readJsonBody,
  parsedPredicateParam,
  combinedPredicate,
}
