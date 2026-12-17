# Cron Expressions & Delayed Triggers

The `schedules-plugin` projects schedule state into `engine_schedules` and runs a deterministic polling scheduler loop inside `@sullux/event-engine-daemon`.

---

## State Lifecycle Events

* `schedule.registered@1.0.0`: Registers a one-shot (`at`), fixed-interval (`intervalMs`), or 5-field `cron` schedule. Deduplicates by `scheduleId` (unless `eventNonce` is supplied).
* `schedule.updated@1.0.0`: Updates fields (`name`, `cron`, `at`, `intervalMs`, `missedPolicy`, `targetEvent`, `status`) and recomputes `next_due_at`.
* `schedule.paused@1.0.0` / `schedule.resumed@1.0.0`: Toggles active execution state (`status = 'paused' | 'active'`). State transitions can occur repeatedly without deduplication conflicts.
* `schedule.cancelled@1.0.0`: Permanently cancels the schedule (`status = 'cancelled'`, `next_due_at = NULL`).
* `schedule.triggered@1.0.0`: Emitted by the scheduler when `next_due_at <= now` (deduplicated by `scheduleId#occurrenceTimestamp`).
* `schedule.completed@1.0.0`: Emitted after a one-shot (`at`) schedule's `targetEvent` succeeds.
* `schedule.failed@1.0.0`: Emitted if `engine.ingress(targetEvent)` throws an error.
* `schedule.missed@1.0.0`: Emitted when an overdue recurring schedule uses `missedPolicy: 'skip'`.

---

## Missed Window Policies (`missedPolicy`)

For recurring schedules (`cron` or `intervalMs`) whose `next_due_at` is overdue by more than one interval/cron step (`now - next_due_at > step`):

* `missedPolicy: 'fire'` (default): Emits `schedule.triggered` (`occurrenceTimestamp: next_due_at`), ingresses `targetEvent`, and advances `next_due_at` to the next future occurrence.
* `missedPolicy: 'skip'`: Emits `schedule.missed` and advances `next_due_at` to the next future occurrence without firing backlogged `targetEvent`s.
