// Published session and project git read back from bare tables holding the columns the reads use.
// The publisher and its probes are session-git.test.ts's. Failure modes pinned here:
// 1. an unknown session, or one with no folders, reads a publication;
// 2. a folder reads its project root's publication instead of its worktree's;
// 3. a shared folder with no publication drops out of the session's folders;
// 4. a malformed publication fails the read instead of reading as absent;
// 5. a missing workspace takes a later folder's path, the wrong reason or canRecreate,
//    or a single folder grows a folders list;
// 6. an owned checkout reached through a symlink reads its target's publication;
// 7. a project read without SQL fails, or invents git for a project with no publication.
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterAll, expect } from "vitest";
import {
	readPublishedSessionGit,
	readPublishedWorkspaceMissing,
	withPublishedProjectGit,
} from "../../../src/lib/persistence/effect/session-git-publication.js";

const ROOT = "/conduit-publication-test";
const app = `${ROOT}/app`;
const lib = `${ROOT}/lib`;
const appWorktree = `${ROOT}/worktrees/app`;

type Publication = { git?: unknown; missing?: unknown };

const store = <A, E>(
	publications: Record<string, Publication | string>,
	read: Effect.Effect<A, E, SqlClient.SqlClient>,
	{
		workspace,
		launches = [],
	}: { workspace?: object; launches?: readonly object[] } = {},
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		yield* sql`CREATE TABLE sessions (id TEXT, project_id TEXT, workspace TEXT,
			launch_started_at INTEGER, launch_ready_at INTEGER)`;
		yield* sql`CREATE TABLE session_git_published (directory TEXT, git TEXT,
			workspace_missing TEXT, version INTEGER)`;
		yield* sql`CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT,
			project_id TEXT, session_id TEXT, type TEXT, data TEXT)`;
		yield* sql`INSERT INTO sessions (id, project_id, workspace) VALUES ('s', 'p',
			${workspace ? JSON.stringify(workspace) : null})`;
		for (const data of launches)
			yield* sql`INSERT INTO events (project_id, session_id, type, data)
				VALUES ('p', 's', 'session.workspace_changed', ${JSON.stringify(data)})`;
		for (const [directory, publication] of Object.entries(publications)) {
			const json = (value: unknown) =>
				value === undefined ? null : JSON.stringify(value);
			yield* typeof publication === "string"
				? sql`INSERT INTO session_git_published VALUES
					(${directory}, ${publication}, ${publication}, 1)`
				: sql`INSERT INTO session_git_published VALUES (${directory},
					${json(publication.git)}, ${json(publication.missing)}, 1)`;
		}
		return yield* read;
	}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })));

const conduitWorkspace = (worktrees: Record<string, string>) => ({
	cause: "launch",
	origin: "conduit",
	worktrees,
});

describe("readPublishedSessionGit", () => {
	it.effect("reads nothing for an unknown session or one with no folders", () =>
		Effect.gen(function* () {
			const published = { [app]: { git: { branch: "main" } } };
			expect(
				yield* store(published, readPublishedSessionGit("unknown", [app])),
			).toBeUndefined();
			expect(
				yield* store(
					published,
					readPublishedWorkspaceMissing("unknown", [app]),
				),
			).toBeUndefined();
			expect(
				yield* store(published, readPublishedSessionGit("s")),
			).toBeUndefined();
			expect(
				yield* store(published, readPublishedWorkspaceMissing("s")),
			).toBeUndefined();
		}),
	);

	it.effect("reads each folder's publication, with the primary's on top", () =>
		Effect.gen(function* () {
			expect(
				yield* store(
					{
						[app]: { git: { branch: "main", dirty: true } },
						[lib]: { git: { branch: "dev" } },
					},
					readPublishedSessionGit("s", [app, lib]),
				),
			).toEqual({
				branch: "main",
				dirty: true,
				folders: [
					{ branch: "main", dirty: true, root: app, label: "app" },
					{ branch: "dev", root: lib, label: "lib" },
				],
			});
			expect(
				yield* store({}, readPublishedSessionGit("s", [app, lib])),
			).toBeUndefined();
			expect(
				yield* store(
					{ [lib]: { git: { branch: "dev" } } },
					readPublishedSessionGit("s", [app, lib]),
				),
			).toEqual({ folders: [{ branch: "dev", root: lib, label: "lib" }] });
		}),
	);

	it.effect(
		"reads a Conduit worktree's publication and keeps shared folders",
		() =>
			Effect.gen(function* () {
				expect(
					yield* store(
						{
							[app]: { git: { branch: "main" } },
							[appWorktree]: { git: { branch: "conduit/one" } },
						},
						readPublishedSessionGit("s", [app, lib]),
						{ workspace: conduitWorkspace({ [app]: appWorktree }) },
					),
				).toEqual({
					branch: "conduit/one",
					folders: [
						{ branch: "conduit/one", root: app, label: "app" },
						{ root: lib, label: "lib", shared: true },
					],
				});
			}),
	);

	it.effect("reads a malformed publication or workspace as absent", () =>
		Effect.gen(function* () {
			expect(
				yield* store({ [app]: "{" }, readPublishedSessionGit("s", [app])),
			).toBeUndefined();
			expect(
				yield* store({ [app]: "{" }, readPublishedWorkspaceMissing("s", [app])),
			).toBeUndefined();
			expect(
				yield* store(
					{ [app]: { git: { branch: "main" } } },
					readPublishedSessionGit("s", [app]),
					{ workspace: { cause: "nope" } },
				),
			).toEqual({
				branch: "main",
				folders: [{ branch: "main", root: app, label: "app" }],
			});
		}),
	);

	describe("through a symlinked owned checkout", () => {
		const dir = mkdtempSync(join(tmpdir(), "publication-"));
		afterAll(() => rmSync(dir, { recursive: true, force: true }));
		mkdirSync(join(dir, "real"));
		const link = join(dir, "link");
		symlinkSync(join(dir, "real"), link);
		const launch = {
			sessionId: "s",
			...conduitWorkspace({ [app]: link }),
			ownership: [
				{ folder: app, path: link, branchName: "conduit/one", head: "abc" },
			],
		};

		it.effect("reads the checkout's own publication, not its target's", () =>
			Effect.gen(function* () {
				const read = (launches: readonly object[]) =>
					store(
						{
							[link]: { git: { branch: "conduit/one" } },
							[realpathSync(join(dir, "real"))]: { git: { branch: "target" } },
						},
						readPublishedSessionGit("s", [app]),
						{ workspace: conduitWorkspace({ [app]: link }), launches },
					);
				expect(yield* read([launch])).toEqual({
					branch: "conduit/one",
					folders: [{ branch: "conduit/one", root: app, label: "app" }],
				});
				expect(yield* read([])).toEqual({
					branch: "target",
					folders: [{ branch: "target", root: app, label: "app" }],
				});
			}),
		);
	});
});

