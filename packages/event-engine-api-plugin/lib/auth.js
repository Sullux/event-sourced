const crypto = require('node:crypto')

const tokenSetFromConfig = (config = {}) => {
  const tokens = new Set()
  if (typeof config.authToken === 'string' && config.authToken.length > 0) {
    tokens.add(config.authToken)
  }
  if (Array.isArray(config.authTokens)) {
    for (const token of config.authTokens) {
      if (typeof token === 'string' && token.length > 0) {
        tokens.add(token)
      }
    }
  }
  return tokens
}

const bearerTokenFromRequest = (req) => {
  const header = req.headers?.authorization
  if (typeof header !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match ? match[1].trim() : null
}

const isTokenValid = (candidate, tokenSet) => {
  if (typeof candidate !== 'string' || candidate.length === 0) return false
  const candidateBuf = Buffer.from(candidate, 'utf8')
  let matched = false
  for (const expected of tokenSet) {
    const expectedBuf = Buffer.from(expected, 'utf8')
    if (candidateBuf.length === expectedBuf.length && crypto.timingSafeEqual(candidateBuf, expectedBuf)) {
      matched = true
    }
  }
  return matched
}

const isAuthorizedRequest = ({ req, listenerType, tokenSet, requireAuthOnSocket = false }) => {
  if (listenerType === 'uds' && !requireAuthOnSocket) return true
  if (!tokenSet || tokenSet.size === 0) return true
  return isTokenValid(bearerTokenFromRequest(req), tokenSet)
}

module.exports = {
  tokenSetFromConfig,
  bearerTokenFromRequest,
  isTokenValid,
  isAuthorizedRequest,
}
