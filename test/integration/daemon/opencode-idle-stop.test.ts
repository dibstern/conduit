import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { MANAGED_OPENCODE_ACCOUNT_ID } from "../../../src/lib/contracts/provider-instance.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";
import { RUN_STATUS_OF_SESSION } from "../../helpers/run-status.js";

// Failure cases: an idle OpenCode never stopping, or stopping while a session
// is busy or a prompt is pending; an idle stop leaving supervisor or descendant
// processes or an open stream; background polling restarting it; a missed busy
// event letting it stop, or a missed idle event keeping it up forever; a busy
// survivor spawning twice across a restart, or outliving `conduit stop`.
describe("Managed OpenCode stops when idle", () => {
	const instanceId = MANAGED_OPENCODE_ACCOUNT_ID;
	const graceMs = 1_000;
	const pastGraceMs = 2 * graceMs + 100;
	const serviceEnvironment = {
		CONDUIT_SERVICE: "0",
		CONDUIT_TEST_HEALTH_POLL_INTERVAL_MS: "100",
		CONDUIT_TEST_OPENCODE_STATUS_POLL_INTERVAL_MS: "300",
	};
	let probePort = 0;
	let probeId = "";
	let lastProbeAt = 0;
	const probe = createServer((request, response) => {
		const path = request.url?.split("?")[0];
		if (path === "/global/event") {
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.write(
				'data: {"directory":"global","payload":{"type":"server.connected","properties":{}}}\n\n',
			);
			return;
		}
		if (path === "/global/health")
			response.once("finish", () => {
				lastProbeAt = Date.now();
			});
		response.setHeader("Content-Type", "application/json");
		response.end(
			JSON.stringify(
				path === "/path"
					? {
							state: process.cwd(),
							config: process.cwd(),
							worktree: process.cwd(),
							directory: process.cwd(),
						}
					: ["/session", "/permission", "/question"].includes(path ?? "")
						? []
						: path === "/session/status"
							? {}
							: { healthy: true, version: "idle-stop-probe" },
			),
		);
	});
	beforeAll(async () => {
		await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
		const address = probe.address();
		if (!address || typeof address === "string")
			throw new Error("No probe port");
		probePort = address.port;
	});
	afterAll(async () => {
		probe.closeAllConnections();
		await new Promise<void>((done, fail) =>
			probe.close((error) => (error ? fail(error) : done())),
		);
	});
	let harness: ProcessHarness | undefined;
	let scenario = "setup";
	let evidence: Record<string, unknown> = {};

	async function start(name: string) {
		scenario = name;
		probeId = "";
		evidence = { ticket: "conduit-test-pa3r.8", at: new Date().toISOString() };
		harness = ProcessHarness.create({
			dist: resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist"),
			foregroundCli: true,
			autoStartOpenCode: true,
		});
		await harness.restart({
			opencodeIdleTimeoutMs: graceMs,
			serviceEnvironment,
		});
		return harness;
	}

	async function waitForPolls(windowMs = pastGraceMs) {
		if (!harness) throw new Error("No process fixture");
		if (!probeId) {
			const { addedInstanceId } = await harness.requestRpc({
				_tag: "AddInstance",
				name: "Poll progress probe",
				driver: "opencode",
				managed: false,
				port: probePort,
				url: `http://127.0.0.1:${probePort}`,
			});
			if (!addedInstanceId) throw new Error("No poll probe instance");
			probeId = addedInstanceId;
		}
		// External instances need an explicit stop/start to arm health polling,
		// including after a daemon restart that reloaded their healthy snapshot.
		await harness.requestRpc({ _tag: "StopInstance", instanceId: probeId });
		await harness.requestRpc({ _tag: "StartInstance", instanceId: probeId });
		const after = Date.now() + windowMs;
		// A real daemon health poll after the grace and fallback-poll deadlines
		// proves its scheduler is still running even when the target is stopped.
		await vi.waitFor(() => expect(lastProbeAt).toBeGreaterThanOrEqual(after), {
			timeout: windowMs + 5000,
			interval: 20,
		});
	}

	/** Every fake OpenCode the daemon started: server, its child, and the supervisor. */
	function spawned(fixture: ProcessHarness) {
		const file = join(fixture.configDir, "fake-opencode-pids.jsonl");
		return existsSync(file)
			? readAppendedText(file)
					.trim()
					.split("\n")
					.map(
						(line) =>
							JSON.parse(line) as {
								pid: number;
								childPid: number;
								groupPid: number;
							},
					)
			: [];
	}

	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};

	const livePids = (fixture: ProcessHarness) =>
		spawned(fixture)
			.flatMap(({ pid, childPid, groupPid }) => [pid, childPid, groupPid])
			.filter(alive);

	function persistedRecovery(fixture: ProcessHarness, sessionId: string) {
		const db = new Database(fixture.daemonStorePath(), { readonly: true });
		try {
			return {
				session: db.prepare(RUN_STATUS_OF_SESSION).get(sessionId) as
					| { status: string }
					| undefined,
				pending: db
					.prepare(
						"SELECT id, type FROM pending_approvals WHERE session_id = ? AND status = 'pending'",
					)
					.all(sessionId) as Array<{ id: string; type: string }>,
			};
		} finally {
			db.close();
		}
	}

	/** Stream connections opened without a logged close. */
	function openStreams(fixture: ProcessHarness) {
		const connections = fixture.opencodeStreamConnections();
		return connections.filter(
			({ action, pid, connectionId }) =>
				action === "open" &&
				!connections.some(
					(other) =>
						other.action === "close" &&
						other.pid === pid &&
						other.connectionId === connectionId,
				),
		);
	}

	const status = async (
		browser: Awaited<ReturnType<ProcessHarness["connect"]>>,
	) => (await browser.instanceStatus(instanceId)).instance?.status;

	/** Waits for the idle stop and returns a snapshot of what it left behind. */
	async function idleStopped(
		fixture: ProcessHarness,
		browser: Awaited<ReturnType<ProcessHarness["connect"]>>,
		timeout = 30_000,
	) {
		await vi.waitFor(
			async () => {
				expect(livePids(fixture)).toEqual([]);
				// Process exit precedes transport cleanup and the stopped broadcast.
				expect(openStreams(fixture)).toEqual([]);
				expect(await status(browser)).toBe("stopped");
			},
			{ timeout, interval: 250 },
		);
		return {
			at: Date.now(),
			livePids: livePids(fixture),
			openStreams: openStreams(fixture),
			status: await status(browser),
			spawned: spawned(fixture).length,
		};
	}

	/** Asserts the instance is still up a full grace (and poll) window later. */
	async function keptRunning(
		fixture: ProcessHarness,
		browser: Awaited<ReturnType<ProcessHarness["connect"]>>,
	) {
		await waitForPolls();
		const snapshot = {
			spawned: spawned(fixture).length,
			livePids: livePids(fixture).length,
			status: await status(browser),
		};
		expect(snapshot).toEqual({ spawned: 1, livePids: 3, status: "healthy" });
		return snapshot;
	}

	afterEach(async ({ task }) => {
		vi.unstubAllEnvs();
		if (!harness) return;
		const fixture = harness;
		try {
			await fixture.terminate();
			evidence["spawned"] = spawned(fixture);
			evidence["streamConnections"] = fixture.opencodeStreamConnections();
			evidence["droppedEvents"] = fixture.opencodeDroppedEvents();
			evidence["requests"] = fixture.opencodeRequests();
			evidence["failures"] =
				task.result?.errors?.map(({ message }) => message) ?? [];
		} finally {
			try {
				await fixture.dispose();
				fixture.assertNoRunners();
			} finally {
				mkdirSync("test-results", { recursive: true });
				writeFileSync(
					`test-results/${scenario.startsWith("rqbc-2-") ? scenario : `pa3r-8-${scenario}`}.json`,
					JSON.stringify({ ...evidence, process: fixture.proof() }, null, 2),
				);
				harness = undefined;
			}
		}
	});

	it("stops without leftovers, stays stopped while attached, and restarts on the next action", async () => {
		const fixture = await start("idle-stop");
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"Idle",
			instanceId,
			"opencode",
		);
		const stopped = await idleStopped(fixture, browser);
		evidence["stopped"] = stopped;
		expect(stopped).toMatchObject({
			livePids: [],
			openStreams: [],
			status: "stopped",
			spawned: 1,
		});

		// The browser stays attached and sends nothing: polling must not restart it.
		await waitForPolls();
		const quiet = {
			spawned: spawned(fixture).length,
			livePids: livePids(fixture),
			status: await status(browser),
		};
		evidence["attachedAfterStop"] = quiet;
		expect(quiet).toEqual({ spawned: 1, livePids: [], status: "stopped" });

		// This fixture emits session status updates without a stored turn terminal.
		const cursor = browser.frames.length;
		const accepted = await Effect.runPromise(
			browser.rpc["input.submit"]({
				sessionId,
				text: "hello",
				inputId: randomUUID(),
				originId: browser.originId,
				delivery: "queue",
			}),
		);
		expect(accepted).toEqual({ ok: true, sessionId, handedOff: true });
		const busy = await browser.waitFor(
			(message) =>
				message["type"] === "session_row" &&
				message["id"] === sessionId &&
				message["status"] === "busy",
			cursor,
		);
		const idle = await browser.waitFor(
			(message) =>
				message["type"] === "session_row" &&
				message["id"] === sessionId &&
				message["status"] === "idle",
			browser.frames.findIndex(({ message }) => message === busy) + 1,
		);
		const restarted = {
			accepted,
			busy,
			idle,
			spawned: spawned(fixture).length,
			status: await status(browser),
		};
		evidence["restarted"] = restarted;
		expect(restarted.idle["status"]).toBe("idle");
		expect(restarted.spawned).toBe(2);
		expect(restarted.status).toBe("healthy");
	}, 120_000);

	it("message fallback polling does not extend the managed instance's idle grace", async () => {
		scenario = "82tn7-idle-message-polling";
		probeId = "";
		evidence = { ticket: "conduit-test-82tn.7" };
		vi.stubEnv("CONDUIT_TEST_DIST", undefined);
		harness = ProcessHarness.create({
			managedOpenCode: true,
			managedOpenCodeId: instanceId,
			autoStartOpenCode: true,
		});
		const fixture = harness;
		expect(fixture.proof().buildIdentity.server).toBe("source");
		// Leave enough time for SSE suppression to expire before idle shutdown.
		const pollingGraceMs = 6_000;
		await fixture.restart({
			opencodeIdleTimeoutMs: pollingGraceMs,
			startupTimeoutMs: 60_000,
			serviceEnvironment,
		});
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"Background message reads",
			instanceId,
			"opencode",
		);
		// The first turn starts OpenCode and creates the session the poller reads;
		// selecting it again starts the fallback poller.
		await browser.send(sessionId, "first", 60_000);
		await browser.view(sessionId);
		const cursor = fixture.opencodeRequests().length;
		const idleSince = Date.now();
		const backgroundRequests = () => fixture.opencodeRequests().slice(cursor);
		const messageReads = () =>
			backgroundRequests().filter(
				({ method, url }) =>
					method === "GET" &&
					url.split("?")[0] === `/session/${sessionId}/message`,
			);
		const fallbackPollingObserved = () => {
			const reads = messageReads();
			const first = reads[0];
			const last = reads.at(-1);
			return (
				reads.length >= 3 &&
				first !== undefined &&
				last !== undefined &&
				last.at - first.at >= 2 * 750
			);
		};
		const messageReadsUseSessionDirectory = () =>
			messageReads().every(({ directory, url }) => {
				const queryDirectory = new URL(
					url,
					"http://opencode.test",
				).searchParams.get("directory");
				return (
					(queryDirectory ??
						(directory ? decodeURIComponent(directory) : undefined)) ===
					fixture.projectDir
				);
			});
		let stopped: Awaited<ReturnType<typeof idleStopped>> | undefined;
		let stayedStopped = false;
		try {
			// Keeping the session selected keeps the 750ms fallback poller alive.
			// No user action follows the first turn, so these reads must not renew demand.
			await vi.waitFor(() => expect(fallbackPollingObserved()).toBe(true), {
				timeout: pollingGraceMs,
				interval: 100,
			});
			stopped = await idleStopped(
				fixture,
				browser,
				Math.max(1, 2 * pollingGraceMs + 1_000 - (Date.now() - idleSince)),
			);
			await vi.waitFor(
				async () => expect(await status(browser)).toBe("stopped"),
				{
					timeout: Math.max(
						1,
						2 * pollingGraceMs + 1_000 - (Date.now() - idleSince),
					),
				},
			);
			stopped = { ...stopped, status: await status(browser) };
			expect(stopped).toMatchObject({
				livePids: [],
				openStreams: [],
				status: "stopped",
				spawned: 1,
			});
			expect(messageReadsUseSessionDirectory()).toBe(true);
			expect(backgroundRequests().every(({ method }) => method === "GET")).toBe(
				true,
			);
			await waitForPolls(2 * 750);
			stayedStopped =
				spawned(fixture).length === 1 &&
				livePids(fixture).length === 0 &&
				(await status(browser)) === "stopped";
			expect(stayedStopped).toBe(true);
		} finally {
			evidence["backgroundRequests"] = backgroundRequests();
			mkdirSync("test-results", { recursive: true });
			writeFileSync(
				"test-results/82tn7-idle-message-polling.json",
				JSON.stringify(
					{
						ticket: "conduit-test-82tn.7",
						server: fixture.proof().buildIdentity.server,
						session: "<S1>",
						project: "<ROOT>",
						fallbackPollingObserved: fallbackPollingObserved(),
						messageReadsUseSessionDirectory: messageReadsUseSessionDirectory(),
						noNewUserDemand: backgroundRequests().every(
							({ method }) => method === "GET",
						),
						stoppedWithinGraceWindow: stopped !== undefined,
						noProcessesOrStreamsRemain:
							stopped?.livePids.length === 0 &&
							stopped.openStreams.length === 0,
						stayedStoppedWhileViewed: stayedStopped,
					},
					null,
					2,
				),
			);
		}
	}, 120_000);

	it("is held up by a busy session, a pending permission and a pending question, each on its own", async () => {
		const fixture = await start("blockers");
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"Blockers",
			instanceId,
			"opencode",
		);
		// The first turn creates the OpenCode session the permission and question belong to.
		await browser.send(sessionId, "first", 60_000);
		await fixture.setOpenCodeStatus(fixture.projectDir, sessionId, {
			type: "busy",
		});
		evidence["busy"] = await keptRunning(fixture, browser);

		await fixture.addOpenCodePrompt("permission", fixture.projectDir, {
			id: "pa8-permission",
			sessionID: sessionId,
			permission: "bash",
			patterns: ["echo idle"],
			metadata: {},
			always: [],
		});
		const permission = await browser.waitFor(
			(message) =>
				message["type"] === "permission_pending" &&
				fixture.providerRequestIdForPrompt(String(message["requestId"])) ===
					"pa8-permission",
		);
		await fixture.setOpenCodeStatus(fixture.projectDir, sessionId, {
			type: "idle",
		});
		evidence["permission"] = await keptRunning(fixture, browser);

		await fixture.addOpenCodePrompt("question", fixture.projectDir, {
			id: "pa8-question",
			sessionID: sessionId,
			questions: [
				{
					question: "Proceed?",
					header: "Proceed",
					options: [{ label: "Yes" }],
				},
			],
		});
		const question = await browser.waitFor(
			(message) =>
				message["type"] === "question_pending" &&
				fixture.providerRequestIdForPrompt(String(message["toolId"])) ===
					"pa8-question",
		);
		await browser.answerApproval(permission, "allow");
		evidence["question"] = await keptRunning(fixture, browser);

		await browser.rejectQuestion(question);
		const stopped = await idleStopped(fixture, browser);
		evidence["stopped"] = stopped;
		expect(stopped).toMatchObject({
			livePids: [],
			openStreams: [],
			spawned: 1,
		});
	}, 180_000);

	it("keeps running through a dropped busy event and stops late after a dropped idle event", async () => {
		const fixture = await start("dropped-events");
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"Dropped",
			instanceId,
			"opencode",
		);
		await fixture.dropOpenCodeEvents([
			{ type: "session.status", status: "busy" },
		]);
		const busyAt = Date.now();
		await fixture.setOpenCodeStatus(fixture.projectDir, sessionId, {
			type: "busy",
		});
		evidence["droppedBusy"] = await keptRunning(fixture, browser);
		// Only the grace expiry's reconcile could have seen the busy session.
		const statusReads = () =>
			fixture
				.opencodeRequests()
				.filter(
					({ method, url, at }) =>
						method === "GET" &&
						url.split("?")[0] === "/session/status" &&
						at > busyAt + graceMs,
				);
		await vi.waitFor(() => expect(statusReads().length).toBeGreaterThan(0), {
			timeout: 5000,
			interval: 20,
		});

		await fixture.dropOpenCodeEvents([
			{ type: "session.status", status: "idle" },
		]);
		const idleAt = Date.now();
		await fixture.setOpenCodeStatus(fixture.projectDir, sessionId, {
			type: "idle",
		});
		const stopped = await idleStopped(fixture, browser);
		evidence["droppedIdle"] = { ...stopped, stopAfterMs: stopped.at - idleAt };
		expect(stopped).toMatchObject({
			livePids: [],
			openStreams: [],
			spawned: 1,
		});
		expect(stopped.at - idleAt).toBeGreaterThanOrEqual(graceMs);
		expect(fixture.opencodeDroppedEvents()).toEqual(
			["busy", "idle"].map((type) =>
				expect.objectContaining({
					payload: expect.objectContaining({
						type: "session.status",
						properties: expect.objectContaining({ status: { type } }),
					}),
				}),
			),
		);
	}, 120_000);

	it("recovers an unviewed busy survivor and its pending permission after restart, and conduit stop ends it", async () => {
		const fixture = await start("rqbc-2-unviewed-busy");
		evidence["ticket"] = "conduit-test-rqbc.2";
		const first = await fixture.connect();
		const sessionId = await first.createSession(
			"Survivor",
			instanceId,
			"opencode",
		);
		await fixture.setOpenCodeStatus(fixture.projectDir, sessionId, {
			type: "busy",
		});
		await vi.waitFor(() =>
			expect(persistedRecovery(fixture, sessionId).session?.status).toBe(
				"busy",
			),
		);
		await first.close();
		await fixture.terminate();
		const survivor = livePids(fixture);
		expect(survivor).toHaveLength(3);

		// The ask arrives during downtime. Only startup recovery can discover it
		// before any browser attaches, and no OpenCode use may be needed.
		await fixture.addOpenCodePrompt("permission", fixture.projectDir, {
			id: "rqbc-2-survivor-permission",
			sessionID: sessionId,
			permission: "bash",
			patterns: ["echo recovery"],
			metadata: {},
			always: [],
		});
		await fixture.restart({ skipBrowserProbe: true, serviceEnvironment });
		await vi.waitFor(
			() =>
				expect(persistedRecovery(fixture, sessionId).pending).toEqual([
					{
						id: fixture.promptIdForProviderRequest(
							"rqbc-2-survivor-permission",
						),
						type: "permission",
					},
				]),
			{ timeout: 15_000, interval: 20 },
		);
		await waitForPolls();
		evidence["unviewed"] = {
			waitMs: pastGraceMs,
			graceMs,
			livePids: livePids(fixture),
			spawned: spawned(fixture).length,
			persisted: persistedRecovery(fixture, sessionId),
		};
		expect(livePids(fixture)).toEqual(survivor);
		expect(spawned(fixture)).toHaveLength(1);
		await vi.waitFor(() =>
			expect(persistedRecovery(fixture, sessionId).pending).toEqual([
				{
					id: fixture.promptIdForProviderRequest("rqbc-2-survivor-permission"),
					type: "permission",
				},
			]),
		);
		const browser = await fixture.connect();
		evidence["recoveredPermission"] = await browser.waitFor(
			(message) =>
				message["type"] === "permission_pending" &&
				fixture.providerRequestIdForPrompt(String(message["requestId"])) ===
					"rqbc-2-survivor-permission",
		);
		evidence["readopted"] = await keptRunning(fixture, browser);
		expect(livePids(fixture)).toEqual(survivor);

		const stop = await fixture.runCli(["stop"]);
		expect(stop.code).toBe(0);
		await fixture.waitForExit();
		await vi.waitFor(() => expect(livePids(fixture)).toEqual([]), {
			timeout: 15_000,
		});
		evidence["conduitStop"] = {
			code: stop.code,
			survivor,
			livePids: livePids(fixture),
		};
	}, 120_000);

	it.each([
		"permission",
		"question",
	] as const)("recovers an unviewed idle survivor awaiting a %s after restart", async (kind) => {
		const fixture = await start(`rqbc-2-unviewed-${kind}`);
		evidence["ticket"] = "conduit-test-rqbc.2";
		const first = await fixture.connect();
		const sessionId = await first.createSession(
			"Awaiting input",
			instanceId,
			"opencode",
		);
		const id = `rqbc-2-persisted-${kind}`;
		await fixture.addOpenCodePrompt(kind, fixture.projectDir, {
			id,
			sessionID: sessionId,
			...(kind === "permission"
				? {
						permission: "bash",
						patterns: ["echo recovery"],
						metadata: {},
						always: [],
					}
				: {
						questions: [
							{
								question: "Proceed?",
								header: "Proceed",
								options: [{ label: "Yes" }],
							},
						],
					}),
		});
		await first.waitFor(
			(message) =>
				message["type"] === `${kind}_pending` &&
				fixture.providerRequestIdForPrompt(
					String(message["requestId"] ?? message["toolId"]),
				) === id,
		);
		expect(persistedRecovery(fixture, sessionId)).toEqual({
			session: { status: "idle" },
			pending: [{ id: fixture.promptIdForProviderRequest(id), type: kind }],
		});
		await first.close();
		await fixture.terminate();
		const survivor = livePids(fixture);
		await fixture.restart({ skipBrowserProbe: true, serviceEnvironment });
		await waitForPolls();
		evidence["unviewed"] = {
			waitMs: pastGraceMs,
			graceMs,
			livePids: livePids(fixture),
			spawned: spawned(fixture).length,
			persisted: persistedRecovery(fixture, sessionId),
		};
		expect(livePids(fixture)).toEqual(survivor);
		expect(livePids(fixture)).toHaveLength(3);
		expect(spawned(fixture)).toHaveLength(1);
		const browser = await fixture.connect();
		evidence["recoveredPrompt"] = await browser.waitFor(
			(message) =>
				message["type"] === `${kind}_pending` &&
				fixture.providerRequestIdForPrompt(
					String(message["requestId"] ?? message["toolId"]),
				) === id,
		);
	}, 120_000);
});
