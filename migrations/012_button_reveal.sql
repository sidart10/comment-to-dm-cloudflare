-- Button-first DMs. A rule with button_text sends opener_text with one button;
-- tapping it (a postback) sends dm_text, the link. Null keeps the plain DM.
ALTER TABLE rules ADD COLUMN button_text TEXT;
ALTER TABLE rules ADD COLUMN opener_text TEXT;

-- One row per tap. mid is Instagram's id for the postback, so a redelivered
-- webhook never sends the link twice.
CREATE TABLE taps (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ig_user_id    TEXT NOT NULL,
  rule_id       INTEGER,
  sender_id     TEXT NOT NULL,
  mid           TEXT UNIQUE,
  tapped_at     INTEGER NOT NULL,
  reveal_status TEXT NOT NULL,
  error         TEXT
);
CREATE INDEX taps_rule_sender ON taps (rule_id, sender_id);
