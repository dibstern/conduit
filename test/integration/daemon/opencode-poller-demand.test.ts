// OpenCode pollers keyed by demand end to end (82tn.12), over the process harness and its managed
// fake OpenCode with the instance stream silenced, so only the pollers can see progress. How it
// could fail (the lane's catalogue numbers):
// 1. two tabs on one session make two message pollers;
// 2. the last tab leaves, the message poller keeps reading;
// 3. a busy session nobody views starts a message poller;
// 4. the last tab leaves mid-turn and the run end is never seen;
// 5, 14. the completion never reaches a tab on another project;
// 6. a tab that reconnects inside the grace loses its poller to the pending stop, or gains a second;
// 7. a turn started elsewhere whose messages the stream missed never reaches stored history;
// 8. reopening a project leaves the closed services' poller reading, or the reopened ones never poll;
// 13. the done is notified twice;
// 17. a session deleted while a tab views it keeps its poller;
// cjak5.13: a tab viewing a launched session before its first turn never polls it once the turn
//    creates the native session.
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../../src/lib/contracts/account.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import {
	type ProcessBrowser,
	ProcessHarness,
} from "../../helpers/process-harness.js";
import { LEDGER_ENDS_SQL } from "../../helpers/run-ledger-log.js";

const instanceId = MANAGED_OPENCODE_ACCOUNT_ID;
// The reconnect grace (PollerDemand) plus slack for one poll interval.
const AFTER_GRACE_MS = 7_000;
const WINDOW_MS = 3_000;

