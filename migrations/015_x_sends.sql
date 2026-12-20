-- The X leg of a DM offer (content-agent issues #58, #63). Someone replies the
-- offer's keyword directly to the creator's X post; the minute cron finds the reply
-- and queues one DM here. X allows 15 DMs per 15 minutes, so the queue sends
-- at most one a minute, oldest first. The person's id and handle live here and
-- in contacts only, never in git or logs.

CREATE TABLE x_sends (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The reply post's id: a replay of the same reply never queues a second DM.
  reply_id        TEXT NOT NULL UNIQUE,
  offer_id        INTEGER NOT NULL,
  leg_id          INTEGER NOT NULL,
  user_id         TEXT NOT NULL,
  handle          TEXT,
  -- queued | retry: waiting. pending: being sent (next_attempt_at is the lease).
  -- sent: X confirmed the DM. failed: refused, never retried. unsure: X never
  -- answered, so the DM may have gone; never retried. skipped: already
  -- reached, said stop, or the offer ended.
  status          TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'retry', 'pending', 'sent', 'failed', 'unsure', 'skipped')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  error           TEXT,
  -- X's problem type on a refusal, e.g. dm-recipient-not-accepting.
  problem         TEXT,
  dm_event_id     TEXT,
  -- The public reply under their post: ok, closed_ok (the DMs-closed reply),
  -- refused, failed, unsure; NULL when none was tried.
  reply_status    TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  sent_at         INTEGER
);
CREATE INDEX x_sends_due ON x_sends (status, next_attempt_at);
CREATE INDEX x_sends_person ON x_sends (user_id, offer_id);

-- Per X leg: the newest reply already read, and whether X refused public
-- replies on it (self-serve apps may reply only when summoned).
CREATE TABLE x_leg_state (
  leg_id             INTEGER PRIMARY KEY REFERENCES offer_legs(id) ON DELETE CASCADE,
  since_id           TEXT,
  replies_off_at     INTEGER,
  replies_off_reason TEXT
);
