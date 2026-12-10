// readSessionWorktreeOwnershipSnapshot against a bare events table holding the columns it reads.
// Failure modes pinned here:
// 1. a deletion marker loses to the launches, or an older marker beats the latest;
// 2. a marker naming another session or project is read as this session's;
// 3. a malformed marker reads as no ownership, or loses its string discovery paths;
// 4. a launch with no ownership reads as owned, or an owned one as legacy;
// 5. a relaunch moving a path's folder, branch or head is not a conflict;
// 6. a branch rename of an unknown checkout, or one that moves its folder or head, is accepted;
// 7. a malformed event is skipped instead of refusing ownership, or loses to an earlier conflict;
// 8. discovery paths drop a launch's mapped checkouts, or take a non-conduit one's.
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import {
	readSessionWorktreeOwnershipSnapshot,
	recordedOwnershipForFolder,
} from "../../../src/lib/persistence/effect/session-worktree-ownership.js";

type Row = { session?: string; project?: string; type?: string; data: unknown };

const withEvents = (rows: readonly Row[]) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT,
			project_id TEXT, session_id TEXT, type TEXT, data TEXT)`;
		for (const row of rows)
			yield* sql`INSERT INTO events (project_id, session_id, type, data) VALUES (
				${row.project ?? "p"}, ${row.session ?? "s"}, ${row.type ?? "session.workspace_changed"},
				${typeof row.data === "string" ? row.data : JSON.stringify(row.data)})`;
		return yield* readSessionWorktreeOwnershipSnapshot("p", "s");
	}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })));

const owned = (path: string, fields: object = {}) => ({
	folder: "/repo",
	path,
	branchName: "conduit/one",
	head: "abc",
	...fields,
});

const launch = (worktrees: Record<string, string>, ownership?: object[]) => ({
	data: {
		sessionId: "s",
		cause: "launch",
		origin: "conduit",
		worktrees,
		...(ownership ? { ownership } : {}),
	},
});

const rename = (ownership: object[]) => ({
	data: {
		sessionId: "s",
		cause: "branch-rename",
		origin: "conduit",
		worktrees: {},
		ownership,
	},
});

const deleted = (
	worktreeOwnership: unknown,
	{ project = "p", named = "s" }: { project?: string; named?: string } = {},
) => ({
	project,
	type: "session.deleted",
	data: { sessionId: named, worktreeOwnership },
});

describe("readSessionWorktreeOwnershipSnapshot", () => {
	it.effect("reads nothing for a session with no launches", () =>
		Effect.gen(function* () {
			expect(
				yield* withEvents([
					{ ...launch({ "/repo": "/wt" }, [owned("/wt")]), session: "other" },
					{ ...launch({ "/repo": "/wt" }, [owned("/wt")]), project: "other" },
				]),
			).toBeUndefined();
		}),
	);

	it.effect("reads the latest own deletion marker over the launches", () =>
		Effect.gen(function* () {
			const latest = {
				_tag: "Legacy",
				worktrees: { "/repo": "/legacy" },
				discoveryPaths: ["/legacy"],
			};
			expect(
				yield* withEvents([
					launch({ "/repo": "/wt" }, [owned("/wt")]),
					deleted({ _tag: "Owned", ownership: [], discoveryPaths: [] }),
					deleted(latest),
					deleted(
						{ _tag: "Owned", ownership: [], discoveryPaths: ["/foreign"] },
						{ named: "other" },
					),
					deleted(
						{ _tag: "Owned", ownership: [], discoveryPaths: ["/project"] },
						{ project: "other" },
					),
					{ type: "session.deleted", data: { sessionId: "s" } },
				]),
			).toEqual(latest);
		}),
	);

	it.effect("reads a malformed marker as a conflict keeping its paths", () =>
		Effect.gen(function* () {
			expect(
				yield* withEvents([
					deleted({ _tag: "Owned", discoveryPaths: ["/a", 3, "/a", "/b"] }),
				]),
			).toEqual({
				_tag: "Conflict",
				reason: "malformed",
				discoveryPaths: ["/a", "/b"],
			});
			expect(yield* withEvents([deleted("broken")])).toEqual({
				_tag: "Conflict",
				reason: "malformed",
				discoveryPaths: [],
			});
			expect(
				yield* withEvents([deleted({ _tag: "Owned", discoveryPaths: "/a" })]),
			).toEqual({ _tag: "Conflict", reason: "malformed", discoveryPaths: [] });
		}),
	);

	it.effect("reads launches without ownership as legacy worktrees", () =>
		Effect.gen(function* () {
			expect(
				yield* withEvents([
					launch({ "/repo": "/old", "/lib": "/lib-wt" }),
					launch({ "/repo": "/new" }),
					{
						data: {
							sessionId: "s",
							cause: "user",
							origin: "existing",
							worktrees: { "/repo": "/user" },
						},
					},
				]),
			).toEqual({
				_tag: "Legacy",
				worktrees: { "/repo": "/new", "/lib": "/lib-wt" },
				discoveryPaths: ["/old", "/lib-wt", "/new"],
			});
		}),
	);

	it.effect("follows a branch rename, and finds only string checkouts", () =>
		Effect.gen(function* () {
			expect(
				yield* withEvents([
					launch({ "/repo": "/wt", "/lib": 7 as unknown as string }),
				]),
			).toEqual({
				_tag: "Conflict",
				reason: "malformed",
				discoveryPaths: ["/wt"],
			});
			expect(
				yield* withEvents([
					launch({ "/repo": "/wt" }, [
						owned("/wt"),
						owned("/wt2", { folder: "/lib" }),
					]),
					launch({ "/repo": "/wt" }, [owned("/wt")]),
					rename([owned("/wt", { branchName: "conduit/renamed" })]),
				]),
			).toEqual({
				_tag: "Owned",
				ownership: [
					owned("/wt", { branchName: "conduit/renamed" }),
					owned("/wt2", { folder: "/lib" }),
				],
				discoveryPaths: ["/wt"],
			});
		}),
	);

	it.effect(
		"refuses a relaunch that moves a checkout's folder, branch or head",
		() =>
			Effect.gen(function* () {
				for (const change of [
					{ folder: "/lib" },
					{ branchName: "conduit/two" },
					{ head: "def" },
				])
					expect(
						yield* withEvents([
							launch({ "/repo": "/wt" }, [owned("/wt")]),
							launch({ "/repo": "/wt" }, [owned("/wt", change)]),
							rename([owned("/elsewhere")]),
						]),
					).toEqual({
						_tag: "Conflict",
						reason: "launch",
						discoveryPaths: ["/wt"],
					});
			}),
	);

	it.effect(
		"refuses a rename of an unknown checkout or one moving folder or head",
		() =>
			Effect.gen(function* () {
				for (const renamed of [
					owned("/unknown"),
					owned("/wt", { folder: "/lib" }),
					owned("/wt", { head: "def" }),
				])
					expect(
						yield* withEvents([
							launch({ "/repo": "/wt" }, [owned("/wt")]),
							rename([renamed]),
							launch({ "/repo": "/wt" }, [owned("/wt", { head: "zzz" })]),
						]),
					).toEqual({
						_tag: "Conflict",
						reason: "branch-rename",
						discoveryPaths: ["/wt"],
					});
			}),
	);

	it.effect(
		"refuses ownership after a malformed event, over any other conflict",
		() =>
			Effect.gen(function* () {
				expect(
					yield* withEvents([
						launch({ "/repo": "/wt" }, [owned("/wt")]),
						launch({ "/repo": "/wt" }, [owned("/wt", { head: "def" })]),
						{ data: "{not json" },
						launch({ "/repo": "/later" }, [owned("/later")]),
					]),
				).toEqual({
					_tag: "Conflict",
					reason: "malformed",
					discoveryPaths: ["/wt", "/later"],
				});
			}),
	);
});

describe("recordedOwnershipForFolder", () => {
	const ownership = [owned("/wt"), owned("/lib-wt", { folder: "/lib" })];
	const find = (folder: string, directory: string) =>
		recordedOwnershipForFolder(ownership, folder, directory);

	it("finds a folder's checkout by folder, by path or beneath its path", () => {
		expect(find("/lib", "/x")).toBe(ownership[1]);
		expect(find("/docs", "/lib-wt")).toBe(ownership[1]);
		expect(find("/docs", "/lib-wt/docs")).toBe(ownership[1]);
		expect(find("/docs", "/lib-wt2")).toBeUndefined();
	});
});
