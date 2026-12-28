// An external OpenCode restarted at the same URL ends its old label (conduit-test-819ve.23), and
// one that dies for good is recorded lost with no later event (conduit-test-819ve.24), over the
// process harness and a real OpenCode the test runs on a dynamic loopback port. How it could fail:
// 1. the restarted server's events keep the old label, so the pending question stays open forever;
// 2. a daemon restart forgets the label, so an answer to the live process's question is refused as
//    meant for a gone process;
// 3. the label is not the listener's (pid, startedAt), so conduit cannot tell the two apart;
// 4. the question row ends by anything but process loss, or never;
// 5. a server killed and never restarted leaves its question open, live or while the daemon is down;
// 6. its loss is recorded twice, or under a label other than the one its process_started carried.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonConfig } from "../../../src/lib/daemon/config-persistence.js";
import { listenerOn } from "../../../src/lib/domain/persistence/Services/port-watcher.js";
import { openCodePromptProcessId } from "../../../src/lib/provider/opencode-process-identity.js";
import { dieWithWorker } from "../../helpers/die-with-worker.js";
import {
	serveLoopbackModel,
	toolCall,
} from "../../helpers/opencode-loopback.js";
import { ProcessHarness } from "../../helpers/process-harness.js";
import { resolveRealOpenCode } from "../../helpers/real-opencode.js";

const instanceId = "external-test";
const callQuestion = {
	questions: [
		{
			question: "Continue after the restart?",
			header: "Restart",
			options: [{ label: "Continue", description: "Go on" }],
			multiple: false,
		},
	],
};

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			probe.close(() =>
				typeof address === "object" && address
					? resolve(address.port)
					: reject(new Error("No port")),
			);
		});
	});

/** A real OpenCode on `port`, keeping its sessions in `data` across restarts. */
const serveOpenCode = async (port: number, data: string, config: object) => {
	const server = spawn(
		resolveRealOpenCode(),
		["serve", "--port", String(port), "--hostname", "127.0.0.1"],
		{
			env: {
				...process.env,
				HOME: data,
				XDG_DATA_HOME: join(data, "data"),
				XDG_CONFIG_HOME: join(data, "config"),
				XDG_STATE_HOME: join(data, "state"),
				XDG_CACHE_HOME: join(data, "cache"),
				OPENCODE_SERVER_PASSWORD: "",
				OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
			},
			stdio: "ignore",
		},
	);
	dieWithWorker(server);
	// test-waits-allow polling: the real server takes a while to listen.
	await vi.waitFor(
		async () => {
			const response = await fetch(`http://127.0.0.1:${port}/global/health`, {
				signal: AbortSignal.timeout(2_000),
			});
			expect(response.ok).toBe(true);
		},
		{ timeout: 60_000, interval: 250 },
	);
	return server;
};

const kill = (server: ChildProcess) =>
	new Promise<void>((done) => {
		if (server.exitCode !== null || server.signalCode !== null) return done();
		server.once("exit", () => done());
		server.kill("SIGKILL");
	});

