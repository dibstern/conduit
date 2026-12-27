/*
Failure modes, written before implementation:
- A file or diff read is the first lookup after the folder went: it reads the
  gone path, or records no closure and leaves the next send to record another.
- Concurrent lookups each record a closure instead of one.
- A folder that exists but is not a checkout is treated as live.
- A session working in another of its project's own folders closes because
  that folder is not a checkout, though it was never a worktree.
- A Conduit-created worktree still blocks the next message instead of
  continuing in the main folder.
- Closing one folder of a multi-folder session remaps the others too.
- Rename is still offered or allowed after the owned checkout closed.
- The Claude directive is computed before the closure is recorded, or repeated
  after ExitWorktree acknowledges it.
- A missing main folder records a closure instead of failing.
- New worktree reuses the gone path, reopens a merged branch instead of starting
  fresh from the main folder, or deletes an unmerged branch.
- Git's stale registration of the gone path blocks reopening the branch.
- A branch held by another checkout fails as git-failed, or the failed attempt
  leaves a checkout behind so Try again cannot succeed.
- A fork, which inherits its parent's paths but owns none, touches its parent's
  branch.
- A setup failure fails the attempt, or setup runs in the old folder.
- A provider that cannot move a session's folder is offered the request.
- A New worktree asked for mid-turn starts before the turn ends, or the turn's
  end hands a message sent meanwhile to the main folder before the move.
- Stop and switch leaves the request waiting after the turn stopped, or a
  message held through it runs by itself after the move, which no other Stop
  allows.
- A failed attempt keeps its held messages waiting instead of releasing them
  into the main folder.
- A request pending when the daemon dies is lost, or waits until something
  else opens its project.
- An attempt creating when the daemon dies leaves its checkout, stays creating
  with no Try again, or leaves its path taken so Try again cannot use it.
Folders are removed with rm -rf, so git's stale registration remains.
*/
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { Result as Either, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProjectSetupStateSchema } from "../../../src/lib/contracts/project-setup.js";
import { loadDaemonConfigResult } from "../../../src/lib/daemon/config-persistence.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import { OpenCodeAPI } from "../../../src/lib/instance/opencode-api.js";
import { createSdkClient } from "../../../src/lib/instance/sdk-factory.js";
import { SessionInfoSchema } from "../../../src/lib/shared-types.js";
import { launchReady } from "../../helpers/launch-ready.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const gitOverrides = [
	"GIT_DIR",
	"GIT_INDEX_FILE",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
];
const gitEnv = { ...process.env };
for (const key of gitOverrides) delete gitEnv[key];

const git = (directory: string, ...args: string[]) =>
	execFileSync("git", ["-C", directory, ...args], {
		env: gitEnv,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

const commit = (directory: string, message: string) =>
	git(
		directory,
		"-c",
		"user.name=Closure test",
		"-c",
		"user.email=closure@example.test",
		"-c",
		"core.hooksPath=/dev/null",
		"commit",
		"--allow-empty",
		"-m",
		message,
	);

function events(fixture: ProcessHarness, sessionId?: string) {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		const rows = db
			.prepare(
				"SELECT sequence, session_id, type, data FROM events WHERE (? IS NULL OR session_id = ?) AND type IN ('session.workspace_changed', 'input.sent', 'turn.error', 'session.new_worktree_requested', 'session.new_worktree_failed') ORDER BY sequence",
			)
			.all(sessionId ?? null, sessionId ?? null) as {
			sequence: number;
			session_id: string;
			type: string;
			data: string;
		}[];
		return rows.map(({ data, ...row }) => ({
			...row,
			data: JSON.parse(data) as Record<string, unknown>,
		}));
	} finally {
		db.close();
	}
}

/** The session's queued inputs, oldest first. */
function queued(fixture: ProcessHarness, sessionId: string) {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		return (
			db
				.prepare(
					"SELECT input_id AS inputId FROM pending_inputs WHERE session_id = ? AND state = 'queued' ORDER BY admitted_at, rowid",
				)
				.all(sessionId) as { inputId: string }[]
		).map(({ inputId }) => inputId);
	} finally {
		db.close();
	}
}

/** Whether the New worktree's move, its failure, or the input's handoff came first, in store order. */
const handoffOrder = (
	fixture: ProcessHarness,
	sessionId: string,
	inputId: string,
) =>
	events(fixture, sessionId).flatMap(({ type, data }) =>
		(type === "session.workspace_changed" &&
			data["cause"] === "new-worktree") ||
		type === "session.new_worktree_failed" ||
		(type === "input.sent" && data["inputId"] === inputId)
			? [type]
			: [],
	);

const closures = (fixture: ProcessHarness, sessionId: string) =>
	events(fixture, sessionId).filter(
		({ type, data }) =>
			type === "session.workspace_changed" && data["cause"] === "missing",
	);

function shellRows(
	browser: Awaited<ReturnType<ProcessHarness["connect"]>>,
	sessionId: string,
	cursor = 0,
) {
	return browser.frames.slice(cursor).flatMap(({ message }) => {
		if (message["type"] !== "shell" || message["_tag"] !== "upsert") return [];
		const row = Schema.decodeUnknownSync(SessionInfoSchema)(message["item"]);
		return row.id === sessionId ? [row] : [];
	});
}

const lastPrompt = (fixture: ProcessHarness) =>
	fixture
		.claudeOptions()
		.filter(({ prompt }) => prompt !== undefined)
		.at(-1);

