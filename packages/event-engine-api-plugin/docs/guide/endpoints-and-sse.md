# HTTP & SSE Endpoints

## `GET /health`
Returns `{ ok: true, pid, uptimeMs, startedAt }`.

## `POST /events`
Ingresses a single event object or an array batch. Returns `201` (or `200` on `duplicate`) with ingress receipts, or `400` on missing `type` / validation errors.

## `GET /events`
Queries historical events using `cursor`, `limit` (default `100`), `type`, and JSON-encoded `predicate`. Returns `{ events, nextCursor }`.

## `GET /events/subscribe`
Opens an SSE stream (`text/event-stream`) backed by `engine.subscribeActive`:
- Supports `cursor` query param and `Last-Event-ID` header for gapless catch-up.
- Supports `from=0` (full replay) and `from=now` (default for fresh streams).
- Supports durable `id` persisted in `replay_states` and automatically cleans up temporary state for ephemeral streams on disconnect.
- Filters with `type` and/or JSON-encoded `predicate`.
- Emits `: keepalive\n\n` heartbeats and tears down listeners immediately when the socket closes.
