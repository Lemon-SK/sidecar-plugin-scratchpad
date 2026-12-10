CREATE TABLE IF NOT EXISTS scratchpad_notes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, content TEXT NOT NULL, color TEXT NOT NULL DEFAULT 'yellow', is_pinned BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE INDEX IF NOT EXISTS scratchpad_notes_user_updated_idx ON scratchpad_notes (user_id, updated_at);
