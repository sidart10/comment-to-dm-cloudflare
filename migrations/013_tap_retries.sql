-- Reveals that couldn't go out (rate limit, a hold, a transient refusal, no
-- subrequests left) wait as 'retry' and the minute cron tries them again
-- inside the 24-hour window the tap opened.
ALTER TABLE taps ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE taps ADD COLUMN next_attempt_at INTEGER;
CREATE INDEX taps_retry ON taps (reveal_status, next_attempt_at);