describe("readPublishedWorkspaceMissing", () => {
	it.effect(
		"reads the first missing folder, refused by any that cannot be recreated",
		() =>
			Effect.gen(function* () {
				const first = {
					path: appWorktree,
					branch: "conduit/one",
					canRecreate: true,
				};
				const second = {
					path: `${ROOT}/worktrees/lib`,
					canRecreate: false,
					reason: "not-owned",
				};
				expect(
					yield* store(
						{ [appWorktree]: { missing: first }, [lib]: { missing: second } },
						readPublishedWorkspaceMissing("s", [app, lib]),
						{ workspace: conduitWorkspace({ [app]: appWorktree }) },
					),
				).toEqual({
					path: appWorktree,
					branch: "conduit/one",
					canRecreate: false,
					reason: "not-owned",
					folders: [
						{ folder: app, ...first },
						{ folder: lib, ...second },
					],
				});
			}),
	);

	it.effect("reads one folder's own reason, without a folders list", () =>
		Effect.gen(function* () {
			const missing = {
				path: appWorktree,
				canRecreate: true,
				reason: "branch-missing",
			};
			expect(
				yield* store(
					{ [app]: { missing } },
					readPublishedWorkspaceMissing("s", [app]),
				),
			).toEqual(missing);
			expect(
				yield* store(
					{ [app]: { missing: { path: appWorktree, canRecreate: true } } },
					readPublishedWorkspaceMissing("s", [app]),
				),
			).toStrictEqual({ path: appWorktree, canRecreate: true });
		}),
	);
});

describe("withPublishedProjectGit", () => {
	const dir = mkdtempSync(join(tmpdir(), "project-publication-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const project = (folders: readonly [string, ...string[]]) => ({
		slug: "p",
		title: "P",
		folders,
	});

	it.effect("reads project folders' publications by folder identity", () =>
		Effect.gen(function* () {
			const projects = [
				project([app, lib]),
				project([lib]),
				project([dir]),
				project([`${ROOT}/none`]),
			];
			expect(
				yield* store(
					{
						[app]: { git: { branch: "main" } },
						[lib]: { git: { branch: "dev" } },
						[dir]: { missing: { path: dir, canRecreate: true } },
					},
					withPublishedProjectGit(projects),
				),
			).toEqual([
				{
					...projects[0],
					missing: true,
					git: {
						branch: "main",
						folders: [
							{ branch: "main", root: app, label: "app" },
							{ branch: "dev", root: lib, label: "lib" },
						],
					},
				},
				{
					...projects[1],
					missing: true,
					git: {
						branch: "dev",
						folders: [{ branch: "dev", root: lib, label: "lib" }],
					},
				},
				{ ...projects[2], missing: false },
				{ ...projects[3], missing: true },
			]);
		}),
	);

	it.effect("reads no git without SQL", () =>
		Effect.gen(function* () {
			const projects = [project([app]), project([dir])];
			expect(yield* withPublishedProjectGit(projects)).toEqual([
				{ ...projects[0], missing: true },
				{ ...projects[1], missing: false },
			]);
		}),
	);
});
