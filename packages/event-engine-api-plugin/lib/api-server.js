const { tokenSetFromConfig } = require('./auth')
const { UdsListener, TcpListener } = require('./listeners')
const { createRequestHandler } = require('./router')

const ApiServer = (options = {}) => {
  const {
    engine,
    db,
    rawDb,
    socketPath,
    socketMode = 0o600,
    host = '127.0.0.1',
    port,
    authToken,
    authTokens,
    requireAuthOnSocket = false,
    heartbeatMs = 15000,
    maxBodyBytes = 10 * 1024 * 1024,
    nowFn = Date.now,
  } = options

  if (!engine) {
    throw new Error('ApiServer requires an "engine" instance')
  }

  const tokenSet = tokenSetFromConfig({ authToken, authTokens })
  const activeClients = new Set()
  let startedAt = null

  const createHandler = createRequestHandler({
    engine,
    db,
    rawDb,
    tokenSet,
    requireAuthOnSocket,
    activeClients,
    heartbeatMs,
    maxBodyBytes,
    getStartedAt: () => startedAt,
    nowFn,
  })

  const udsListener = socketPath
    ? UdsListener({ socketPath, socketMode, createHandler })
    : null
  const tcpListener = port !== undefined && port !== null
    ? TcpListener({ host, port, createHandler })
    : null

  const start = async () => {
    startedAt = nowFn()
    const addresses = {}
    try {
      if (udsListener) addresses.uds = await udsListener.start()
      if (tcpListener) addresses.tcp = await tcpListener.start()
    } catch (err) {
      await stop()
      throw err
    }
    return { addresses, startedAt }
  }

  const stop = async () => {
    for (const cleanup of Array.from(activeClients)) {
      cleanup()
    }
    activeClients.clear()
    await Promise.all([
      udsListener ? udsListener.stop() : Promise.resolve(),
      tcpListener ? tcpListener.stop() : Promise.resolve(),
    ])
  }

  const getAddresses = () => ({
    uds: udsListener ? udsListener.address() : null,
    tcp: tcpListener ? tcpListener.address() : null,
  })

  return {
    start,
    stop,
    getAddresses,
    activeClientCount: () => activeClients.size,
  }
}

module.exports = {
  ApiServer,
  createApiServer: ApiServer,
}
