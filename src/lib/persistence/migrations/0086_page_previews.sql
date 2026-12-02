-- Page previews, projected from page.previewed: the html_preview row's
-- screenshots and Page Check report. The screenshots live while the event
-- names them, so this row goes when its session does.
CREATE TABLE IF NOT EXISTS page_previews (
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	preview_id TEXT NOT NULL,
	preview TEXT NOT NULL,
	version INTEGER NOT NULL,
	PRIMARY KEY (session_id, preview_id)
);
CREATE INDEX IF NOT EXISTS idx_page_previews_session_version ON page_previews (session_id, version);
