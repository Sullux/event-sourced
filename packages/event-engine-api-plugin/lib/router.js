const { isAuthorizedRequest } = require('./auth')
const {
  createHttpError,
  sendJson,
  readJsonBody,
  parsedPredicateParam,
  combinedPredicate,
} = require('./http-utils')
const { handleSseSubscribe } = require('./sse')

const buildIngressInput = (item) => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw createHttpError(400, 'Each event must be a JSON object')
  }
  if (!item.type || typeof item.type !== 'string') {
    throw createHttpError(400, 'Event "type" is required')
  }
  const input = {
    type: item.type,
    payload: item.payload !== undefined ? item.payload : {},
  }
  if (item.version !== undefined) input.version = item.version
  if (item.id !== undefined) input.id = item.id
  if (item.partitionKey !== undefined) input.partitionKey = item.partitionKey
  if (item.deduplicationId !== undefined) input.deduplicationId = item.deduplicationId
  if (item.timestamp !== undefined) input.timestamp = item.timestamp
  return input
}

const receiptPayload = (receipt) => ({
  id: receipt.id,
  partitionKey: receipt.partitionKey,
  deduplicationId: receipt.deduplicationId,
  timestamp: receipt.timestamp,
  status: receipt.status,
})

const createRequestHandler = ({
  engine,
  db,
  rawDb,
  tokenSet,
  requireAuthOnSocket,
  activeClients,
  heartbeatMs,
  maxBodyBytes,
  getStartedAt,
  nowFn = Date.now,
}) => (listenerType) => async (req, res) => {
  if (!isAuthorizedRequest({ req, listenerType, tokenSet, requireAuthOnSocket })) {
    return sendJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
  }

  const url = new URL(req.url || '/', 'http://localhost')
  const pathname = url.pathname
  const method = (req.method || 'GET').toUpperCase()

  if (pathname === '/health') {
    if (method !== 'GET') return sendJson(res, 405, { error: 'Method Not Allowed' })
    const startedAt = getStartedAt()
    return sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      uptimeMs: startedAt ? Math.max(0, nowFn() - startedAt) : 0,
      startedAt,
    })
  }

  if (pathname === '/events') {
    if (method === 'POST') {
      try {
        const body = await readJsonBody(req, maxBodyBytes)
        if (Array.isArray(body)) {
          const inputs = body.map(buildIngressInput)
          const receipts = []
          for (const input of inputs) {
            const receipt = await engine.ingress(input)
            receipts.push(receiptPayload(receipt))
          }
          const allDuplicates = receipts.length > 0 && receipts.every((r) => r.status === 'duplicate')
          return sendJson(res, allDuplicates || receipts.length === 0 ? 200 : 201, { receipts })
        }

        const input = buildIngressInput(body)
        const receipt = await engine.ingress(input)
        return sendJson(res, receipt.status === 'duplicate' ? 200 : 201, receiptPayload(receipt))
      } catch (err) {
        const statusCode = err.statusCode || 400
        return sendJson(res, statusCode, {
          error: err.message,
          ...(err.errors ? { errors: err.errors } : {}),
        })
      }
    }

    if (method === 'GET') {
      try {
        const cursor = url.searchParams.get('cursor') || ''
        const rawLimit = url.searchParams.get('limit')
        let limit = 100
        if (rawLimit !== null && rawLimit !== '') {
          limit = Number(rawLimit)
          if (!Number.isInteger(limit) || limit <= 0) {
            return sendJson(res, 400, { error: 'Query parameter "limit" must be a positive integer' })
          }
        }
        const type = url.searchParams.get('type')
        const predicate = parsedPredicateParam(url.searchParams.get('predicate'))
        const events = await engine.query({
          predicate: combinedPredicate({ type, predicate }),
          cursor,
          limit,
        })
        const nextCursor = events.length > 0 ? events[events.length - 1].id : (cursor || null)
        return sendJson(res, 200, { events, nextCursor })
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message })
      }
    }

    return sendJson(res, 405, { error: 'Method Not Allowed' })
  }

  if (pathname === '/events/subscribe') {
    if (method !== 'GET') return sendJson(res, 405, { error: 'Method Not Allowed' })
    return handleSseSubscribe({
      req,
      res,
      url,
      engine,
      db,
      rawDb,
      activeClients,
      heartbeatMs,
    })
  }

  return sendJson(res, 404, { error: 'Not Found' })
}

module.exports = {
  createRequestHandler,
}
