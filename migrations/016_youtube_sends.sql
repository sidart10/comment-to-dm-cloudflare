-- The YouTube leg of a DM offer (content-agent issues #60, #63). YouTube has
-- no DM API, so the delivery is a public reply to the keyword comment, @handle
-- first. 015 is the X leg's.

-- One row per keyword comment the poll found: the reply waiting, sent or
-- skipped. comment_id is the top-level comment, the reply's parentId, and
-- unique so a re-read page never answers twice. channel_id and handle are the
-- commenter's and are nulled after 30 days (YouTube API Services policy
-- III.E.4); comment text is never stored.
CREATE TABLE youtube_sends (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  comment_id      TEXT NOT NULL UNIQUE,
  offer_id        INTEGER NOT NULL,
  leg_id          INTEGER NOT NULL,
  channel_id      TEXT,
  handle          TEXT,
  -- queued | retry: waiting. sending: the call is out (next_attempt_at is its
  -- lease). ok | skipped | failed: settled. unsure: YouTube never answered, so
  -- the reply may be up; never tried again.
  status          TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'retry', 'sending', 'ok', 'skipped', 'failed', 'unsure')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  error           TEXT,
  -- the creator's reply comment, once YouTube confirms it.
  reply_id        TEXT,
  comment_at      INTEGER,
  created_at      INTEGER NOT NULL,
  sent_at         INTEGER,
  scrubbed_at     INTEGER
);
CREATE INDEX youtube_sends_due ON youtube_sends (status, next_attempt_at);
CREATE INDEX youtube_sends_person ON youtube_sends (offer_id, channel_id);
CREATE INDEX youtube_sends_created ON youtube_sends (created_at);

-- Per-leg poll state, kept apart from offer_legs so that shared table stays
-- as the X leg sees it. The watermark is the newest thread already read.
CREATE TABLE youtube_legs (
  leg_id              INTEGER PRIMARY KEY REFERENCES offer_legs(id) ON DELETE CASCADE,
  last_thread_id      TEXT,
  last_published_at   INTEGER,
  last_polled_at      INTEGER,
  -- videos.list contentDetails, read once: a cross-check on the wording's `short` flag.
  duration_seconds    INTEGER,
  duration_checked_at INTEGER,
  last_error          TEXT
);

-- Units spent per Pacific day (YouTube's quota resets at midnight PT), and replies sent.
CREATE TABLE youtube_quota (
  day     TEXT PRIMARY KEY,
  units   INTEGER NOT NULL DEFAULT 0,
  replies INTEGER NOT NULL DEFAULT 0
);
