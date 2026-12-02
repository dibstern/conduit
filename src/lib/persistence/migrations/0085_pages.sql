-- Published pages, projected from page.published. The blob is not held here:
-- it lives while an event names it, so a reader joins attachment_blobs to tell
-- whether the page is still stored.
CREATE TABLE IF NOT EXISTS pages (
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	page_id TEXT NOT NULL,
	title TEXT NOT NULL,
	page_hash TEXT NOT NULL,
	heights TEXT NOT NULL,
	version INTEGER NOT NULL,
	PRIMARY KEY (session_id, page_id)
);
CREATE INDEX IF NOT EXISTS idx_pages_session_version ON pages (session_id, version);
