// Conduit launches an OpenCode session without OpenCode: Conduit picks the id, and the session's
// first turn creates the native session under it, in the session's folder, with its current title
// (cjak5.4). How it could fail:
// 1. creating, viewing, renaming, stopping or switching the mode of a session before its first
//    turn calls OpenCode, or a fork of it reaches OpenCode;
// 2. the first turn prompts before the native session exists, or creates it under another id,
//    folder or a stale title;
// 3. the binding is not recorded with the create, so the next turn creates it again;
// 4. a failed create hangs the turn or strands the session, so the next message never retries;
// 5. a session OpenCode started stops running under its own id;
// 6. deleting a session before its first turn sends OpenCode a delete it answers 404, which
//    records a cleanup failure (cjak5.12).
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import { Effect, Result as Either } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../../src/lib/contracts/account.js";
import { loadDaemonConfigResult } from "../../../src/lib/daemon/config-persistence.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { LEDGER_ENDS_SQL } from "../../helpers/run-ledger-log.js";

let harness: ProcessHarness | undefined;
const evidence: Record<string, unknown> = {};
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
	mkdirSync("test-results", { recursive: true });
	writeFileSync(
		"test-results/cjak5-4-opencode-first-turn.json",
		JSON.stringify(evidence, null, 2),
	);
});

const start = async () => {
	const fixture = (harness = ProcessHarness.create({
		managedOpenCode: true,
		managedOpenCodeId: MANAGED_OPENCODE_ACCOUNT_ID,
		autoStartOpenCode: true,
		managedOpenCodeStopGraceMs: 100,
	}));
	await fixture.restart();
	const browser = await fixture.connect();
	// Running, so the test can reach it; a launch no longer starts it.
	await browser.startInstance(MANAGED_OPENCODE_ACCOUNT_ID);
	return { fixture, browser };
};

/** The stand-in's requests that name the session or create one, in arrival order. */
const nativeCalls = (fixture: ProcessHarness, sessionId: string) =>
	fixture
		.opencodeRequests()
		.filter(
			({ method, url }) =>
				url.includes(sessionId) ||
				(method === "POST" && /^\/(api\/)?session(\?|$)/.test(url)),
		)
		.map(({ method, url }) => `${method} ${url.split("?")[0]}`);

/** The bodies of the native creates and title updates naming the session. */
const creates = (fixture: ProcessHarness, sessionId: string) =>
	fixture
		.opencodeRequestBodies()
		.filter(
			({ method, path, body }) =>
				method === "POST" &&
				path === "/api/session" &&
				body.includes(sessionId),
		)
		.map(({ body }) => JSON.parse(body) as unknown);

const store = (fixture: ProcessHarness, sessionId: string) => {
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	try {
		return {
			natives: (
				db
					.prepare(
						"SELECT value FROM provider_state WHERE session_id = ? AND key = 'opencode.natives'",
					)
					.get(sessionId) as { value: string } | undefined
			)?.value,
			ends: db
				.prepare<[string], { reason: string }>(LEDGER_ENDS_SQL)
				.all(sessionId)
				.map(({ reason }) => reason),
			turnError:
				(
					db
						.prepare("SELECT last_turn_error_at FROM sessions WHERE id = ?")
						.get(sessionId) as { last_turn_error_at: number | null }
				).last_turn_error_at !== null,
		};
	} finally {
		db.close();
	}
};

it("an OpenCode session makes no OpenCode call until its first turn creates it under Conduit's id, folder and current title", async () => {
	const { fixture, browser } = await start();
	const sessionId = await browser.createSession(
		"Launched",
		MANAGED_OPENCODE_ACCOUNT_ID,
		"opencode",
	);
	await Effect.runPromise(
		browser.rpc.RenameSession({ sessionId, title: "Renamed before its turn" }),
	);
	await Effect.runPromise(
		browser.rpc.CancelSession({ sessionId, commandId: randomUUID() }),
	);
	await Effect.runPromise(
		browser.rpc.SwitchPermissionMode({ sessionId, mode: "plan" }),
	);
	const fork = await Effect.runPromise(
		browser.rpc.ForkSession({ sessionId, originId: browser.originId }),
	).then(
		() => "forked",
		(error: unknown) => String(error),
	);
	await browser.view(sessionId);
	const beforeTurn = nativeCalls(fixture, sessionId);

	await browser.send(sessionId, "first turn");
	await browser.send(sessionId, "second turn");
	const afterTurns = nativeCalls(fixture, sessionId);
	const titles = fixture
		.opencodeRequestBodies()
		.filter(
			({ method, path }) =>
				method === "PATCH" && path === `/session/${sessionId}`,
		)
		.map(({ body }) => (JSON.parse(body) as { title?: string }).title);
	const after = store(fixture, sessionId);
	Object.assign(evidence, {
		launched: { sessionId, fork, beforeTurn, afterTurns, titles, ...after },
	});

	expect(fork).toContain("Send a message first");
	expect(beforeTurn).toEqual([]);
	expect(afterTurns[0]).toBe("POST /api/session");
	expect(afterTurns.filter((call) => call.endsWith("/prompt_async"))).toEqual([
		`POST /session/${sessionId}/prompt_async`,
		`POST /session/${sessionId}/prompt_async`,
	]);
	expect(creates(fixture, sessionId)).toEqual([
		{
			id: sessionId,
			location: { directory: realpathSync(fixture.projectDir) },
		},
	]);
	expect(titles).toEqual(["Renamed before its turn"]);
	expect(JSON.parse(after.natives ?? "null")).toEqual({
		current: sessionId,
		sessions: { [sessionId]: { copies: {} } },
	});
	expect(after.ends).toEqual(["completed", "completed"]);
});