describe("an external OpenCode", () => {
	let harness: ProcessHarness | undefined;
	let model: Server | undefined;
	const servers: ChildProcess[] = [];
	let data: string | undefined;
	afterEach(async () => {
		await harness?.dispose();
		harness = undefined;
		await Promise.all(servers.splice(0).map(kill));
		await new Promise<void>((done) =>
			model ? model.close(() => done()) : done(),
		);
		model = undefined;
		if (data) rmSync(data, { recursive: true, force: true });
		data = undefined;
	});

	const until = (check: () => void, timeout = 30_000) =>
		// test-waits-allow polling: the daemon writes its store from another process.
		vi.waitFor(check, { timeout, interval: 100 });
	const writeArtifact = (name: string, artifact: object) => {
		mkdirSync("test-results", { recursive: true });
		writeFileSync(
			`test-results/${name}.json`,
			JSON.stringify({ opencode: resolveRealOpenCode(), ...artifact }, null, 2),
		);
	};

	/** A daemon with a real OpenCode registered as external, and one session on it. */
	const start = async () => {
		const requests: Parameters<typeof serveLoopbackModel>[0] = [];
		// Each prompt asks a question; its answer ends the turn.
		const served = await serveLoopbackModel(requests, "Restart", (request) =>
			request.messages.at(-1)?.role === "user"
				? toolCall("question", callQuestion)
				: { role: "assistant", content: "Done." },
		);
		model = served.model;
		const folder = realpathSync(
			mkdtempSync(join(tmpdir(), "opencode-external-")),
		);
		data = folder;
		const port = await freePort();
		const serve = async () => {
			servers.push(await serveOpenCode(port, folder, served.config));
		};
		await serve();

		const fixture = ProcessHarness.create();
		harness = fixture;
		writeFileSync(
			join(fixture.configDir, "daemon.json"),
			JSON.stringify({
				avatar: { kind: "initial" },
				port: 0,
				pinHash: null,
				tls: false,
				debug: false,
				keepAwake: false,
				projects: [],
				instances: [
					{
						id: instanceId,
						name: "External test",
						port,
						managed: false,
						driver: "opencode",
						url: `http://127.0.0.1:${port}`,
					},
				],
			} satisfies DaemonConfig),
		);
		await fixture.restart();
		const browser = await fixture.connect();
		const sessionId = await browser.createSession(
			"External restart",
			instanceId,
			"opencode",
			{ modelProviderId: "pages", modelId: "main" },
		);
		const ask = (text: string) =>
			Effect.runPromise(
				browser.rpc["input.submit"]({
					sessionId,
					originId: browser.originId,
					inputId: randomUUID(),
					delivery: "queue",
					text,
				}),
			);
		const runnerIds = (db: Database.Database, type: string) =>
			db
				.prepare(
					"SELECT json_extract(data, '$.runnerId') AS runnerId FROM events WHERE session_id = ? AND type = ? ORDER BY sequence",
				)
				.all(sessionId, type)
				.map((row) => (row as { runnerId: string }).runnerId);
		const read = () => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				return {
					started: runnerIds(db, "evidence.process_started"),
					lost: runnerIds(db, "evidence.process_lost"),
					questions: db
						.prepare(
							"SELECT p.ended_by AS endedBy, p.status FROM message_parts p JOIN messages m ON m.id = p.message_id WHERE m.session_id = ? AND p.type = 'tool' AND p.call_id = 'call_question' ORDER BY m.created_at, p.rowid",
						)
						.all(sessionId) as { endedBy: string | null; status: string }[],
					pending: db
						.prepare(
							"SELECT status, provider_process_id AS processId FROM pending_approvals WHERE session_id = ? AND type = 'question' ORDER BY rowid",
						)
						.all(sessionId) as { status: string; processId: string }[],
				};
			} finally {
				db.close();
			}
		};
		/** The label conduit must give the process listening on the port now. */
		const listenerLabel = async () => {
			const live = await Effect.runPromise(listenerOn(port));
			if (!live) throw new Error(`Nothing listens on ${port}`);
			return openCodePromptProcessId(
				instanceId,
				`listener:${live.server.pid}:${live.server.startedAt}`,
			);
		};
		/** Asks a question and waits until it is pending under the live process's label. */
		const askPending = async () => {
			await ask("Ask me whether to continue.");
			const label = await listenerLabel();
			await until(() =>
				expect(read()).toMatchObject({
					questions: [{ endedBy: null }],
					pending: [{ status: "pending", processId: label }],
				}),
			);
			return label;
		};
		const killServer = async () => {
			const [old] = servers.splice(0);
			if (old) await kill(old);
		};
		/** A restarted daemon with the session's project open again. */
		const restartDaemon = async () => {
			await fixture.restart();
			const reconnected = await fixture.connect();
			await reconnected.view(sessionId);
			return reconnected;
		};
		return {
			fixture,
			sessionId,
			ask,
			read,
			listenerLabel,
			askPending,
			serve,
			killServer,
			restartDaemon,
		};
	};

	it("restarted at the same URL ends the old process's pending question as lost, labels the new process anew, and keeps that label across a daemon restart", async () => {
		const external = await start();
		const { read } = external;
		const first = await external.askPending();
		const asked = read();
		expect(asked.started).toEqual([first]);

		// The same URL, a new process: the old label's question ends as lost, and the new process's
		// first event labels it anew. The Run Ledger resolves the question at the old label's loss
		// (5dwwx.49), so that resolution can land before the new label.
		await external.killServer();
		await external.serve();
		const second = await external.listenerLabel();
		expect(second).not.toBe(first);
		await until(() =>
			expect(read()).toMatchObject({
				started: [first, second],
				questions: [{ endedBy: "lost" }],
				pending: [
					{ processId: first, status: expect.not.stringMatching(/^pending$/) },
				],
			}),
		);
		const restarted = read();

		// The new process asks again, under its own label.
		await external.ask("Ask me again.");
		await until(() =>
			expect(read().pending.at(-1)).toEqual({
				status: "pending",
				processId: second,
			}),
		);

		// A daemon restart keeps that label, so the answer reaches the process that asked.
		await external.fixture.terminate();
		const browser = await external.restartDaemon();
		const card = await browser.waitFor(
			(message) =>
				message["type"] === "question_pending" &&
				message["sessionId"] === external.sessionId,
		);
		await browser.answerQuestion(card, { "0": "Continue" });
		await until(() =>
			expect(read()).toMatchObject({
				questions: [
					{ endedBy: "lost" },
					{ endedBy: null, status: "completed" },
				],
			}),
		);
		const answered = read();
		expect(new Set(answered.started)).toEqual(new Set([first, second]));
		expect(answered.pending.map(({ status }) => status)).not.toContain(
			"pending",
		);

		writeArtifact("819ve-23-external-opencode-restart", {
			ticket: "conduit-test-819ve.23",
			labels: { first, second },
			asked,
			restarted,
			answered,
		});
	});

	it("killed and never restarted ends its pending question as lost, with no later event", async () => {
		const external = await start();
		const label = await external.askPending();
		const asked = external.read();

		await external.killServer();
		await until(() =>
			expect(external.read()).toMatchObject({
				questions: [{ endedBy: "lost" }],
				lost: [label],
			}),
		);
		const lost = external.read();
		expect(lost.started).toEqual([label]);

		writeArtifact("819ve-24-external-opencode-lost-live", {
			ticket: "conduit-test-819ve.24",
			label,
			asked,
			lost,
		});
	});

	it("killed while the daemon is down ends its pending question as lost when the daemon starts", async () => {
		const external = await start();
		const label = await external.askPending();
		const asked = external.read();

		await external.fixture.terminate();
		await external.killServer();
		expect(external.read()).toMatchObject({
			questions: [{ endedBy: null }],
			lost: [],
		});
		await external.restartDaemon();
		await until(() =>
			expect(external.read()).toMatchObject({
				questions: [{ endedBy: "lost" }],
				lost: [label],
			}),
		);
		const lost = external.read();

		writeArtifact("819ve-24-external-opencode-lost-at-startup", {
			ticket: "conduit-test-819ve.24",
			label,
			asked,
			lost,
		});
	});
});
