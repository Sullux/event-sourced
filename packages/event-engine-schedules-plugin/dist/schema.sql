CREATE TABLE IF NOT EXISTS engine_schedules (
  schedule_id varchar(32) PRIMARY KEY,
  name varchar(128),
  cron varchar(64),
  at bigint,
  interval_ms INTEGER,
  missed_policy varchar(16) NOT NULL DEFAULT 'fire',
  target_event TEXT NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'active',
  next_due_at bigint,
  last_fired_at bigint,
  fire_count INTEGER NOT NULL DEFAULT 0,
  updated_at bigint
);