it("deleting a session before its first turn makes no OpenCode call and records no cleanup failure", async () => {
	const { fixture, browser } = await start();
	const sessionId = await browser.createSession(
		"Deleted before its turn",
		MANAGED_OPENCODE_ACCOUNT_ID,
		"opencode",
	);
	await browser.deleteSession(sessionId);
	const db = new Database(fixture.daemonStorePath(), { readonly: true });
	const events = (() => {
		try {
			return db
				.prepare<[string], { type: string; data: string }>(
					"SELECT type, data FROM events WHERE session_id = ? AND type IN ('session.deleted', 'session.provider_cleanup_failed') ORDER BY sequence",
				)
				.all(sessionId);
		} finally {
			db.close();
		}
	})();
	const calls = nativeCalls(fixture, sessionId);
	Object.assign(evidence, {
		deletedBeforeTurn: { sessionId, calls, events },
	});

	expect(calls).toEqual([]);
	expect(events.map(({ type }) => type)).toEqual(["session.deleted"]);
});

it("a failed native create is the turn's error, and the next message creates the session", async () => {
	const { fixture, browser } = await start();
	const sessionId = await browser.createSession(
		"Create fails once",
		MANAGED_OPENCODE_ACCOUNT_ID,
		"opencode",
	);
	await fixture.failOpenCodeCreate(sessionId);
	await browser.send(sessionId, "first try");
	const afterFailure = store(fixture, sessionId);
	await browser.send(sessionId, "second try");
	const after = store(fixture, sessionId);
	const prompts = nativeCalls(fixture, sessionId).filter((call) =>
		call.endsWith("/prompt_async"),
	);
	Object.assign(evidence, {
		failedCreate: {
			sessionId,
			afterFailure,
			after,
			prompts,
		},
	});

	expect(afterFailure).toEqual({
		natives: undefined,
		ends: ["provider_error"],
		turnError: true,
	});
	expect(creates(fixture, sessionId)).toHaveLength(2);
	expect(prompts).toEqual([`POST /session/${sessionId}/prompt_async`]);
	expect(after).toMatchObject({
		ends: ["provider_error", "completed"],
		turnError: false,
	});
	expect(after.natives).toBeDefined();
});

it("a session OpenCode started keeps running under its own id", async () => {
	const { fixture, browser } = await start();
	const sessionId = `ses_${randomUUID().replaceAll("-", "")}`;
	const instance = Either.getOrThrowWith(
		loadDaemonConfigResult(fixture.configDir),
		(error) => error,
	)?.instances?.find(({ id }) => id === MANAGED_OPENCODE_ACCOUNT_ID);
	if (!instance?.port) throw new Error("Fake OpenCode has no port");
	const response = await fetch(`http://127.0.0.1:${instance.port}/session`, {
		method: "POST",
		headers: {
			Authorization: `Basic ${Buffer.from(`${instance.env?.["OPENCODE_SERVER_USERNAME"] ?? "opencode"}:${instance.env?.["OPENCODE_SERVER_PASSWORD"]}`).toString("base64")}`,
			"Content-Type": "application/json",
			"x-opencode-directory": fixture.projectDir,
		},
		body: JSON.stringify({ id: sessionId, title: "Started in OpenCode" }),
	});
	expect(response.ok).toBe(true);
	// test-waits-allow polling: the import lands in the daemon's store, another process.
	await vi.waitFor(
		() => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				expect(
					db.prepare("SELECT id FROM sessions WHERE id = ?").get(sessionId),
				).toBeDefined();
			} finally {
				db.close();
			}
		},
		{ timeout: 15_000 },
	);
	// A session OpenCode started has no pick until the user makes one.
	await Effect.runPromise(
		browser.rpc.SwitchModel({
			sessionId,
			originId: browser.originId,
			providerId: "fake",
			modelId: "fake-model",
		}),
	);
	await browser.send(sessionId, "hello from Conduit");
	const calls = nativeCalls(fixture, sessionId);
	Object.assign(evidence, { imported: { sessionId, calls } });

	expect(creates(fixture, sessionId)).toEqual([]);
	expect(calls.filter((call) => call.endsWith("/prompt_async"))).toEqual([
		`POST /session/${sessionId}/prompt_async`,
	]);
	expect(store(fixture, sessionId).ends).toEqual(["completed"]);
});
