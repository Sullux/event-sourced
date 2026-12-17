# Listeners & Authentication

## Unix Domain Socket (`socketPath`)

- Creates parent directories recursively if needed.
- Unlinks any stale socket file before binding.
- Sets file mode (`0o600` by default, configurable via `socketMode`).
- Unlinks the socket file on clean shutdown.
- Trusts local UDS callers by default unless `requireAuthOnSocket: true` is set.

## TCP Listener (`host`, `port`)

- Enabled whenever `port` is defined (including `port: 0` for ephemeral ports).
- Defaults `host` to `'127.0.0.1'`.
- When `authToken` or `authTokens` is configured, requires `Authorization: Bearer <token>` on every TCP request, verified in constant time using `crypto.timingSafeEqual`.
