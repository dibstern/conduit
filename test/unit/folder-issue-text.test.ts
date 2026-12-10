// Failure modes: a kind loses its message or names the wrong field; "main-taken"
// gains text after "of", where callers append the owning project.
import { expect, it } from "vitest";
import { issueText } from "../../src/lib/frontend/components/project/folder-issue-text.js";

type Issue = Parameters<typeof issueText>[0];

it.each<[Issue, string]>([
	[{ kind: "empty" }, "Add at least one folder."],
	[{ kind: "duplicate", path: "/a" }, "/a is already added."],
	[
		{ kind: "main-taken", path: "/a", slug: "p" },
		"/a is already the main folder of",
	],
	[
		{ kind: "nested", path: "/a/b", parent: "/a" },
		"/a/b is inside /a. Sessions can already edit it.",
	],
	[{ kind: "missing", path: "/a" }, "/a no longer exists."],
	[
		{ kind: "permission-denied", path: "/a" },
		"Permission denied: /a. Check the folder permissions and try again.",
	],
	[{ kind: "not-a-folder", path: "/a" }, "/a isn't a folder."],
	[
		{ kind: "conduit-worktree", path: "/a" },
		"/a belongs to a session worktree and cannot be added to a project.",
	],
	[
		{ kind: "create-exists", path: "/a" },
		"/a already exists. Add it as an existing folder.",
	],
	[
		{ kind: "mkdir-failed", path: "/a", message: "EACCES" },
		"Couldn't create /a: EACCES",
	],
	[
		{ kind: "git-init-failed", path: "/a", message: "no git" },
		"Couldn't initialise git in /a: no git",
	],
	[{ kind: "unknown-project", slug: "p" }, "Project p no longer exists."],
	[
		{ kind: "sessions-running", count: 2 },
		"2 sessions are running. Save when they finish.",
	],
])("describes %o", (issue, text) => {
	expect(issueText(issue)).toBe(text);
});
