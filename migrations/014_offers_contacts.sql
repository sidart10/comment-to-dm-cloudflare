-- DM offers across platforms, and one contact record (content-agent issues
-- #33, #34, #57). An offer is the promise for one video: its link, its
-- keywords, every platform's wording and the creator's approval. Each platform
-- delivers it through a leg, one per post: on Instagram an ordinary rule with
-- offer_id set (made from the offer's wording), on X and YouTube a row in
-- offer_legs. Rules with no offer keep working exactly as before.

CREATE TABLE offers (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The video's project id in the content agent, e.g. VID-2026-11-how-ai-learns-four-stages.
  slug                 TEXT NOT NULL,
  label                TEXT NOT NULL,
  link                 TEXT NOT NULL,
  -- JSON array of keywords shared by every platform's leg.
  keywords             TEXT NOT NULL DEFAULT '[]',
  -- JSON: {"instagram": {"opener", "button", "dm", "replies"}, "x": {...}, "youtube": {...}}.
  -- Approved once, before any post exists; attaching a post needs no new OK.
  wording              TEXT NOT NULL DEFAULT '{}',
  -- active | paused | ended. Ended is final.
  status               TEXT NOT NULL DEFAULT 'paused' CHECK (status IN ('active', 'paused', 'ended')),
  -- Why it was paused or ended, when the Worker did it (a broken link, the end date).
  status_note          TEXT,
  ends_at              INTEGER,
  -- The optional email step. Off until the creator turns it on for this offer.
  ask_email            INTEGER NOT NULL DEFAULT 0,
  -- The exact consent wording shown when the email step is on.
  email_prompt         TEXT,
  -- sha256 of the approved content (link, keywords, email step, wording). A difference means the live wording isn't what the creator approved.
  approved_fingerprint TEXT,
  approved_at          INTEGER,
  approved_note        TEXT,
  link_checked_at      INTEGER,
  link_status          TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE UNIQUE INDEX offers_slug_live ON offers (slug) WHERE status != 'ended';

ALTER TABLE rules ADD COLUMN offer_id INTEGER REFERENCES offers(id);
CREATE INDEX rules_offer ON rules (offer_id);

-- X and YouTube legs: which post the offer watches. Wording is the offer's.
CREATE TABLE offer_legs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id   INTEGER NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  platform   TEXT NOT NULL CHECK (platform IN ('x', 'youtube')),
  post_id    TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE (platform, post_id)
);
CREATE INDEX offer_legs_offer ON offer_legs (offer_id);

-- One person on one platform. The same person on two platforms is two
-- contacts until both give the same email, which links them.
CREATE TABLE contacts (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  platform           TEXT NOT NULL CHECK (platform IN ('instagram', 'x', 'youtube')),
  platform_user_id   TEXT NOT NULL,
  handle             TEXT,
  first_name         TEXT,
  first_seen_at      INTEGER NOT NULL,
  last_seen_at       INTEGER NOT NULL,
  -- Said stop: nothing more is sent to them on this platform, for any offer.
  stopped_at         INTEGER,
  email              TEXT,
  email_consent_text TEXT,
  email_consented_at INTEGER,
  email_offer_id     INTEGER,
  -- JSON array of free-text tags.
  tags               TEXT NOT NULL DEFAULT '[]',
  UNIQUE (platform, platform_user_id)
);
CREATE INDEX contacts_email ON contacts (email) WHERE email IS NOT NULL;
CREATE INDEX contacts_seen ON contacts (platform, last_seen_at);

-- What happened, per contact per offer. `ref` is the platform's id for the
-- thing (comment id, tap mid), so a replay never adds a second row.
CREATE TABLE contact_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  offer_id   INTEGER,
  rule_id    INTEGER,
  platform   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('commented', 'sent', 'tapped', 'stopped', 'email_given')),
  ref        TEXT NOT NULL,
  at         INTEGER NOT NULL,
  UNIQUE (platform, kind, ref)
);
CREATE INDEX contact_events_contact ON contact_events (contact_id, at);
CREATE INDEX contact_events_offer ON contact_events (offer_id, kind);

-- For one send per person per offer: earlier sends by the same commenter.
CREATE INDEX IF NOT EXISTS idx_sent_commenter ON sent (commenter_id, rule_id);