describe("Worktree Closure through the built daemon", () => {
	let harness: ProcessHarness | undefined;
	let scenario = "setup";
	let evidence: Record<string, unknown> = {};

	async function start(
		name: string,
		options: Parameters<typeof ProcessHarness.create>[0] = {},
		project: "repository" | "linked worktree" = "repository",
	) {
		scenario = name;
		evidence = {};
		for (const key of gitOverrides) vi.stubEnv(key, undefined);
		const fixture = ProcessHarness.create(options);
		harness = fixture;
		if (project === "repository") {
			git(fixture.projectDir, "init", "-b", "main");
			commit(fixture.projectDir, "Initial commit");
		} else {
			// The project's own `.git` is then a file above every nested worktree.
			const origin = join(fixture.root, "origin");
			mkdirSync(origin);
			git(origin, "init", "-b", "main");
			commit(origin, "Initial commit");
			git(origin, "worktree", "add", "-b", "project", fixture.projectDir);
		}
		const worktree = join(
			fixture.projectDir,
			".claude",
			"worktrees",
			"contract",
		);
		git(
			fixture.projectDir,
			"worktree",
			"add",
			"-b",
			"feature/worktree",
			worktree,
		);
		await fixture.restart({ startupTimeoutMs: 30_000 });
		const socket = join(fixture.configDir, "relay.sock");
		const row = async (sessionId: string) =>
			(
				await sendRpcRequest(socket, {
					_tag: "ListDaemonSessions",
					projectSlug: "process-test",
					scope: "process-test",
				})
			).sessions.find(({ id }) => id === sessionId);
		return {
			fixture,
			main: realpathSync(fixture.projectDir),
			worktree: realpathSync(worktree),
			socket,
			row,
		};
	}

	afterEach(async ({ task }) => {
		if (!harness) return;
		const fixture = harness;
		try {
			evidence["events"] = existsSync(fixture.daemonStorePath())
				? events(fixture)
				: [];
			evidence["queries"] = fixture.claudeOptions();
			evidence["errors"] =
				task.result?.errors?.map(({ message }) => message) ?? [];
			if (task.result?.errors?.length) evidence["logs"] = fixture.logTail;
		} finally {
			try {
				await fixture.dispose();
				fixture.assertNoRunners();
			} finally {
				mkdirSync("test-results", { recursive: true });
				writeFileSync(
					`test-results/c1sda-3-${scenario}.json`,
					`${JSON.stringify(evidence, null, 2).replaceAll(fixture.root, "<root>")}\n`,
				);
				harness = undefined;
				vi.unstubAllEnvs();
			}
		}
	});

	it.each([
		"claude",
		"opencode",
	] as const)("continues a %s session in the main folder once its worktree folder is deleted", async (provider) => {
		const { fixture, main, worktree, socket, row } = await start(
			`deleted-${provider}`,
			{ managedOpenCode: provider === "opencode" },
		);
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"Deleted worktree",
			provider === "opencode" ? "managed-test" : undefined,
			provider,
		);
		let native: OpenCodeAPI | undefined;
		if (provider === "claude") {
			await sendRpcRequest(socket, {
				_tag: "MoveSessionWorkspace",
				sessionId,
				path: worktree,
			});
			await browser.send(sessionId, "Before removal.");
			expect(lastPrompt(fixture)?.options["cwd"]).toBe(worktree);
		} else {
			// The first turn creates the native session the move names.
			await browser.send(sessionId, "Before move.");
			await sendRpcRequest(socket, {
				_tag: "OpenCodeUseWorktree",
				instanceId: "managed-test",
				providerSessionId: sessionId,
				path: worktree,
			});
			const instance = Either.getOrThrowWith(
				loadDaemonConfigResult(fixture.configDir),
				(error) => error,
			)?.instances?.find(({ id }) => id === "managed-test");
			if (!instance?.port) throw new Error("Fake OpenCode instance is missing");
			const baseUrl = `http://127.0.0.1:${instance.port}`;
			const { client, authHeaders } = createSdkClient({
				baseUrl,
				auth: {
					username: instance.env?.["OPENCODE_SERVER_USERNAME"] ?? "opencode",
					password: instance.env?.["OPENCODE_SERVER_PASSWORD"] ?? "",
				},
			});
			native = new OpenCodeAPI({ sdk: client, baseUrl, authHeaders });
			const moved = await client.experimental.controlPlane.moveSession({
				sessionID: sessionId,
				destination: { directory: worktree },
				moveChanges: false,
			});
			expect(moved.error).toBeUndefined();
		}
		rmSync(worktree, { recursive: true, force: true });
		expect(git(main, "worktree", "list", "--porcelain")).toContain(worktree);
		// Listing reads no disk presence, so it records nothing.
		await row(sessionId);
		expect(closures(fixture, sessionId)).toEqual([]);
		const cursor = browser.frames.length;
		if (provider === "claude") {
			await browser.send(sessionId, "After removal.");
			expect(lastPrompt(fixture)).toMatchObject({
				prompt: "After removal.",
				options: { cwd: main },
			});
		} else {
			const before = fixture.opencodeRequests().length;
			const inputId = randomUUID();
			await sendRpcRequest(socket, {
				_tag: "input.submit",
				sessionId,
				inputId,
				delivery: "queue",
				text: "After removal.",
			});
			await browser.waitForTurnEnd(sessionId, cursor, undefined, inputId);
			const request = fixture
				.opencodeRequests()
				.slice(before)
				.filter(({ url }) =>
					url.startsWith(`/session/${sessionId}/prompt_async`),
				)
				.at(-1);
			const directory =
				request &&
				(new URL(request.url, "http://opencode.test").searchParams.get(
					"directory",
				) ??
					request.directory);
			expect(directory && decodeURIComponent(directory)).toBe(main);
			expect((await native?.session.get(sessionId))?.directory).toBe(main);
		}
		await browser.waitFor(
			(message) =>
				message["type"] === "shell" &&
				message["_tag"] === "upsert" &&
				(message["item"] as { id?: string; worktreeMarkers?: unknown[] }).id ===
					sessionId &&
				(message["item"] as { worktreeMarkers?: unknown[] }).worktreeMarkers
					?.length === 1,
			cursor,
		);
		expect(shellRows(browser, sessionId, cursor)).toContainEqual(
			expect.objectContaining({
				workspace: { cause: "missing", origin: "existing", worktrees: {} },
				worktreeMarkers: [
					{ kind: "closed", at: expect.any(Number), folders: [main] },
				],
			}),
		);
		expect(closures(fixture, sessionId)).toHaveLength(1);
		expect(await row(sessionId)).toMatchObject({
			workspace: { cause: "missing", origin: "existing", worktrees: {} },
			git: { branch: "main" },
		});
		evidence["closedRows"] = shellRows(browser, sessionId, cursor);
		if (provider === "claude") {
			await browser.send(sessionId, "Still in main.");
			expect(closures(fixture, sessionId)).toHaveLength(1);
		}
	});

	it.each([
		"file",
		"diff",
	] as const)("records one closure when a %s read is the first lookup", async (read) => {
		// Conduit lists files through the project's OpenCode instance.
		const { fixture, main, worktree, socket } = await start(
			`first-${read}`,
			read === "file"
				? { managedOpenCode: true, managedOpenCodeId: "opencode" }
				: {},
		);
		writeFileSync(join(main, "main-only.txt"), "main\n");
		const browser = await fixture.connect();
		const sessionId = await browser.createSession("Read after removal");
		await sendRpcRequest(socket, {
			_tag: "MoveSessionWorkspace",
			sessionId,
			path: worktree,
		});
		rmSync(worktree, { recursive: true, force: true });
		const lookup = () =>
			read === "file"
				? sendRpcRequest(socket, { _tag: "GetFileList", sessionId })
				: sendRpcRequest(socket, {
						_tag: "SessionDiffList",
						sessionId,
						scope: { kind: "unstaged" },
					});
		const results = await Promise.all([lookup(), lookup()]);
		evidence["reads"] = results;
		if (read === "file")
			expect(
				results.flatMap((result) =>
					"entries" in result ? result.entries.map(({ name }) => name) : [],
				),
			).toContain("main-only.txt");
		const [closure] = closures(fixture, sessionId);
		expect(closures(fixture, sessionId)).toHaveLength(1);
		expect(closure?.data).toEqual({
			sessionId,
			path: main,
			cause: "missing",
			origin: "existing",
			worktrees: {},
		});
		await browser.send(sessionId, "After the read.");
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "After the read.",
			options: { cwd: main },
		});
		expect(closures(fixture, sessionId)).toHaveLength(1);
	});

	it.each([
		"repository",
		"linked worktree",
	] as const)("treats a folder that is present but not a checkout as closed when the project is a %s", async (project) => {
		const { fixture, main, worktree, socket } = await start(
			`not-a-checkout-${project.replace(" ", "-")}`,
			{},
			project,
		);
		const browser = await fixture.connect();
		const sessionId = await browser.createSession("Not a checkout");
		await sendRpcRequest(socket, {
			_tag: "MoveSessionWorkspace",
			sessionId,
			path: worktree,
		});
		rmSync(worktree, { recursive: true, force: true });
		mkdirSync(worktree, { recursive: true });
		writeFileSync(join(worktree, "leftover.txt"), "not a checkout\n");
		await browser.send(sessionId, "After replacement.");
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "After replacement.",
			options: { cwd: main },
		});
		expect(closures(fixture, sessionId)).toHaveLength(1);
	});

	it("keeps a session started in another of its project's folders there, though that folder is not a checkout", async () => {
		const { fixture, socket } = await start("own-plain-folder");
		const notes = join(fixture.root, "notes");
		mkdirSync(notes);
		await sendRpcRequest(socket, {
			_tag: "SaveProject",
			slug: "process-test",
			folders: [fixture.projectDir, notes],
		});
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"Own plain folder",
			undefined,
			"claude",
			{ draftId: randomUUID(), worktreePath: notes },
		);
		await browser.send(sessionId, "In the notes folder.");
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "In the notes folder.",
			options: { cwd: notes },
		});
		expect(closures(fixture, sessionId)).toHaveLength(0);
	});

	it("records the closure before the sticky Claude directive and acknowledges ExitWorktree", async () => {
		const { fixture, main, worktree, row } = await start("sticky-claude", {
			claudeReplay: {
				turns: [
					"enter-worktree-turn",
					"exit-worktree-keep-turn",
					"pong-thinking-text-turn",
				],
				followWorkspaceDirectives: true,
			},
		});
		const browser = await fixture.connect();
		const sessionId = await browser.createSession("Deleted sticky worktree");
		await browser.send(sessionId, "Enter a worktree.");
		expect((await row(sessionId))?.workspace?.worktrees).toEqual({
			[main]: worktree,
		});
		rmSync(worktree, { recursive: true, force: true });
		await browser.send(sessionId, "Continue after removal.");
		const directive =
			'[Conduit workspace move] Call ExitWorktree with action "keep" before continuing.';
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: `${directive}\nContinue after removal.`,
			options: { cwd: main },
		});
		const facts = events(fixture, sessionId);
		const [closure] = closures(fixture, sessionId);
		expect(closure?.data).toEqual({
			sessionId,
			path: main,
			cause: "missing",
			origin: "existing",
			worktrees: {},
		});
		const sent = facts.find(
			({ type, data }) =>
				type === "input.sent" &&
				data["workspaceMoveSequence"] === closure?.sequence,
		);
		expect(sent?.sequence).toBeGreaterThan(closure?.sequence ?? Infinity);
		expect(
			facts.filter(({ type }) => type === "session.workspace_changed").at(-1)
				?.data["cause"],
		).toBe("agent");
		const settled = await row(sessionId);
		expect(settled?.workspaceMismatch).toBeUndefined();
		expect(settled?.workspace ?? null).toBeNull();
		await browser.send(sessionId, "After acknowledgement.");
		expect(lastPrompt(fixture)?.prompt).toBe("After acknowledgement.");
		expect(closures(fixture, sessionId)).toHaveLength(1);
	});

	it.each([
		["claude", false],
		["claude", true],
		["opencode", false],
		["opencode", true],
	] as const)("keeps the missing-main error for %s with recordedWorktree=%s without recording a closure", async (provider, recordedWorktree) => {
		const { fixture, main, worktree, socket } = await start(
			`missing-main-${provider}-${recordedWorktree}`,
			{ managedOpenCode: provider === "opencode" },
		);
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"Missing main",
			provider === "opencode" ? "managed-test" : undefined,
			provider,
		);
		if (recordedWorktree)
			await sendRpcRequest(
				socket,
				provider === "claude"
					? { _tag: "MoveSessionWorkspace", sessionId, path: worktree }
					: {
							_tag: "OpenCodeUseWorktree",
							instanceId: "managed-test",
							providerSessionId: sessionId,
							path: worktree,
						},
			);
		const before = events(fixture, sessionId).filter(
			({ type }) => type === "session.workspace_changed",
		);
		rmSync(main, { recursive: true, force: true });
		await expect(browser.send(sessionId, "Cannot launch.")).rejects.toThrow(
			`Main project folder does not exist: ${main}`,
		);
		expect(
			events(fixture, sessionId).filter(({ type }) => type === "turn.error"),
		).toEqual([]);
		expect(
			events(fixture, sessionId).filter(
				({ type }) => type === "session.workspace_changed",
			),
		).toEqual(before);
		expect(
			fixture.claudeOptions().filter(({ prompt }) => prompt !== undefined),
		).toEqual([]);
		expect(
			fixture
				.opencodeRequests()
				.filter(({ url }) => url.includes("/prompt_async")),
		).toEqual([]);
	});

	it("continues a Conduit-created worktree's session in the main folder and stops offering rename", async () => {
		const { fixture, main, socket, row } = await start("owned");
		const browser = await fixture.connect();
		const { sessionId } = await sendRpcRequest(socket, {
			_tag: "CreateSession",
			projectSlug: "process-test",
			originId: "worktree-closure-test",
			providerId: "claude",
			permissionMode: "ask",
			model: { providerId: "claude", modelId: "sonnet" },
			title: "Deleted owned worktree",
			newWorktree: true,
		});
		const session = await launchReady(socket, "process-test", sessionId);
		expect(session).toMatchObject({
			workspace: { origin: "conduit" },
			canRenameBranch: true,
		});
		const directory = session.workspace?.worktrees[main];
		if (!directory) throw new Error("Owned checkout was not recorded");
		const branch = git(directory, "branch", "--show-current");
		rmSync(directory, { recursive: true, force: true });
		await browser.send(sessionId, "Continue in main.");
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "Continue in main.",
			options: { cwd: main },
		});
		expect(closures(fixture, sessionId).map(({ data }) => data)).toEqual([
			{
				sessionId,
				path: main,
				cause: "missing",
				origin: "conduit",
				worktrees: {},
			},
		]);
		const closed = await row(sessionId);
		evidence["closedRow"] = closed;
		expect(closed?.workspace).toEqual({
			cause: "missing",
			origin: "conduit",
			worktrees: {},
		});
		expect(closed?.canRenameBranch).not.toBe(true);
		await expect(
			sendRpcRequest(socket, {
				_tag: "RenameSessionBranch",
				projectSlug: "process-test",
				sessionId,
				branchName: "renamed-after-closure",
			}),
		).rejects.toThrow();
		// The branch is kept: closure removes nothing.
		expect(
			git(main, "branch", "--list", "--format=%(refname:short)", branch),
		).toBe(branch);
		expect(git(main, "branch", "--list", "renamed-after-closure")).toBe("");
	});

	/** A Conduit-created worktree session, launched with `setupScript`, whose checkout was deleted after `before` ran in it. */
	async function closedOwned(
		name: string,
		{
			before = () => {},
			setupScript,
			options,
		}: {
			before?: (directory: string) => void;
			setupScript?: string;
			options?: Parameters<typeof ProcessHarness.create>[0];
		} = {},
	) {
		const started = await start(name, options);
		const { fixture, main, socket } = started;
		const browser = await fixture.connect();
		if (setupScript)
			await sendRpcRequest(socket, {
				_tag: "SaveProject",
				slug: "process-test",
				folders: [fixture.projectDir],
				setupScript,
			});
		const { sessionId } = await sendRpcRequest(socket, {
			_tag: "CreateSession",
			projectSlug: "process-test",
			originId: "worktree-closure-test",
			providerId: "claude",
			permissionMode: "ask",
			model: { providerId: "claude", modelId: "sonnet" },
			title: name,
			newWorktree: true,
		});
		const session = await launchReady(socket, "process-test", sessionId);
		const directory = session.workspace?.worktrees[main];
		if (!directory) throw new Error("Owned checkout was not recorded");
		const branch = git(directory, "branch", "--show-current");
		before(directory);
		rmSync(directory, { recursive: true, force: true });
		await browser.send(sessionId, "Continue in main.");
		expect(closures(fixture, sessionId)).toHaveLength(1);
		return { ...started, browser, sessionId, directory, branch };
	}

	const requestNewWorktree = (socket: string, sessionId: string) =>
		sendRpcRequest(socket, {
			_tag: "RequestNewWorktree",
			projectSlug: "process-test",
			sessionId,
		});

	type Closed = Pick<Awaited<ReturnType<typeof start>>, "socket" | "row"> & {
		browser: Awaited<ReturnType<ProcessHarness["connect"]>>;
	};

	/** Asks for a New worktree and returns the session's row once the request has moved it, or failed. */
	async function settledNewWorktree(
		closed: Closed,
		sessionId: string,
		end: "moved" | "failed",
	) {
		const cursor = closed.browser.frames.length;
		await requestNewWorktree(closed.socket, sessionId);
		return newWorktreeEnded(closed, sessionId, end, cursor);
	}

	/** The session's row once a frame after `cursor` shows its New worktree moved it, or failed. */
	async function newWorktreeEnded(
		{ browser, row }: Closed,
		sessionId: string,
		end: "moved" | "failed",
		cursor: number,
	) {
		await browser.waitFor((message) => {
			if (message["type"] !== "shell" || message["_tag"] !== "upsert")
				return false;
			const { id, newWorktree, workspace } = Schema.decodeUnknownSync(
				SessionInfoSchema,
			)(message["item"]);
			return (
				id === sessionId &&
				(end === "failed"
					? newWorktree?.state === "failed"
					: newWorktree === undefined && workspace?.cause === "new-worktree")
			);
		}, cursor);
		return row(sessionId);
	}

	const newWorktreeEvents = (fixture: ProcessHarness, sessionId: string) =>
		events(fixture, sessionId)
			.filter(({ type }) => type.startsWith("session.new_worktree_"))
			.map(({ type, data }) => ({ type, data }));

	it("deletes a closed session's merged branch and starts it afresh at a new path, where setup runs", async () => {
		const {
			fixture,
			main,
			socket,
			row,
			browser,
			sessionId,
			directory,
			branch,
		} = await closedOwned("new-worktree-merged", {
			setupScript: "touch setup-ran; exit 1",
		});
		commit(main, "Main moves on");
		const head = git(main, "rev-parse", "HEAD");
		expect((await row(sessionId))?.newWorktree).toEqual({
			state: "open",
			folders: [main],
		});
		const cursor = browser.frames.length;
		const moved = await settledNewWorktree(
			{ browser, socket, row },
			sessionId,
			"moved",
		);
		evidence["movedRow"] = moved;
		const path = `${directory}-2`;
		expect(moved).toMatchObject({
			workspace: {
				cause: "new-worktree",
				origin: "conduit",
				worktrees: { [main]: path },
			},
			worktreeMarkers: [
				{ kind: "closed", folders: [main] },
				{ kind: "new-worktree", branch },
			],
			canRenameBranch: true,
		});
		expect(moved?.newWorktree).toBeUndefined();
		// The merged branch was deleted, so its name was created again from main's tip.
		expect(git(path, "branch", "--show-current")).toBe(branch);
		expect(
			git(main, "reflog", "show", "--format=%H", `refs/heads/${branch}`),
		).toBe(head);
		await browser.waitFor((message) => {
			const parts: unknown = message["parts"];
			return (
				message["type"] === "transcript_message" &&
				message["sessionId"] === sessionId &&
				Array.isArray(parts) &&
				parts.some(
					(part: { type?: string; setup?: { status?: string } }) =>
						part.type === "setup" && part.setup?.status === "failed",
				)
			);
		}, cursor);
		expect(existsSync(join(path, "setup-ran"))).toBe(true);
		// The launch's setup notice keeps its own run; the new worktree's has another.
		expect(
			(await browser.history(sessionId))
				.flatMap(({ parts }) => parts ?? [])
				.filter(({ type }) => type === "setup")
				.map(
					({ setup }) =>
						Schema.decodeUnknownSync(ProjectSetupStateSchema)(setup).status,
				),
		).toEqual(["failed", "failed"]);
		// The failed setup leaves the session usable in its new worktree.
		await browser.send(sessionId, "In the new worktree.");
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "In the new worktree.",
			options: { cwd: path },
		});
	});

	it("reopens a closed session's unmerged branch with its commits at a new path", async () => {
		const closed = await closedOwned("new-worktree-unmerged", {
			before: (directory) => commit(directory, "Unmerged work"),
		});
		const { main, sessionId, directory, branch } = closed;
		const moved = await settledNewWorktree(closed, sessionId, "moved");
		evidence["movedRow"] = moved;
		const path = `${directory}-2`;
		expect(moved?.workspace).toEqual({
			cause: "new-worktree",
			origin: "conduit",
			worktrees: { [main]: path },
		});
		expect(git(path, "branch", "--show-current")).toBe(branch);
		expect(git(path, "log", "-1", "--format=%s")).toBe("Unmerged work");
		expect(git(main, "worktree", "list", "--porcelain")).not.toContain(
			`worktree ${directory}\n`,
		);
	});

	it("fails with branch-in-use while the main folder holds the branch, and Try again succeeds once it is free", async () => {
		const closed = await closedOwned("new-worktree-branch-in-use", {
			before: (directory) => commit(directory, "Unmerged work"),
		});
		const { fixture, main, sessionId, directory, branch } = closed;
		git(main, "worktree", "prune");
		git(main, "checkout", branch);
		const failed = await settledNewWorktree(closed, sessionId, "failed");
		evidence["failedRow"] = failed;
		const reason = { kind: "branch-in-use", branch, path: main };
		expect(failed?.newWorktree).toEqual({
			state: "failed",
			folders: [main],
			reason,
		});
		expect(failed?.workspace).toEqual({
			cause: "missing",
			origin: "conduit",
			worktrees: {},
		});
		expect(existsSync(`${directory}-2`)).toBe(false);
		git(main, "checkout", "main");
		const moved = await settledNewWorktree(closed, sessionId, "moved");
		evidence["movedRow"] = moved;
		expect(moved?.workspace?.worktrees).toEqual({ [main]: `${directory}-2` });
		expect(git(`${directory}-2`, "log", "-1", "--format=%s")).toBe(
			"Unmerged work",
		);
		expect(newWorktreeEvents(fixture, sessionId)).toEqual([
			{ type: "session.new_worktree_requested", data: { sessionId } },
			{ type: "session.new_worktree_failed", data: { sessionId, reason } },
			{ type: "session.new_worktree_requested", data: { sessionId } },
		]);
	});

	/** Submits `text` and returns its input id once the inbox admitted it, without waiting for its turn. */
	async function admit(socket: string, sessionId: string, text: string) {
		const inputId = randomUUID();
		await sendRpcRequest(socket, {
			_tag: "input.submit",
			sessionId,
			inputId,
			delivery: "queue",
			text,
		});
		return inputId;
	}

	/** Starts a turn that runs until the returned release is awaited; needs `restartProof`. */
	async function heldTurn(
		{ fixture, browser }: Closed & { fixture: ProcessHarness },
		sessionId: string,
	) {
		const turn = browser.send(sessionId, "local-work-turn");
		turn.catch(() => {});
		await fixture.waitForMark(
			(mark) =>
				mark.kind === "pre-assistant-held" && mark.prompt === "local-work-turn",
		);
		return async () => {
			writeFileSync(join(fixture.root, "release-local-work"), "release\n");
			await turn;
		};
	}

	it("starts a New worktree asked for mid-turn once the turn ends, and runs a message sent meanwhile in it", async () => {
		const closed = await closedOwned("new-worktree-after-turn", {
			options: { restartProof: true },
		});
		const { fixture, socket, row, browser, sessionId, directory } = closed;
		const release = await heldTurn(closed, sessionId);
		await requestNewWorktree(socket, sessionId);
		const held = await admit(socket, sessionId, "In the new worktree.");
		expect((await row(sessionId))?.newWorktree?.state).toBe("pending");
		expect(queued(fixture, sessionId)).toEqual([held]);
		const cursor = browser.frames.length;
		await release();
		await browser.waitForTurnEnd(sessionId, cursor, undefined, held);
		evidence["heldPrompt"] = lastPrompt(fixture);
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "In the new worktree.",
			options: { cwd: `${directory}-2` },
		});
		expect(handoffOrder(fixture, sessionId, held)).toEqual([
			"session.workspace_changed",
			"input.sent",
		]);
	});

	// The divider's Stop and switch is a plain CancelSession.
	it("starts a New worktree once Stop and switch stops the turn, and leaves a message held through it for Send now, as any Stop does", async () => {
		const closed = await closedOwned("new-worktree-stop-and-switch");
		const { fixture, main, socket, row, browser, sessionId, directory } =
			closed;
		const stall = "stall-before-switch";
		const stalled = browser.send(sessionId, stall).catch(() => undefined);
		await fixture.waitForMark(
			(mark) => mark.kind === "enqueue" && mark.prompt === stall,
		);
		await requestNewWorktree(socket, sessionId);
		const held = await admit(socket, sessionId, "Held through the switch.");
		expect((await row(sessionId))?.newWorktree?.state).toBe("pending");
		const cursor = browser.frames.length;
		await sendRpcRequest(socket, {
			_tag: "CancelSession",
			sessionId,
			commandId: randomUUID(),
		});
		await stalled;
		const path = `${directory}-2`;
		const moved = await newWorktreeEnded(closed, sessionId, "moved", cursor);
		evidence["movedRow"] = moved;
		expect(moved?.workspace?.worktrees).toEqual({ [main]: path });
		// As after any Stop, a message queued before it waits for Send now.
		expect(queued(fixture, sessionId)).toEqual([held]);
		const sendCursor = browser.frames.length;
		await browser.sendNow(sessionId, held);
		await browser.waitForTurnEnd(sessionId, sendCursor, undefined, held);
		evidence["heldPrompt"] = lastPrompt(fixture);
		// A context handoff carrying the stopped turn comes ahead of it.
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: expect.stringMatching(/Held through the switch\.$/),
			options: { cwd: path },
		});
		expect(handoffOrder(fixture, sessionId, held)).toEqual([
			"session.workspace_changed",
			"input.sent",
		]);
	});

	it("releases a message held for a New worktree into the main folder when the attempt fails", async () => {
		const closed = await closedOwned("new-worktree-failed-release", {
			before: (directory) => commit(directory, "Unmerged work"),
			options: { restartProof: true },
		});
		const { fixture, main, socket, browser, sessionId, branch } = closed;
		git(main, "worktree", "prune");
		git(main, "checkout", branch);
		const release = await heldTurn(closed, sessionId);
		await requestNewWorktree(socket, sessionId);
		const held = await admit(socket, sessionId, "Back in the main folder.");
		const cursor = browser.frames.length;
		await release();
		const failed = await newWorktreeEnded(closed, sessionId, "failed", cursor);
		evidence["failedRow"] = failed;
		expect(failed?.newWorktree?.reason).toEqual({
			kind: "branch-in-use",
			branch,
			path: main,
		});
		await browser.waitForTurnEnd(sessionId, cursor, undefined, held);
		evidence["heldPrompt"] = lastPrompt(fixture);
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "Back in the main folder.",
			options: { cwd: main },
		});
		expect(handoffOrder(fixture, sessionId, held)).toEqual([
			"session.new_worktree_failed",
			"input.sent",
		]);
	});

	it("keeps a closed checkout's branch when its path is taken again, and reopens it once the path is free", async () => {
		const closed = await closedOwned("new-worktree-path-taken", {
			before: (directory) => commit(directory, "Unmerged work"),
		});
		const { main, sessionId, directory, branch } = closed;
		mkdirSync(directory);
		writeFileSync(join(directory, "notes.txt"), "Not a checkout.");
		const failed = await settledNewWorktree(closed, sessionId, "failed");
		evidence["failedRow"] = failed;
		// The old checkout's registration still holds its branch, and what sits at its path is the user's.
		expect(failed?.newWorktree?.reason).toEqual({
			kind: "branch-in-use",
			branch,
			path: directory,
		});
		expect(existsSync(join(directory, "notes.txt"))).toBe(true);
		expect(existsSync(`${directory}-2`)).toBe(false);
		rmSync(directory, { recursive: true, force: true });
		const moved = await settledNewWorktree(closed, sessionId, "moved");
		evidence["movedRow"] = moved;
		expect(moved?.workspace?.worktrees).toEqual({ [main]: `${directory}-2` });
		expect(git(`${directory}-2`, "branch", "--show-current")).toBe(branch);
		expect(git(`${directory}-2`, "log", "-1", "--format=%s")).toBe(
			"Unmerged work",
		);
	});

	it("gives a fork a fresh branch of its own and leaves its parent's branch alone", async () => {
		const { fixture, main, socket, row } = await start("new-worktree-fork");
		const browser = await fixture.connect();
		const { sessionId: parent } = await sendRpcRequest(socket, {
			_tag: "CreateSession",
			projectSlug: "process-test",
			originId: "worktree-closure-test",
			providerId: "claude",
			permissionMode: "ask",
			model: { providerId: "claude", modelId: "sonnet" },
			title: "Parent",
			newWorktree: true,
		});
		const session = await launchReady(socket, "process-test", parent);
		const directory = session.workspace?.worktrees[main];
		if (!directory) throw new Error("Owned checkout was not recorded");
		const parentBranch = git(directory, "branch", "--show-current");
		await browser.send(parent, "Parent work.");
		const fork = await sendRpcRequest(socket, {
			_tag: "ForkSession",
			originId: browser.originId,
			sessionId: parent,
		});
		const parentTip = git(main, "rev-parse", `refs/heads/${parentBranch}`);
		rmSync(directory, { recursive: true, force: true });
		await browser.send(fork.sessionId, "Continue the fork.");
		expect(closures(fixture, fork.sessionId)).toHaveLength(1);
		const moved = await settledNewWorktree(
			{ browser, socket, row },
			fork.sessionId,
			"moved",
		);
		evidence["movedRow"] = moved;
		expect(moved?.workspace?.cause).toBe("new-worktree");
		const path = moved?.workspace?.worktrees[main];
		if (!path) throw new Error("The fork did not move to a new worktree");
		expect(path).not.toBe(directory);
		expect(path).toContain(fork.sessionId);
		expect(git(path, "branch", "--show-current")).not.toBe(parentBranch);
		expect(git(main, "rev-parse", `refs/heads/${parentBranch}`)).toBe(
			parentTip,
		);
	});

	it("refuses New worktree for an OpenCode session", async () => {
		const { fixture, socket, row } = await start("new-worktree-opencode", {
			managedOpenCode: true,
		});
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"OpenCode New worktree",
			"managed-test",
			"opencode",
		);
		await expect(requestNewWorktree(socket, sessionId)).rejects.toThrow(
			/New worktree/,
		);
		expect(newWorktreeEvents(fixture, sessionId)).toEqual([]);
		expect((await row(sessionId))?.newWorktree).toBeUndefined();
	});

	/** The session's stored New worktree and workspace, read without asking the daemon. */
	function storedSession(fixture: ProcessHarness, sessionId: string) {
		const db = new Database(fixture.daemonStorePath(), { readonly: true });
		try {
			const row = db
				.prepare("SELECT new_worktree, workspace FROM sessions WHERE id = ?")
				.get(sessionId) as
				| { new_worktree: string | null; workspace: string | null }
				| undefined;
			return {
				newWorktree: row?.new_worktree ? JSON.parse(row.new_worktree) : null,
				workspace: row?.workspace ? JSON.parse(row.workspace) : null,
			};
		} finally {
			db.close();
		}
	}

	/**
	 * A closed session whose New worktree a SIGKILL stops while git holds: at its first git call
	 * ("any"), or once `git worktree add` has made the checkout ("add"). The daemon restarts
	 * without the shim.
	 */
	async function killedNewWorktree(name: string, hold: "any" | "add") {
		const closed = await closedOwned(name);
		const { fixture, socket, sessionId, directory } = closed;
		const shim = join(fixture.root, "git-shim");
		const block = join(shim, "block");
		const reached = join(shim, "reached");
		mkdirSync(shim);
		const realGit = execFileSync("/usr/bin/which", ["git"], {
			env: gitEnv,
			encoding: "utf8",
		}).trim();
		writeFileSync(
			join(shim, "git"),
			`#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const mode = existsSync(${JSON.stringify(block)}) ? readFileSync(${JSON.stringify(block)}, "utf8") : "";
const hold = () => {
  writeFileSync(${JSON.stringify(reached)}, args.join(" "));
  const daemon = process.ppid;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { process.kill(daemon, 0); } catch { process.exit(1); }
    Atomics.wait(pause, 0, 0, 50);
  }
};
if (mode === "any") hold();
const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
if (mode === "add" && args.includes("worktree") && args.includes("add")) hold();
process.exit(result.status ?? 1);
`,
			{ mode: 0o755 },
		);
		// Watched from now, so the watch is live long before git holds; the test's timeout bounds it.
		const holding = new Promise<void>((resolve) => {
			const watcher = watch(shim, () => {
				if (!existsSync(reached)) return;
				watcher.close();
				resolve();
			}).on("error", () => watcher.close());
		});
		await fixture.kill();
		await fixture.restart({ startupTimeoutMs: 30_000, pathPrefix: shim });
		// The project is open before git holds, so the request reaches its inbox.
		await fixture.connect();
		await closed.row(sessionId);
		writeFileSync(block, hold);
		await requestNewWorktree(socket, sessionId);
		await holding;
		const held = {
			...storedSession(fixture, sessionId),
			checkout: existsSync(`${directory}-2`),
		};
		evidence["held"] = held;
		await fixture.kill();
		await fixture.restart({ startupTimeoutMs: 30_000 });
		return { ...closed, held };
	}

	it("starts a New worktree requested before the daemon was killed once it is back, with nothing opening its project", async () => {
		const { fixture, main, sessionId, directory, held } =
			await killedNewWorktree("new-worktree-killed-pending", "any");
		expect(held).toMatchObject({
			newWorktree: { state: "pending" },
			checkout: false,
		});
		// Nothing connects, so the startup drain alone must start it.
		// test-waits-allow polling: a browser would open the project, and the store's writes raise no file event.
		await vi.waitFor(
			() =>
				expect(storedSession(fixture, sessionId)).toMatchObject({
					newWorktree: null,
					workspace: {
						cause: "new-worktree",
						worktrees: { [main]: `${directory}-2` },
					},
				}),
			{ timeout: 30_000, interval: 100 },
		);
		expect(existsSync(`${directory}-2`)).toBe(true);
		expect(newWorktreeEvents(fixture, sessionId)).toEqual([
			{ type: "session.new_worktree_requested", data: { sessionId } },
		]);
	});

	it("fails a New worktree the daemon was killed while creating as restarted, undoes its checkout, and Try again makes it", async () => {
		const closed = await killedNewWorktree(
			"new-worktree-killed-creating",
			"add",
		);
		const { fixture, main, sessionId, directory, branch, held } = closed;
		expect(held).toMatchObject({
			newWorktree: { state: "creating" },
			checkout: true,
		});
		const reason = { kind: "restarted" };
		const failed = await closed.row(sessionId);
		evidence["failedRow"] = failed;
		expect(failed?.newWorktree).toEqual({
			state: "failed",
			folders: [main],
			reason,
		});
		expect(existsSync(`${directory}-2`)).toBe(false);
		// The attempt retired the merged branch and created it again; the undo deleted that one.
		expect(git(main, "branch", "--list", branch)).toBe("");
		const browser = await fixture.connect();
		const moved = await settledNewWorktree(
			{ ...closed, browser },
			sessionId,
			"moved",
		);
		evidence["movedRow"] = moved;
		expect(moved?.workspace?.worktrees).toEqual({ [main]: `${directory}-2` });
		expect(newWorktreeEvents(fixture, sessionId)).toEqual([
			{ type: "session.new_worktree_requested", data: { sessionId } },
			{ type: "session.new_worktree_failed", data: { sessionId, reason } },
			{ type: "session.new_worktree_requested", data: { sessionId } },
		]);
	});

	async function startTwoFolders(
		name: string,
		options: Parameters<typeof ProcessHarness.create>[0] = {},
	) {
		scenario = name;
		evidence = {};
		for (const key of gitOverrides) vi.stubEnv(key, undefined);
		const fixture = ProcessHarness.create(options);
		harness = fixture;
		const extra = join(fixture.root, "library");
		for (const folder of [fixture.projectDir, extra]) {
			mkdirSync(folder, { recursive: true });
			git(folder, "init", "-b", "main");
			writeFileSync(join(folder, "tracked.txt"), `${basename(folder)}\n`);
			git(folder, "add", "tracked.txt");
			commit(folder, "Initial commit");
		}
		await fixture.restart({ startupTimeoutMs: 30_000 });
		const socket = join(fixture.configDir, "relay.sock");
		await sendRpcRequest(socket, {
			_tag: "SaveProject",
			slug: "process-test",
			folders: [fixture.projectDir, extra],
		});
		const browser = await fixture.connect();
		const { sessionId } = await sendRpcRequest(socket, {
			_tag: "CreateSession",
			projectSlug: "process-test",
			originId: "worktree-closure-test",
			providerId: "claude",
			permissionMode: "ask",
			model: { providerId: "claude", modelId: "sonnet" },
			title: "Two folders",
			newWorktree: true,
		});
		const session = await launchReady(socket, "process-test", sessionId);
		const worktrees = session.workspace?.worktrees ?? {};
		const main = realpathSync(fixture.projectDir);
		const library = realpathSync(extra);
		const primary = worktrees[main];
		const secondary = worktrees[library];
		if (!primary || !secondary)
			throw new Error(
				`Both checkouts were not recorded: ${JSON.stringify(worktrees)}`,
			);
		const row = async () =>
			(
				await sendRpcRequest(socket, {
					_tag: "ListDaemonSessions",
					scope: "process-test",
				})
			).sessions.find(({ id }) => id === sessionId);
		return {
			fixture,
			browser,
			sessionId,
			main,
			library,
			primary,
			secondary,
			row,
		};
	}

	it("remaps only the closed folder of a multi-folder session", async () => {
		const {
			fixture,
			browser,
			sessionId,
			main,
			library,
			primary,
			secondary,
			row,
		} = await startTwoFolders("multi-folder");
		rmSync(secondary, { recursive: true, force: true });
		await browser.send(sessionId, "Only the library closed.");
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "Only the library closed.",
			options: { cwd: primary, additionalDirectories: [library] },
		});
		expect(closures(fixture, sessionId).map(({ data }) => data)).toEqual([
			{
				sessionId,
				path: primary,
				cause: "missing",
				origin: "conduit",
				worktrees: { [main]: primary },
			},
		]);
		const closed = await row();
		evidence["closedRow"] = closed;
		expect(closed).toMatchObject({
			workspace: { cause: "missing", worktrees: { [main]: primary } },
			worktreeMarkers: [
				{ kind: "closed", at: expect.any(Number), folders: [library] },
			],
			// The primary checkout's claim is still live.
			canRenameBranch: true,
		});
	});

	it("keeps the surviving folder when Claude acknowledges its primary checkout's closure", async () => {
		const {
			fixture,
			browser,
			sessionId,
			main,
			library,
			primary,
			secondary,
			row,
		} = await startTwoFolders("multi-folder-sticky", {
			claudeReplay: {
				turns: [
					"enter-worktree-turn",
					"exit-worktree-keep-turn",
					"pong-thinking-text-turn",
				],
				followWorkspaceDirectives: true,
				// Linked to the primary checkout once the launch names it.
				enterPath: "../entered",
			},
		});
		symlinkSync(primary, join(fixture.root, "entered"));
		await browser.send(sessionId, "Enter your own checkout.");
		expect((await row())?.workspace?.worktrees).toEqual({
			[main]: primary,
			[library]: secondary,
		});
		rmSync(primary, { recursive: true, force: true });
		await browser.send(sessionId, "Continue after removal.");
		const directive =
			'[Conduit workspace move] Call ExitWorktree with action "keep" before continuing.';
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: `${directive}\nContinue after removal.`,
			options: { cwd: main, additionalDirectories: [secondary] },
		});
		expect(
			events(fixture, sessionId)
				.filter(({ type }) => type === "session.workspace_changed")
				.at(-1)?.data,
		).toMatchObject({
			cause: "agent",
			origin: "conduit",
			worktrees: { [library]: secondary },
		});
		await browser.send(sessionId, "After acknowledgement.");
		expect(lastPrompt(fixture)).toMatchObject({
			prompt: "After acknowledgement.",
			options: { cwd: main, additionalDirectories: [secondary] },
		});
		expect(closures(fixture, sessionId)).toHaveLength(1);
		evidence["settledRow"] = await row();
	});
});