describe("OpenCode pollers keyed by demand", () => {
	let harness: ProcessHarness | undefined;
	const proofs: Record<string, unknown>[] = [];
	afterEach(async () => {
		await harness?.dispose();
		harness = undefined;
	});
	afterAll(() => {
		mkdirSync("test-results", { recursive: true });
		writeFileSync(
			"test-results/82tn-12-poller-demand.json",
			JSON.stringify({ ticket: "conduit-test-82tn.12", proofs }, null, 2),
		);
	});

	const start = async () => {
		harness = ProcessHarness.create({
			managedOpenCode: true,
			managedOpenCodeId: instanceId,
			autoStartOpenCode: true,
			managedOpenCodeStopGraceMs: 100,
		});
		// Reduce every half second, so a stale stream starts a poller within one window.
		await harness.restart({
			serviceEnvironment: { CONDUIT_STATUS_RECONCILIATION_INTERVAL_MS: "500" },
		});
		return harness;
	};
	const reads = (fixture: ProcessHarness, path: string, since: number) =>
		fixture
			.opencodeRequests()
			.filter(
				(request) =>
					request.method === "GET" &&
					request.at >= since &&
					new URL(request.url, "http://fake").pathname === path,
			).length;
	const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
	const runEnds = (fixture: ProcessHarness, sessionId: string) => {
		const db = new Database(fixture.daemonStorePath(), { readonly: true });
		try {
			return db
				.prepare<[string], { reason: string }>(LEDGER_ENDS_SQL)
				.all(sessionId)
				.map(({ reason }) => ({ reason }));
		} finally {
			db.close();
		}
	};
	const runStatus = (fixture: ProcessHarness, sessionId: string) => {
		const db = new Database(fixture.daemonStorePath(), { readonly: true });
		try {
			return (
				db
					.prepare(
						"SELECT status FROM provider_runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1",
					)
					.get(sessionId) as { status: string } | undefined
			)?.status;
		} finally {
			db.close();
		}
	};
	/** Sends a held turn and waits until the ledger's run is running. */
	const hold = async (
		fixture: ProcessHarness,
		browser: ProcessBrowser,
		sessionId: string,
	) => {
		const held = join(fixture.configDir, "fake-opencode-hold-turn");
		const prompts = fixture
			.opencodeRequestBodies()
			.filter(({ path }) => path === `/session/${sessionId}/prompt_async`);
		writeFileSync(held, "hold");
		await Effect.runPromise(
			browser.rpc["input.submit"]({
				sessionId,
				originId: browser.originId,
				inputId: randomUUID(),
				delivery: "queue",
				text: "held",
			}),
		);
		let messageId: string | undefined;
		await vi.waitFor(
			() => {
				messageId = (
					JSON.parse(
						fixture
							.opencodeRequestBodies()
							.filter(
								({ path }) => path === `/session/${sessionId}/prompt_async`,
							)
							.at(prompts.length)?.body ?? "{}",
					) as { messageID?: string }
				).messageID;
				expect(messageId).toBeTruthy();
			},
			{ timeout: 15_000 },
		);
		unlinkSync(held);
		await fixture.emitOpenCodeEvent({
			directory: realpathSync(fixture.projectDir),
			payload: {
				id: randomUUID(),
				type: "message.updated",
				properties: {
					info: {
						id: messageId,
						sessionID: sessionId,
						role: "user",
						time: { created: Date.now() },
					},
				},
			},
		});
		await vi.waitFor(
			() => expect(runStatus(fixture, sessionId)).toBe("running"),
			{ timeout: 15_000 },
		);
	};
	/** Grows one assistant message every 400 ms, so a running poller never goes idle by itself. */
	const ticker = (fixture: ProcessHarness, sessionId: string) => {
		const file = join(fixture.configDir, "fake-opencode-history.json");
		const id = `msg_${randomUUID()}`;
		const created = Date.now();
		let ticks = 0;
		const write = () => {
			const history = existsSync(file)
				? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)
				: {};
			history[sessionId] = [
				{
					info: {
						id,
						sessionID: sessionId,
						role: "assistant",
						time: { created },
						parentID: `${id}_parent`,
						modelID: "fake-model",
						providerID: "fake",
						mode: "build",
						path: { cwd: "/", root: "/" },
						cost: 0,
						tokens: {
							input: 1,
							output: ticks,
							reasoning: 0,
							cache: { read: 0, write: 0 },
						},
					},
					parts: [
						{
							id: `prt_${id}`,
							messageID: id,
							sessionID: sessionId,
							type: "text",
							// The poller sees content only when the text grows.
							text: "tick ".repeat(++ticks),
						},
					],
				},
			];
			writeFileSync(`${file}.next`, JSON.stringify(history));
			renameSync(`${file}.next`, file);
		};
		write();
		const timer = setInterval(write, 400);
		return () => clearInterval(timer);
	};
	const busy = (fixture: ProcessHarness, sessionId: string) =>
		fixture.setOpenCodeStatus(fixture.projectDir, sessionId, { type: "busy" });
	const idle = (fixture: ProcessHarness, sessionId: string) =>
		fixture.setOpenCodeStatus(fixture.projectDir, sessionId, { type: "idle" });
	const addProject = async (fixture: ProcessHarness, directory: string) => {
		mkdirSync(directory, { recursive: true });
		const result = await sendRpcRequest(join(fixture.configDir, "relay.sock"), {
			_tag: "SaveProject",
			folders: [directory],
		});
		return result.savedSlug as string;
	};

	const window = async (fixture: ProcessHarness, path: string) => {
		const since = Date.now();
		await pause(WINDOW_MS);
		return reads(fixture, path, since);
	};
	/** The reads in one window that starts once two reads show a poller; a busy machine is slow to that. */
	const polled = async (fixture: ProcessHarness, path: string) => {
		const since = Date.now();
		// test-waits-allow polling: the fake server records its reads in its own process.
		await vi.waitFor(
			() => expect(reads(fixture, path, since)).toBeGreaterThanOrEqual(2),
			{ timeout: 15_000 },
		);
		return window(fixture, path);
	};

	it("two tabs share one message poller; closing both tears it down; the run still ends", async () => {
		const fixture = await start();
		const author = await fixture.connect(
			undefined,
			undefined,
			"process-test",
			false,
		);
		const sessionId = await author.createSession(
			"Demand",
			instanceId,
			"opencode",
		);
		await hold(fixture, author, sessionId);
		await busy(fixture, sessionId);
		const stopTicker = ticker(fixture, sessionId);
		await fixture.closeOpenCodeStreams({ silenceReconnect: true });
		const messages = `/session/${sessionId}/message`;
		const first = await fixture.connect(
			sessionId,
			undefined,
			"process-test",
			false,
		);
		const second = await fixture.connect(
			sessionId,
			undefined,
			"process-test",
			false,
		);
		await vi.waitFor(
			() => expect(reads(fixture, messages, 0)).toBeGreaterThan(0),
			{
				timeout: 15_000,
			},
		);
		const shared = await polled(fixture, messages);
		await Promise.all([author.close(), first.close(), second.close()]);
		await pause(AFTER_GRACE_MS);
		const afterLeave = await window(fixture, messages);
		stopTicker();
		await idle(fixture, sessionId);
		await vi.waitFor(
			() => expect(runEnds(fixture, sessionId)).toHaveLength(1),
			{
				timeout: 15_000,
			},
		);
		await pause(AFTER_GRACE_MS);
		const proof = {
			test: "two-tabs",
			windowMs: WINDOW_MS,
			sharedMessageReads: shared,
			messageReadsAfterLeave: afterLeave,
			runEnds: runEnds(fixture, sessionId),
		};
		proofs.push(proof);
		// One poller at 750 ms reads about four times a window; two would read about eight.
		expect(shared).toBeLessThanOrEqual(6);
		expect(afterLeave).toBe(0);
	}, 120_000);

	it("a tab viewing a launched session before its first turn polls it once the turn creates it", async () => {
		const fixture = await start();
		const author = await fixture.connect(
			undefined,
			undefined,
			"process-test",
			false,
		);
		// Creating the session views it, before any turn has created its native session.
		const sessionId = await author.createSession(
			"Viewed before its turn",
			instanceId,
			"opencode",
		);
		await author.send(sessionId, "first");
		await fixture.closeOpenCodeStreams({ silenceReconnect: true });
		// Past the reconnect, whose backfill reads the history once.
		await pause(WINDOW_MS);
		const viewed = await polled(fixture, `/session/${sessionId}/message`);
		await author.close();
		proofs.push({
			test: "viewed-before-first-turn",
			windowMs: WINDOW_MS,
			messageReadsViewed: viewed,
		});
		// One poller at 750 ms reads about four times a window.
		expect(viewed).toBeLessThanOrEqual(6);
	});

	it("a busy session no tab views completes, and a tab on another project gets one done alert", async () => {
		const fixture = await start();
		const author = await fixture.connect(
			undefined,
			undefined,
			"process-test",
			false,
		);
		const sessionId = await author.createSession(
			"Background",
			instanceId,
			"opencode",
		);
		await hold(fixture, author, sessionId);
		await busy(fixture, sessionId);
		const slugB = await addProject(fixture, join(fixture.root, "project-b"));
		const elsewhere = await fixture.connect(undefined, undefined, slugB, false);
		// A tab on the session's own project that views something else.
		const nearby = await fixture.connect(
			undefined,
			undefined,
			"process-test",
			false,
		);
		await Promise.all([elsewhere.followAlerts(), nearby.followAlerts()]);
		await author.close();
		await pause(AFTER_GRACE_MS);
		const stopTicker = ticker(fixture, sessionId);
		const silenced = Date.now();
		// The turn's final step never reaches the stream; only its run end can name it.
		await fixture.closeOpenCodeStreams({ silenceReconnect: true });
		await pause(AFTER_GRACE_MS);
		const unviewed = reads(fixture, `/session/${sessionId}/message`, silenced);
		stopTicker();
		await idle(fixture, sessionId);
		await vi.waitFor(
			() => expect(runEnds(fixture, sessionId)).toHaveLength(1),
			{
				timeout: 15_000,
			},
		);
		const alertsOf = (browser: ProcessBrowser) =>
			browser.frames
				.map(({ message }) => message)
				.filter(
					(message) =>
						message["type"] === "alert" && message["sessionId"] === sessionId,
				)
				.map((message) => ({
					kind: message["kind"],
					alertId: message["alertId"],
				}));
		await vi.waitFor(
			() => {
				expect(alertsOf(nearby)).toHaveLength(1);
				expect(alertsOf(elsewhere)).toHaveLength(1);
			},
			{ timeout: 15_000 },
		);
		// Long enough for a second done (the stream's idle, the status loop's) to land.
		await pause(3_000);
		proofs.push({
			test: "background",
			messageReadsUnviewed: unviewed,
			runEnds: runEnds(fixture, sessionId),
			alertsOnProject: alertsOf(nearby),
			alertsOnOtherProject: alertsOf(elsewhere),
		});
		expect(unviewed).toBe(0);
		expect(alertsOf(nearby)).toEqual([
			{ kind: "done", alertId: expect.any(String) },
		]);
		expect(alertsOf(elsewhere)).toEqual(alertsOf(nearby));
	}, 120_000);

	// Entry 7: a turn conduit did not start (the TUI) whose message events the
	// stream never delivered. Only its busy and idle arrive; the transcript must
	// still hold what it wrote, before any tab opens the session.
	it("a turn started elsewhere whose messages the stream missed still lands in the transcript", async () => {
		const fixture = await start();
		const author = await fixture.connect(
			undefined,
			undefined,
			"process-test",
			false,
		);
		const sessionId = await author.createSession(
			"Elsewhere",
			instanceId,
			"opencode",
		);
		// The first turn creates the OpenCode session the terminal later uses.
		await author.send(sessionId, "first", 60_000);
		await author.close();
		const directory = realpathSync(fixture.projectDir);
		const status = (type: "busy" | "idle") =>
			fixture.emitOpenCodeEvent({
				directory,
				payload: {
					id: randomUUID(),
					type: "session.status",
					properties: { sessionID: sessionId, status: { type } },
				},
			});
		const complete = () => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				return (
					db
						.prepare("SELECT history_complete FROM sessions WHERE id = ?")
						.get(sessionId) as { history_complete: number } | undefined
				)?.history_complete;
			} finally {
				db.close();
			}
		};
		const stored = (text: string) => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				return (
					db
						.prepare(
							"SELECT count(*) AS n FROM events WHERE session_id = ? AND instr(data, ?) > 0",
						)
						.get(sessionId, text) as { n: number }
				).n;
			} finally {
				db.close();
			}
		};
		const created = Date.now();
		const message = (id: string, role: "user" | "assistant", text: string) => ({
			info: {
				id,
				sessionID: sessionId,
				role,
				time: { created, completed: created + 1 },
				...(role === "user" && {
					agent: "build",
					model: { providerID: "fake", modelID: "fake-model" },
				}),
				...(role === "assistant" && {
					parentID: "msg_elsewhere_user",
					modelID: "fake-model",
					providerID: "fake",
					mode: "build",
					path: { cwd: "/", root: "/" },
					cost: 0,
					tokens: {
						input: 1,
						output: 1,
						reasoning: 0,
						cache: { read: 0, write: 0 },
					},
				}),
			},
			parts: [
				{
					id: `prt_${id}`,
					messageID: id,
					sessionID: sessionId,
					type: "text",
					text,
				},
			],
		});
		// OpenCode keeps the first turn's prompt; the fake records none, so seed it.
		const db = new Database(fixture.daemonStorePath(), { readonly: true });
		const prompt = db
			.prepare("SELECT id, created_at FROM messages WHERE session_id = ?")
			.get(sessionId) as { id: string; created_at: number };
		db.close();
		const prompted = message(prompt.id, "user", "first");
		const first = {
			...prompted,
			info: { ...prompted.info, time: { created: prompt.created_at } },
		};
		const file = join(fixture.configDir, "fake-opencode-history.json");
		writeFileSync(file, JSON.stringify({ [sessionId]: [first] }));
		// The session is synced: a reconnect backfills its history.
		await fixture.closeOpenCodeStreams();
		await vi.waitFor(() => expect(complete()).toBe(1), { timeout: 15_000 });
		writeFileSync(
			file,
			JSON.stringify({
				[sessionId]: [
					first,
					message("msg_elsewhere_user", "user", "asked from the terminal"),
					message("msg_elsewhere_reply", "assistant", "answered while missed"),
				],
			}),
		);
		const turnAt = Date.now();
		await status("busy");
		await status("idle");
		let landed = 0;
		await vi
			.waitFor(
				() => {
					landed = stored("answered while missed");
					expect(landed).toBeGreaterThan(0);
				},
				{ timeout: 15_000 },
			)
			.catch(() => {});
		const viewer = await fixture.connect(
			sessionId,
			undefined,
			"process-test",
			false,
		);
		const seen = JSON.stringify(await viewer.history(sessionId));
		proofs.push({
			test: "missed-turn",
			historyReadsAfterTurn: reads(
				fixture,
				`/session/${sessionId}/message`,
				turnAt,
			),
			storedBeforeAnyTab: landed,
			seenByTab: seen.includes("answered while missed"),
		});
		expect(landed).toBeGreaterThan(0);
		expect(seen).toContain("answered while missed");
	}, 120_000);

	it("a tab that reconnects inside the grace keeps the one message poller", async () => {
		const fixture = await start();
		const author = await fixture.connect(
			undefined,
			undefined,
			"process-test",
			false,
		);
		const sessionId = await author.createSession(
			"Reconnect",
			instanceId,
			"opencode",
		);
		await hold(fixture, author, sessionId);
		await busy(fixture, sessionId);
		await author.close();
		const stopTicker = ticker(fixture, sessionId);
		await fixture.closeOpenCodeStreams({ silenceReconnect: true });
		const messages = `/session/${sessionId}/message`;
		const viewer = await fixture.connect(
			sessionId,
			undefined,
			"process-test",
			false,
		);
		await vi.waitFor(
			() => expect(reads(fixture, messages, 0)).toBeGreaterThan(0),
			{ timeout: 15_000 },
		);
		const before = await polled(fixture, messages);
		await viewer.close();
		await pause(1_000);
		const back = await fixture.connect(
			sessionId,
			undefined,
			"process-test",
			false,
		);
		// Past the grace the left tab's stop would have run.
		await pause(AFTER_GRACE_MS);
		const afterGrace = await polled(fixture, messages);
		await back.close();
		stopTicker();
		await idle(fixture, sessionId);
		await vi.waitFor(
			() => expect(runEnds(fixture, sessionId)).toHaveLength(1),
			{ timeout: 15_000 },
		);
		proofs.push({
			test: "reconnect-inside-grace",
			windowMs: WINDOW_MS,
			messageReadsBefore: before,
			messageReadsAfterGrace: afterGrace,
			runEnds: runEnds(fixture, sessionId).length,
		});
		// One poller at 750 ms reads about four times a window; none reads zero, two about eight.
		expect(afterGrace).toBeLessThanOrEqual(6);
	}, 120_000);

	it("a project reopened mid-turn hands its viewed session to one message poller", async () => {
		const fixture = await start();
		const author = await fixture.connect(
			undefined,
			undefined,
			"process-test",
			false,
		);
		const sessionId = await author.createSession(
			"Replace",
			instanceId,
			"opencode",
		);
		await hold(fixture, author, sessionId);
		await busy(fixture, sessionId);
		await author.close();
		const stopTicker = ticker(fixture, sessionId);
		await fixture.closeOpenCodeStreams({ silenceReconnect: true });
		const messages = `/session/${sessionId}/message`;
		const viewer = await fixture.connect(
			sessionId,
			undefined,
			"process-test",
			false,
		);
		await vi.waitFor(
			() => expect(reads(fixture, messages, 0)).toBeGreaterThan(0),
			{ timeout: 15_000 },
		);
		const before = await polled(fixture, messages);
		// Saving the project with another folder reopens its services.
		const extra = join(fixture.root, "added-mid-turn");
		mkdirSync(extra, { recursive: true });
		await sendRpcRequest(join(fixture.configDir, "relay.sock"), {
			_tag: "SaveProject",
			folders: [fixture.projectDir, extra],
		});
		await viewer.close();
		const back = await fixture.connect(
			sessionId,
			undefined,
			"process-test",
			false,
		);
		await pause(AFTER_GRACE_MS);
		const afterReplace = await polled(fixture, messages);
		await back.close();
		await pause(AFTER_GRACE_MS);
		const afterLeave = await window(fixture, messages);
		stopTicker();
		await idle(fixture, sessionId);
		await vi.waitFor(
			() => expect(runEnds(fixture, sessionId)).toHaveLength(1),
			{ timeout: 15_000 },
		);
		proofs.push({
			test: "project-reopened",
			windowMs: WINDOW_MS,
			messageReadsBefore: before,
			messageReadsAfterReplace: afterReplace,
			messageReadsAfterLeave: afterLeave,
			runEnds: runEnds(fixture, sessionId).length,
		});
		// One poller, not the closed services' and the reopened ones'.
		expect(afterReplace).toBeLessThanOrEqual(6);
		expect(afterLeave).toBe(0);
	}, 150_000);

	it("a session deleted while a tab views it stops its message poller", async () => {
		const fixture = await start();
		const author = await fixture.connect(
			undefined,
			undefined,
			"process-test",
			false,
		);
		const sessionId = await author.createSession(
			"Delete",
			instanceId,
			"opencode",
		);
		await hold(fixture, author, sessionId);
		await busy(fixture, sessionId);
		await author.close();
		const stopTicker = ticker(fixture, sessionId);
		await fixture.closeOpenCodeStreams({ silenceReconnect: true });
		const messages = `/session/${sessionId}/message`;
		const viewer = await fixture.connect(
			sessionId,
			undefined,
			"process-test",
			false,
		);
		await vi.waitFor(
			() => expect(reads(fixture, messages, 0)).toBeGreaterThan(0),
			{ timeout: 15_000 },
		);
		const before = await polled(fixture, messages);
		await viewer.deleteSession(sessionId);
		// The deleting tab stays open; only the delete may end the poller.
		await pause(2_000);
		const afterDelete = await window(fixture, messages);
		stopTicker();
		await viewer.close();
		proofs.push({
			test: "deleted-while-viewed",
			windowMs: WINDOW_MS,
			messageReadsBefore: before,
			messageReadsAfterDelete: afterDelete,
		});
		expect(afterDelete).toBe(0);
	}, 120_000);
});
