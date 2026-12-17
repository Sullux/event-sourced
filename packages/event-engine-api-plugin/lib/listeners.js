const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const closeHttpServer = (server) =>
  new Promise((resolve) => {
    if (!server) return resolve()
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections()
    }
    server.close(() => resolve())
  })

const UdsListener = ({ socketPath, socketMode = 0o600, createHandler }) => {
  let server = null
  let ownsSocket = false

  const start = async () => {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true })
    try {
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath)
    } catch (_) {}

    server = http.createServer(createHandler('uds'))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => {
        server.removeListener('error', reject)
        ownsSocket = true
        try {
          fs.chmodSync(socketPath, socketMode)
        } catch (err) {
          return reject(err)
        }
        resolve()
      })
    })
    return address()
  }

  const stop = async () => {
    await closeHttpServer(server)
    server = null
    if (ownsSocket) {
      ownsSocket = false
      try {
        if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath)
      } catch (_) {}
    }
  }

  const address = () => ({ type: 'uds', socketPath })

  return { start, stop, address }
}

const TcpListener = ({ host = '127.0.0.1', port, createHandler }) => {
  let server = null

  const start = async () => {
    server = http.createServer(createHandler('tcp'))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    return address()
  }

  const stop = async () => {
    await closeHttpServer(server)
    server = null
  }

  const address = () => {
    const addr = server && server.address()
    return addr && typeof addr === 'object'
      ? { type: 'tcp', host: addr.address, port: addr.port, family: addr.family }
      : { type: 'tcp', host, port }
  }

  return { start, stop, address }
}

module.exports = {
  UdsListener,
  TcpListener,
}
