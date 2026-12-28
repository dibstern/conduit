import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { COMMAND_RECEIPTS_AS_READ } from "../../../src/lib/provider/orchestration-read-model.js";
import {
	makeProductionProcessTable,
	makePsProcessAdapter,
	ProcessStart,
	sameProcess,
} from "../../../src/lib/provider/runner/process-table.js";
import type { RunnerMember } from "../../../src/lib/provider/runner/runner-receipts.js";
import { isRecord } from "../../../src/lib/utils.js";
import {
	ProcessHarness,
	responseChunks,
} from "../../helpers/process-harness.js";
import { readAppendedText } from "../../helpers/read-appended-text.js";

const dist = process.env["CONDUIT_TEST_DIST"] ?? "dist";
const processTable = makeProductionProcessTable();
// Copy the old release's schema so expanding today's outcome union cannot hide a downgrade failure.
const PreviousSignalLog = Schema.fromJsonString(
	Schema.Array(
		Schema.Struct({
			signal: Schema.Literals(["SIGTERM", "SIGKILL"]),
			at: Schema.optionalKey(Schema.Number),
			target: Schema.Number.check(Schema.isInt()),
			members: Schema.Array(
				Schema.Struct({
					pid: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
					startTime: Schema.NonEmptyString,
				}),
			),
			outcome: Schema.Literals(["delivered", "refused", "failed"]),
		}),
	),
);
// Keep the previous release's row/JSON shapes independent of the new start schema.
const PreviousMember = Schema.Struct({
	pid: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
	startTime: Schema.NonEmptyString,
});
const PreviousRetirementRow = Schema.Struct({
	runner_id: Schema.NonEmptyString,
	session_id: Schema.String,
	role: Schema.Literals(["serving", "candidate"]),
	driver_kind: Schema.NonEmptyString,
	pid: Schema.NullOr(PreviousMember.fields.pid),
	start_time: Schema.NullOr(Schema.NonEmptyString),
	retired_at: Schema.Number.check(
		Schema.isInt(),
		Schema.isGreaterThanOrEqualTo(0),
	),
	signalled: Schema.Literals([0, 1]),
	retirement_state: Schema.Literals(["Watching", "Complete"]),
	signal_state: Schema.Literals(["None", "TermSent", "KillSent"]),
	signal_members: Schema.fromJsonString(Schema.Array(PreviousMember)),
	signal_sent_members: Schema.fromJsonString(Schema.Array(PreviousMember)),
	reaper_pid: Schema.NullOr(PreviousMember.fields.pid),
	reaper_start_time: Schema.NullOr(Schema.NonEmptyString),
	member_snapshot: Schema.fromJsonString(Schema.Array(PreviousMember)),
	signal_log: PreviousSignalLog,
	stop_state: Schema.Literals([
		"Requested",
		"Escalating",
		"Escalated",
		"Gone",
		"Settled",
	]),
	stop_reason: Schema.String,
	stop_started_at: Schema.NullOr(Schema.Number),
});

function installForcedStopFixture(harness: ProcessHarness): void {
	// Hold only the selected runner's control transport. Its sends and SDK
	// events still run, as do OS signals unless this test simulates failed kill.
	appendFileSync(
		join(harness.root, "runner-identity-fixture.mjs"),
		`
import { appendFileSync as d1Append } from "node:fs";
const { Effect: D1Effect } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("effect")).href)});
const { readRunnerStopSnapshot: d1Snapshot } = await import(${JSON.stringify(new URL("../../fixtures/runner-stop-proof.ts", import.meta.url).href)});
const d1Selection = join(root, "d1-selected-pid");
const d1Record = (kind, fields = {}) => d1Append(join(root, "d1-stop-proof.jsonl"), JSON.stringify({ kind, at: Date.now(), pid: process.pid, ...fields }) + "\\n");
const d1Selected = pid => existsSync(d1Selection) && [JSON.parse(readFileSync(d1Selection, "utf8")).pid, JSON.parse(readFileSync(d1Selection, "utf8")).descendantPid].includes(Math.abs(pid));
const d1Cursor = () => {
  const selected = JSON.parse(readFileSync(d1Selection, "utf8"));
  return d1Snapshot(${JSON.stringify(harness.daemonStorePath())}, selected.runnerId, selected.pid);
};
let d1Observations = 0;
let d1UnreadableReaper;
let d1ProcessTable;
globalThis[Symbol.for("d1-wrap-process-table")] = table => {
  d1ProcessTable = table;
  if (!table.observe) return table;
  const identify = table.identify.bind(table);
  table.identify = pids => {
    const seen = identify(pids);
    return d1UnreadableReaper !== undefined && pids.includes(d1UnreadableReaper)
      ? new Map(seen).set(d1UnreadableReaper, { state: "unknown" })
      : seen;
  };
  const observe = table.observe.bind(table);
  const signal = table.signal.bind(table);
  table.observe = query => D1Effect.suspend(() => {
    if (!d1Selected(query.pgid)) return observe(query);
    const observation = ++d1Observations;
    d1Record("process-observe-start", { observation, pgid: query.pgid, retirement: d1Cursor() });
    const control = JSON.parse(readFileSync(d1Selection, "utf8"));
    if (control.crash === "before-first-observe") {
      writeFileSync(d1Selection, JSON.stringify({ ...control, crash: undefined, consumedCrash: "before-first-observe" }));
      d1Record("crash-cut", { stage: "before-first-observe", target: control.pid, retirement: d1Cursor() });
      process.kill(process.pid, "SIGKILL");
    }
    return observe(query).pipe(D1Effect.tap(result => D1Effect.sync(() => {
      d1Record("process-observed", { observation, pgid: query.pgid, group: result.group, processes: [...result.processes], retirement: d1Cursor() });
    })));
  });
  table.signal = (target, signalName) => {
    const selected = d1Selected("group" in target ? target.group : target.process.pid);
    if (selected) d1Record("process-signal-snapshot", { observation: d1Observations, target, signal: signalName, retirement: d1Cursor() });
    const outcome = signal(target, signalName);
    if (selected) d1Record("process-signalled", { observation: d1Observations, target, signal: signalName, outcome });
    return outcome;
  };
  return table;
};
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (/\\/process-table\\.(js|ts)$/.test(url)) return {
      ...loaded,
      source: Buffer.from(loaded.source).toString().replaceAll("makeProductionProcessTable", "d1MakeProductionProcessTable") +
        '\\nexport function makeProductionProcessTable(...args) { return globalThis[Symbol.for("d1-wrap-process-table")](d1MakeProductionProcessTable(...args)); }',
    };
    return loaded;
  },
});
const { RunnerSocket: D1Socket } = await import(${JSON.stringify(pathToFileURL(resolve(dist ? join(dist, "src/lib/provider/runner/runner-protocol.js") : "src/lib/provider/runner/runner-protocol.ts")).href)});
const d1Write = D1Socket.prototype.write;
D1Socket.prototype.write = function(message) {
  if (message.type === "hello" && message.reaper && existsSync(join(root, "d1-legacy-start"))) delete message.reaper.startKey;
  if (message.type === "hello") d1Record("hello", { hello: message, startTime: childProcess.execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim() });
  return d1Write.call(this, message);
};
if (/claude-session-runner\\.(js|ts)$/.test(process.argv[1] ?? "")) {
  setTimeout(() => process.exit(0), 120_000).unref();
  d1Record("runner-fixture-started", { startTime: childProcess.execFileSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim() });
  const reaperFailure = existsSync(join(root, "d1-reaper-failure")) ? readFileSync(join(root, "d1-reaper-failure"), "utf8") : undefined;
  const reaperSpawn = childProcess.spawn;
  childProcess.spawn = function(file, args, options) {
    const isReaper = file === "/bin/sh" && args?.includes("runner-reaper");
    if (isReaper && reaperFailure === "spawn-failure") {
      class ReaperSpawnFailure extends Error { code = "ENOENT"; }
      throw new ReaperSpawnFailure("Fixture reaper spawn failure");
    }
    const child = reaperSpawn(file, args, isReaper && reaperFailure === "wrong-group" ? { ...options, detached: true } : options);
    if (isReaper) {
      child.once("spawn", () => {
        try { d1Record("reaper-spawned", { childPid: child.pid, startTime: childProcess.execFileSync("ps", ["-o", "lstart=", "-p", String(child.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim() }); }
        catch { d1Record("reaper-exited-before-identity", { childPid: child.pid }); }
      });
      if (reaperFailure === "identity-failure") d1UnreadableReaper = child.pid;
    }
    return child;
  };
  syncBuiltinESMExports();
  process.on("SIGUSR1", () => {
    // Bound the child's lifetime even if the test fails before capturing its identity.
    const control = JSON.parse(readFileSync(d1Selection, "utf8"));
    const childSource = function() {
      const { spawn } = require("node:child_process");
      process.on("SIGTERM", () => {});
      setTimeout(() => process.exit(0), 120_000);
      let fork = () => {};
      // A steady fork workload uses the existing heartbeat, without a spawn storm.
      setInterval(() => fork(), 1000);
      if (process.env.D1_FORKING !== "1") return process.send({ ready: true });
      let forking = true;
      let pending = false;
      const children = [];
      process.on("SIGUSR2", () => { forking = false; process.send({ stopped: true }); });
      fork = () => {
        if (!forking || pending) return;
        pending = true;
        const grandchild = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); process.on("disconnect", () => process.exit(0)); setInterval(() => {}, 1000); process.send({ ready: true });'], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
        grandchild.once("message", () => {
          pending = false;
          children.push(grandchild);
          if (children.length > 4) children.shift().kill("SIGKILL");
          process.send({ ready: true, grandchildPid: grandchild.pid });
        });
      };
      fork();
    };
    const child = childProcess.spawn(process.execPath, ["-e", "(" + childSource.toString() + ")()"], {
      stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, NODE_OPTIONS: "", D1_FORKING: control.forking ? "1" : "0" },
    });
    child.on("message", message => {
      if (message.grandchildPid) {
        const seen = d1ProcessTable.identify([message.grandchildPid]).get(message.grandchildPid);
        if (seen?.state !== "running") throw new Error("Fixture grandchild identity unavailable");
        d1Record("grandchild-started", { childPid: message.grandchildPid, startTime: seen.startTime });
      }
      if (message.stopped) process.send?.({ channel: "conduit-process-test", kind: "runner-command", commandId: String(process.pid), type: "d1-forking-stopped" });
    });
    child.once("message", () => {
      d1Record("child-started", { childPid: child.pid, startTime: childProcess.execFileSync("ps", ["-o", "lstart=", "-p", String(child.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim() });
      process.send?.({ channel: "conduit-process-test", kind: "runner-command", commandId: String(process.pid), type: "d1-child-ready" });
    });
  });
  const emit = process.emit;
  process.emit = function(event, ...args) {
    if (event === "SIGTERM" && d1Selected(process.pid)) {
      if (JSON.parse(readFileSync(d1Selection, "utf8")).leaderExits) {
        d1Record("leader-exit", { signal: "SIGTERM" });
        process.exit(0);
      }
      d1Record("ignored-signal", { signal: "SIGTERM" });
      return true;
    }
    return emit.call(this, event, ...args);
  };
} else {
  const write = D1Socket.prototype.write;
  let selectedSocket;
  D1Socket.prototype.write = function(message) {
    if (message.type === "command" && existsSync(d1Selection) && JSON.parse(readFileSync(d1Selection, "utf8")).holdEverySocket) selectedSocket = this;
    if (message.type === "command" && message.command.type === "send-turn" && existsSync(d1Selection) && message.command.input.sessionId === JSON.parse(readFileSync(d1Selection, "utf8")).sessionId) selectedSocket = this;
    if (this === selectedSocket && message.type === "command" && existsSync(d1Selection)) {
      const control = JSON.parse(readFileSync(d1Selection, "utf8"));
      if (message.command.type === "shutdown") {
        d1Record("shutdown-snapshot", { retirement: d1Cursor(), observation: d1Observations });
        if (control.forking) process.kill(control.descendantPid, "SIGUSR2");
      }
      if (message.command.type === "shutdown" && control.crash === "before-shutdown") {
        writeFileSync(d1Selection, JSON.stringify({ ...control, crash: undefined, consumedCrash: "before-shutdown" }));
        d1Record("crash-cut", { stage: "before-shutdown", target: control.pid });
        process.kill(process.pid, "SIGKILL");
        return;
      }
      if (message.command.type === "interrupt" || message.command.type === "end-session" || message.command.type === "shutdown") {
        d1Record("held-command", { type: message.command.type });
        return;
      }
    }
    return write.call(this, message);
  };
  const kill = process.kill;
  process.kill = function(pid, signal) {
    if (signal !== 0 && d1Selected(pid)) d1Record("signal", { childPid: pid, signal });
    const control = existsSync(d1Selection) ? JSON.parse(readFileSync(d1Selection, "utf8")) : {};
    const crash = stage => {
      if (control.crash !== stage || !d1Selected(pid)) return;
      writeFileSync(d1Selection, JSON.stringify({ ...control, crash: undefined, consumedCrash: stage }));
      d1Record("crash-cut", { stage, target: pid, signal });
      kill.call(process, process.pid, "SIGKILL");
    };
    if (signal === "SIGTERM") crash("before-term");
    if (signal === "SIGKILL" && d1Selected(pid) && control.crash === "refused-kill") {
      writeFileSync(d1Selection, JSON.stringify({ ...control, crash: undefined, consumedCrash: "refused-kill" }));
      d1Record("refused-kill", { target: pid, signal });
      setImmediate(() => kill.call(process, process.pid, "SIGKILL"));
      class RefusedSignal extends Error { code = "EPERM"; }
      throw new RefusedSignal("Fixture refused the first KILL");
    }
    if (signal === "SIGKILL" && d1Selected(pid) && control.surviveSigkill) {
      d1Record("refused-kill", { target: pid, signal });
      return true;
    }
    const delivered = kill.call(process, pid, signal);
    if (signal === "SIGTERM") crash("during-grace");
    if (signal === "SIGKILL") crash("after-kill");
    return delivered;
  };
  const spawn = childProcess.spawn;
  childProcess.spawn = function(...args) {
    const child = spawn(...args);
    if (args[1]?.some(arg => /claude-session-runner\\.(js|ts)$/.test(arg))) child.once("exit", (code, signal) => {
      d1Record("exit", { childPid: child.pid, code, signal });
      process.send?.({ channel: "conduit-process-test", kind: "runner-command", commandId: String(child.pid), type: "d1-exit-" + signal });
    });
    return child;
  };
  syncBuiltinESMExports();
}
`,
	);
}

function cursor(harness: ProcessHarness, runnerId: string) {
	const db = new Database(harness.daemonStorePath(), { readonly: true });
	try {
		return db
			.prepare(
				"SELECT sequence, attachment_id, retired_at, pid, start_time, reaper_pid, reaper_start_time, member_snapshot, signal_log, stop_state, stop_reason FROM claude_runner_cursors WHERE runner_id = ?",
			)
			.get(runnerId) as
			| {
					sequence: number;
					attachment_id: string;
					retired_at: number | null;
					pid: number | null;
					start_time: string | null;
					reaper_pid: number | null;
					reaper_start_time: string | null;
					member_snapshot: string;
					signal_log: string;
					stop_state: string | null;
					stop_reason: string | null;
			  }
			| undefined;
	} finally {
		db.close();
	}
}

function runnerRuns(harness: ProcessHarness, runnerId: string) {
	const db = new Database(harness.daemonStorePath(), { readonly: true });
	try {
		return db
			.prepare(
				`SELECT run.id, run.runner_id, run.held_transmission, run.status, run.started_at, run.completed_at,
					command.command_id, command.status AS command_status, receipt.status AS receipt_status, turn.state AS turn_state
				FROM provider_runs run
				LEFT JOIN provider_command_outbox command ON command.run_id = run.id AND command.effect_type = 'send_turn'
				LEFT JOIN ${COMMAND_RECEIPTS_AS_READ} receipt ON receipt.command_id = command.command_id
				LEFT JOIN turns turn ON turn.run_id = run.id
				WHERE run.runner_id = ? ORDER BY run.requested_at, run.id`,
			)
			.all(runnerId) as Array<{
			id: string;
			runner_id: string;
			held_transmission: number | null;
			status: string;
			started_at: number | null;
			completed_at: number | null;
			command_id: string | null;
			command_status: string | null;
			receipt_status: string | null;
			turn_state: string | null;
		}>;
	} finally {
		db.close();
	}
}

async function expectRunSettled(
	harness: ProcessHarness,
	runnerId: string,
	runId: string,
) {
	let settled: ReturnType<typeof runnerRuns>[number] | undefined;
	await vi.waitFor(
		() => {
			const runs = runnerRuns(harness, runnerId);
			settled = runs.find((run) => run.id === runId);
			assert(settled);
			expect(["error", "interrupted"]).toContain(settled.status);
			expect(settled).toMatchObject({
				completed_at: expect.any(Number),
				command_status: "failed",
				receipt_status: "side_effect_failed",
				turn_state: settled.status,
			});
			expect(
				runs.filter((run) => ["pending", "running"].includes(run.status)),
			).toEqual([]);
		},
		{ timeout: harness.remainingTimeMs(12_000) },
	);
	return settled;
}

function proof(harness: ProcessHarness): Array<Record<string, unknown>> {
	const path = join(harness.root, "d1-stop-proof.jsonl");
	return existsSync(path)
		? readAppendedText(path)
				.trim()
				.split("\n")
				.flatMap((line) => {
					const value: unknown = JSON.parse(line);
					return isRecord(value) ? [value] : [];
				})
		: [];
}

const evidenceDirectory =
	process.env["CONDUIT_RUNNER_EVIDENCE_DIR"] ??
	mkdtempSync(join(tmpdir(), "runner-reaper-evidence-"));
mkdirSync(evidenceDirectory, { recursive: true });
console.log(`Runner reaper evidence: ${evidenceDirectory}`);

function artifact(name: string): string {
	return join(evidenceDirectory, `${name}-${randomUUID()}.json`);
}

function identity(pid: number): RunnerMember {
	const observation = processTable.identify([pid]).get(pid);
	assert(observation?.state === "running");
	return { pid, ...Schema.decodeUnknownSync(ProcessStart)(observation) };
}

function membersGone(members: readonly RunnerMember[]): boolean {
	const observed = processTable.identify(members.map((member) => member.pid));
	return members.every(
		(member) => sameProcess(member, observed.get(member.pid)) === "gone",
	);
}

function signalOwned(member: RunnerMember, signal: NodeJS.Signals): void {
	const current = processTable.identify([member.pid]).get(member.pid);
	if (sameProcess(member, current) === "same") {
		try {
			process.kill(member.pid, signal);
		} catch (cause) {
			if (!isRecord(cause) || cause["code"] !== "ESRCH") throw cause;
		}
	}
}

async function cleanupOwned(
	harness: ProcessHarness,
	members: readonly RunnerMember[],
) {
	// Capture current members only while a saved identity still pins the original group.
	const all = [...members];
	for (const entry of proof(harness)) {
		if (
			(entry["kind"] === "runner-fixture-started" ||
				(entry["kind"] === "hello" &&
					isRecord(entry["hello"]) &&
					entry["hello"]["pid"] === entry["pid"])) &&
			typeof entry["pid"] === "number" &&
			typeof entry["startTime"] === "string"
		) {
			all.push({ pid: entry["pid"], startTime: entry["startTime"] });
			const hello = entry["hello"];
			if (
				isRecord(hello) &&
				isRecord(hello["reaper"]) &&
				typeof hello["reaper"]["pid"] === "number" &&
				typeof hello["reaper"]["startTime"] === "string"
			)
				all.push({
					pid: hello["reaper"]["pid"],
					startTime: hello["reaper"]["startTime"],
				});
		}
		if (
			["child-started", "grandchild-started", "reaper-spawned"].includes(
				String(entry["kind"]),
			) &&
			typeof entry["childPid"] === "number" &&
			typeof entry["startTime"] === "string"
		)
			all.push({ pid: entry["childPid"], startTime: entry["startTime"] });
	}
	for (const pid of harness.runnerPids()) {
		const saved = all.find((member) => member.pid === pid);
		const observation = await Effect.runPromise(
			processTable.observe({ pgid: pid, pids: [pid] }),
		);
		const current = observation.processes.get(pid);
		if (
			saved &&
			sameProcess(saved, current) === "same" &&
			current?.state === "running" &&
			current.pgid === pid
		)
			all.push(...(observation.group ?? []));
	}
	try {
		for (const member of all) signalOwned(member, "SIGKILL");
		await vi.waitFor(() => expect(membersGone(all)).toBe(true), {
			timeout: 5000,
		});
	} finally {
		await harness.dispose();
	}
}

async function selectedRunner(
	harness: ProcessHarness,
	leaderExits: boolean,
	extra: Record<string, unknown> = {},
	prompt = "stall-reaper-stop",
	tz?: string,
) {
	await harness.restart({ serviceEnvironment: { TZ: tz } });
	const browser = await harness.connect();
	const sessionId = await browser.createSession("Reaper forced stop");
	await browser.send(sessionId, "reaper-before-stop");
	const runner = harness.marks.find(
		(mark) => mark.kind === "runner-started" && mark.sessionId === sessionId,
	);
	assert(runner?.kind === "runner-started", harness.logTail);
	const leader = identity(runner.pid);
	const hello = proof(harness).find(
		(mark) => mark["kind"] === "hello" && mark["pid"] === runner.pid,
	)?.["hello"];
	assert(isRecord(hello) && isRecord(hello["reaper"]));
	const reaper = hello["reaper"];
	assert(
		typeof reaper["pid"] === "number" &&
			typeof reaper["startTime"] === "string",
	);
	const reaperIdentity = identity(reaper["pid"]);
	expect(
		processTable.identify([reaperIdentity.pid]).get(reaperIdentity.pid),
	).toMatchObject({
		state: "running",
		startTime: reaperIdentity.startTime,
		pgid: leader.pid,
	});
	const selection = {
		pid: runner.pid,
		runnerId: basename(runner.socketPath),
		sessionId,
		leaderExits,
		...extra,
	};
	writeFileSync(
		join(harness.root, "d1-selected-pid"),
		JSON.stringify(selection),
	);
	signalOwned(leader, "SIGUSR1");
	await harness.waitForMark(
		(mark) =>
			mark.kind === "runner-command" &&
			mark.commandId === String(runner.pid) &&
			mark.type === "d1-child-ready",
	);
	const child = proof(harness).find(
		(mark) => mark["kind"] === "child-started" && mark["pid"] === runner.pid,
	);
	assert(typeof child?.["childPid"] === "number");
	const descendant = identity(child["childPid"]);
	writeFileSync(
		join(harness.root, "d1-selected-pid"),
		JSON.stringify({ ...selection, descendantPid: descendant.pid }),
	);
	const { group: members } = await Effect.runPromise(
		processTable.observe({ pgid: runner.pid, pids: [runner.pid] }),
	);
	assert(members);
	expect(members).toEqual(
		expect.arrayContaining(
			[leader, reaperIdentity, descendant].map((member) =>
				expect.objectContaining(
					Schema.decodeUnknownSync(PreviousMember)(member),
				),
			),
		),
	);
	const pending = browser.send(sessionId, prompt, 60_000);
	void pending.catch(() => undefined);
	await harness.waitForMark(
		(mark) =>
			mark.kind ===
				(prompt === "upgrade-long-turn" ? "assistant-held" : "enqueue") &&
			mark.prompt === prompt,
	);
	let acceptedRun: ReturnType<typeof runnerRuns>[number] | undefined;
	await vi.waitFor(
		() => {
			acceptedRun = runnerRuns(harness, basename(runner.socketPath)).find(
				(run) => run.status === "running",
			);
			expect(acceptedRun).toMatchObject({
				runner_id: basename(runner.socketPath),
				started_at: expect.any(Number),
				command_status: "running",
				turn_state: "running",
			});
		},
		{ timeout: harness.remainingTimeMs(10_000) },
	);
	assert(acceptedRun);
	return {
		browser,
		sessionId,
		runner,
		leader,
		reaper: reaperIdentity,
		descendant,
		members,
		pending,
		acceptedRun,
	};
}

async function expectGroupGone(
	harness: ProcessHarness,
	group: number,
	members: readonly RunnerMember[],
) {
	await vi.waitFor(
		async () => {
			expect(membersGone(members)).toBe(true);
			// Once the pins exit, observe skips listing. Use an independent oracle
			// so an unrecorded surviving child still fails this assertion.
			const groupProcesses = await Effect.runPromise(
				makePsProcessAdapter().group(group),
			);
			assert(groupProcesses);
			expect(
				[...groupProcesses.values()].filter((seen) => seen.state === "running"),
			).toEqual([]);
		},
		{ timeout: harness.remainingTimeMs(20_000) },
	);
}

describe("runner forced stop with real processes", () => {
	it.each([
		"timezone",
		"legacy",
	] as const)("keeps a %s runner through discovery and stops its whole group", async (mode) => {
		const writerTZ = "America/St_Johns";
		const readerTZ = mode === "timezone" ? "Australia/Sydney" : writerTZ;
		const artifactPath = artifact(`start-key-${mode}`);
		const evidence: Record<string, unknown> = {
			passed: false,
			writerTZ,
			readerTZ,
		};
		const harness = ProcessHarness.create({
			dist,
			deadline: performance.now() + 75_000,
		});
		let members: RunnerMember[] = [];
		try {
			installForcedStopFixture(harness);
			if (mode === "legacy")
				writeFileSync(join(harness.root, "d1-legacy-start"), "");
			const fixture = await selectedRunner(
				harness,
				false,
				{ holdEverySocket: true },
				"stall-reaper-stop",
				writerTZ,
			);
			members = [...fixture.members];
			const runnerId = basename(fixture.runner.socketPath);
			const registryPath = `${fixture.runner.socketPath}.json`;
			const registry: unknown = JSON.parse(readFileSync(registryPath, "utf8"));
			assert(isRecord(registry));
			const psStart = (pid: number, TZ: string) =>
				execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
					encoding: "utf8",
					env: { ...process.env, LC_ALL: "C", TZ },
				}).trim();
			evidence["registry"] = registry;
			evidence["lstart"] = {
				writer: psStart(fixture.leader.pid, writerTZ),
				reader: psStart(fixture.leader.pid, readerTZ),
			};
			if (mode === "timezone")
				expect(psStart(fixture.leader.pid, writerTZ)).not.toBe(
					psStart(fixture.leader.pid, readerTZ),
				);
			await harness.kill();
			const db = new Database(harness.daemonStorePath());
			try {
				if (mode === "legacy") {
					// Emulate a ps-era daemon's registry and receipt, without backfilling a key.
					delete registry["startKey"];
					registry["startTime"] = psStart(fixture.leader.pid, writerTZ);
					writeFileSync(registryPath, JSON.stringify(registry));
					for (const column of ["start_key", "reaper_start_key"])
						if (
							db
								.prepare("PRAGMA table_info(claude_runner_cursors)")
								.all()
								.some((row) => isRecord(row) && row["name"] === column)
						)
							db.prepare(
								`UPDATE claude_runner_cursors SET ${column} = NULL WHERE runner_id = ?`,
							).run(runnerId);
					for (const column of [
						"member_snapshot",
						"signal_members",
						"signal_sent_members",
					])
						db.prepare(
							`UPDATE claude_runner_cursors SET ${column} = '[]' WHERE runner_id = ?`,
						).run(runnerId);
				}
			} finally {
				db.close();
			}
			const markCursor = harness.marks.length;
			await harness.restart({ serviceEnvironment: { TZ: readerTZ } });
			const browser = await harness.connect(fixture.sessionId);
			await browser.preWarmSession(fixture.sessionId);
			const adopted = harness.marks
				.slice(markCursor)
				.filter((mark) => mark.kind === "runner-started");
			evidence["adopted"] = adopted;
			// A missing key used to make this live pid a stranger in the new timezone.
			expect(adopted).toContainEqual(
				expect.objectContaining({
					pid: fixture.leader.pid,
					socketPath: fixture.runner.socketPath,
				}),
			);
			// New-daemon persistence assertions belong to the timezone case. The
			// legacy case guards only discovery and Stop for records without keys.
			if (mode === "timezone") {
				const reader = new Database(harness.daemonStorePath(), {
					readonly: true,
				});
				try {
					const columns = reader
						.prepare("PRAGMA table_info(claude_runner_cursors)")
						.all()
						.map((row) => {
							assert(isRecord(row));
							return String(row["name"]);
						});
					const row = reader
						.prepare(
							`SELECT ${columns
								.filter((name) => name !== "retired_at")
								.map((name) => `"${name}"`)
								.join(
									", ",
								)}, COALESCE(retired_at, 0) AS retired_at FROM claude_runner_cursors WHERE runner_id = ?`,
						)
						.get(runnerId);
					evidence["row"] = row;
					const previous = Schema.decodeUnknownSync(PreviousRetirementRow)(row);
					expect(previous.start_time).toBe(
						psStart(fixture.leader.pid, writerTZ),
					);
					expect(previous.reaper_start_time).toBe(
						psStart(fixture.reaper.pid, writerTZ),
					);
					const oldRegistry = Schema.decodeUnknownSync(
						Schema.Struct({
							runnerId: Schema.String,
							pid: Schema.Number,
							startTime: Schema.NonEmptyString,
						}),
					)(registry);
					expect(oldRegistry.startTime).toBe(previous.start_time);
					const hello = proof(harness).find(
						(mark) =>
							mark["kind"] === "hello" && mark["pid"] === fixture.leader.pid,
					)?.["hello"];
					assert(isRecord(hello));
					evidence["hello"] = hello;
					expect(
						Schema.decodeUnknownSync(PreviousMember)(hello["reaper"]),
					).toEqual({
						pid: fixture.reaper.pid,
						startTime: previous.reaper_start_time,
					});
					if (mode === "timezone") {
						assert(isRecord(row) && isRecord(hello["reaper"]));
						expect(row["start_key"]).toBe(registry["startKey"]);
						expect(row["start_key"]).toEqual(expect.stringMatching(/^(d:|l:)/));
						expect(row["reaper_start_key"]).toBe(hello["reaper"]["startKey"]);
						expect(row["reaper_start_key"]).toEqual(
							expect.stringMatching(/^(d:|l:)/),
						);
					}
				} finally {
					reader.close();
				}
			}
			await harness.requestRpc({
				_tag: "CancelSession",
				sessionId: fixture.sessionId,
				commandId: randomUUID(),
			});
			await expectGroupGone(harness, fixture.leader.pid, members);
			const snapshots = proof(harness).filter(
				(mark) => mark["kind"] === "process-signal-snapshot",
			);
			evidence["signals"] = snapshots;
			expect(snapshots.length).toBeGreaterThan(0);
			const previousLog: Array<(typeof PreviousSignalLog.Type)[number]> = [];
			for (const snapshot of snapshots) {
				const retirement = snapshot["retirement"];
				assert(isRecord(retirement));
				const oldMembers = Schema.decodeUnknownSync(
					Schema.fromJsonString(Schema.Array(PreviousMember)),
				)(retirement["member_snapshot"]);
				expect(oldMembers.map((member) => member.pid)).toEqual(
					expect.arrayContaining([fixture.leader.pid, fixture.descendant.pid]),
				);
				previousLog.push(
					...Schema.decodeUnknownSync(PreviousSignalLog)(
						retirement["signal_log"],
					),
				);
				if (mode === "timezone") {
					const preciseMembers = Schema.decodeUnknownSync(
						Schema.fromJsonString(
							Schema.Array(
								Schema.Struct({ pid: Schema.Number, ...ProcessStart.fields }),
							),
						),
					)(retirement["member_snapshot"]);
					for (const member of [
						fixture.leader,
						fixture.reaper,
						fixture.descendant,
					]) {
						expect(member.startKey).toEqual(expect.stringMatching(/^(d:|l:)/));
						expect(
							preciseMembers.filter((saved) => saved.pid === member.pid),
						).toEqual([
							expect.objectContaining({
								startKey: member.startKey,
							}),
						]);
					}
				}
			}
			expect(previousLog).toContainEqual(
				expect.objectContaining({
					signal: "SIGTERM",
					outcome: "delivered",
					members: expect.arrayContaining([
						expect.objectContaining({ pid: fixture.descendant.pid }),
					]),
				}),
			);
			evidence["previousReleaseSignalLog"] = previousLog;
			evidence["passed"] = true;
		} catch (cause) {
			evidence["failure"] = String(cause);
			throw cause;
		} finally {
			evidence["proof"] = proof(harness);
			try {
				await cleanupOwned(harness, members);
				evidence["cleanup"] = harness.proof();
			} finally {
				writeFileSync(artifactPath, JSON.stringify(evidence, null, 2));
			}
		}
	}, 95_000);
	it.each([
		"spawn-failure",
		"wrong-group",
		"identity-failure",
	])("keeps a runner usable and omits an unavailable reaper capability: %s", async (failure) => {
		const artifactPath = artifact(`capability-${failure}`);
		const evidence: Record<string, unknown> = {
			passed: false,
			failureMode: failure,
		};
		const harness = ProcessHarness.create({
			dist,
			deadline: performance.now() + 40_000,
		});
		try {
			installForcedStopFixture(harness);
			writeFileSync(join(harness.root, "d1-reaper-failure"), failure);
			await harness.restart();
			const browser = await harness.connect();
			const sessionId = await browser.createSession("Unavailable reaper");
			const turn = await browser.send(sessionId, "reaper-fallback-turn");
			expect(turn.chunks.join("")).toBe(
				responseChunks("reaper-fallback-turn").join(""),
			);
			const runner = harness.marks.find(
				(mark) =>
					mark.kind === "runner-started" && mark.sessionId === sessionId,
			);
			assert(runner?.kind === "runner-started");
			const hello = proof(harness).find(
				(entry) => entry["kind"] === "hello" && entry["pid"] === runner.pid,
			)?.["hello"];
			assert(isRecord(hello));
			expect(hello).not.toHaveProperty("reaper");
			evidence["hello"] = hello;
			evidence["passed"] = true;
		} catch (cause) {
			evidence["failure"] = String(cause);
			if (typeof evidence["runnerId"] === "string")
				evidence["retirementAfterFailure"] = cursor(
					harness,
					evidence["runnerId"],
				);
			throw cause;
		} finally {
			evidence["proof"] = proof(harness);
			try {
				await cleanupOwned(harness, []);
				evidence["cleanup"] = harness.proof();
			} catch (cause) {
				evidence["passed"] = false;
				evidence["cleanupFailure"] = String(cause);
				await Promise.reject(cause);
			} finally {
				writeFileSync(artifactPath, JSON.stringify(evidence, null, 2));
			}
		}
	});

	it.each([
		{ leaderExits: false, killReaper: false, forking: false },
		{ leaderExits: false, killReaper: false, forking: true },
		{ leaderExits: true, killReaper: false, forking: false },
		{ leaderExits: true, killReaper: true, forking: false },
	])("clears a TERM-ignoring descendant and settles its accepted run: %j", async ({
		leaderExits,
		killReaper,
		forking,
	}) => {
		const artifactPath = artifact(
			forking
				? "intent-only-first-pass"
				: `stop-${leaderExits ? "leader-exits" : "leader-ignores"}-${killReaper ? "reaper-killed" : "reaper-alive"}`,
		);
		const evidence: Record<string, unknown> = {
			passed: false,
			leaderExits,
			killReaper,
		};
		const harness = ProcessHarness.create({
			dist,
			deadline: performance.now() + 75_000,
			...(forking
				? {
						serverLogFile: artifactPath.replace(/\.json$/, ".daemon.log"),
						logLevel: "info" as const,
					}
				: {}),
		});
		let members: RunnerMember[] = [];
		try {
			installForcedStopFixture(harness);
			const fixture = await selectedRunner(harness, leaderExits, { forking });
			members = [...fixture.members];
			evidence["acceptedRun"] = fixture.acceptedRun;
			expect(
				processTable
					.identify([fixture.descendant.pid])
					.get(fixture.descendant.pid),
			).toMatchObject({
				state: "running",
				pgid: fixture.leader.pid,
			});
			evidence["before"] = {
				pgid: fixture.leader.pid,
				leader: fixture.leader,
				reaper: fixture.reaper,
				descendant: fixture.descendant,
				members,
			};
			if (killReaper) {
				signalOwned(fixture.reaper, "SIGKILL");
				await vi.waitFor(() =>
					expect(membersGone([fixture.reaper])).toBe(true),
				);
			}
			await harness.requestRpc({
				_tag: "CancelSession",
				sessionId: fixture.sessionId,
				commandId: randomUUID(),
			});
			if (forking) {
				await harness.waitForMark(
					(mark) =>
						mark.kind === "runner-command" &&
						mark.type === "d1-forking-stopped",
				);
			}
			await fixture.pending;
			if (forking) {
				const entries = proof(harness);
				const firstRead = entries.find(
					(entry) => entry["kind"] === "process-observe-start",
				);
				const shutdown = entries.find(
					(entry) => entry["kind"] === "shutdown-snapshot",
				);
				assert(firstRead && shutdown);
				assert(
					isRecord(firstRead["retirement"]) && isRecord(shutdown["retirement"]),
				);
				expect(firstRead["retirement"]["stop_state"]).toBe("Requested");
				expect(
					JSON.parse(String(firstRead["retirement"]["member_snapshot"])),
				).toEqual([]);
				expect(Number(shutdown["observation"])).toBeGreaterThan(0);
				expect(entries.indexOf(firstRead)).toBeLessThan(
					entries.indexOf(shutdown),
				);
				expect(
					entries
						.slice(0, entries.indexOf(shutdown))
						.filter((entry) => entry["kind"] === "process-signal-snapshot"),
				).toEqual([]);
				const committed = Schema.decodeUnknownSync(
					Schema.fromJsonString(
						Schema.Array(
							Schema.Struct({ pid: Schema.Number, ...ProcessStart.fields }),
						),
					),
				)(shutdown["retirement"]["member_snapshot"]);
				const grandchildren = entries.flatMap((entry) =>
					entry["kind"] === "grandchild-started" &&
					typeof entry["childPid"] === "number" &&
					typeof entry["startTime"] === "string"
						? [{ pid: entry["childPid"], startTime: entry["startTime"] }]
						: [],
				);
				expect(grandchildren.length).toBeGreaterThan(0);
				expect(
					committed.some((member) =>
						grandchildren.some(
							(child) =>
								child.pid === member.pid &&
								sameProcess(child, { state: "running", ...member }) === "same",
						),
					),
				).toBe(true);
				members.push(...grandchildren);
				evidence["committedBeforeShutdown"] = committed;
				evidence["grandchildren"] = grandchildren;
			}
			await expectGroupGone(harness, fixture.leader.pid, members);
			evidence["settledRun"] = await expectRunSettled(
				harness,
				basename(fixture.runner.socketPath),
				fixture.acceptedRun.id,
			);
			evidence["proof"] = proof(harness);
			evidence["retirementAfterSettlement"] =
				cursor(harness, basename(fixture.runner.socketPath)) ?? null;
			const processProof = proof(harness).filter((mark) =>
				[
					"process-observe-start",
					"process-observed",
					"process-signal-snapshot",
					"process-signalled",
				].includes(String(mark["kind"])),
			);
			evidence["processTable"] = processProof;
			expect(processProof).toContainEqual(
				expect.objectContaining({
					kind: "process-observed",
					pgid: fixture.leader.pid,
				}),
			);
			const observations = new Set<number>();
			const deliveries: Array<Record<string, unknown>> = [];
			const snapshots: Array<Record<string, unknown>> = [];
			const previousReleaseLog: Array<(typeof PreviousSignalLog.Type)[number]> =
				[];
			for (const mark of processProof) {
				if (mark["kind"] === "process-observed")
					observations.add(Number(mark["observation"]));
				const retirement = mark["retirement"];
				if (isRecord(retirement)) {
					expect(retirement["runner_id"]).toBe(
						basename(fixture.runner.socketPath),
					);
					previousReleaseLog.push(
						...Schema.decodeUnknownSync(PreviousSignalLog)(
							retirement["signal_log"],
						),
					);
				}
				if (mark["kind"] === "process-signal-snapshot") {
					assert(isRecord(retirement));
					expect(retirement["retired_at"]).toEqual(expect.any(Number));
					const members = Schema.decodeUnknownSync(
						Schema.fromJsonString(
							Schema.Array(
								Schema.Struct({
									pid: Schema.Number,
									startTime: Schema.NonEmptyString,
									startKey: Schema.optionalKey(Schema.String),
								}),
							),
						),
					)(retirement["member_snapshot"]);
					expect(members).toEqual(
						expect.arrayContaining([
							expect.objectContaining(fixture.leader),
							expect.objectContaining(fixture.reaper),
							// The in-write ps capture predates the native kill pass.
							expect.objectContaining(
								Schema.decodeUnknownSync(PreviousMember)(fixture.descendant),
							),
						]),
					);
					const observed = processProof.find(
						(candidate) =>
							candidate["kind"] === "process-observed" &&
							candidate["observation"] === mark["observation"],
					);
					assert(observed);
					if (Array.isArray(observed["group"]))
						for (const member of observed["group"]) {
							assert(isRecord(member));
							// The legacy Stop commit may have stored only lstart.
							const start = Schema.decodeUnknownSync(ProcessStart)(member);
							expect(
								members.some(
									(saved) =>
										saved.pid === member["pid"] &&
										sameProcess(saved, { state: "running", ...start }) ===
											"same",
								),
							).toBe(true);
						}
					snapshots.push(mark);
				}
				if (mark["kind"] === "process-signalled") {
					expect(observations.has(Number(mark["observation"]))).toBe(true);
					expect(snapshots).toContainEqual(
						expect.objectContaining({
							observation: mark["observation"],
							signal: mark["signal"],
							target: mark["target"],
						}),
					);
					deliveries.push(mark);
				}
			}
			expect(previousReleaseLog).toContainEqual(
				expect.objectContaining({ signal: "SIGTERM", outcome: "delivered" }),
			);
			evidence["previousReleaseSignalLog"] = previousReleaseLog;
			expect(deliveries).toContainEqual(
				expect.objectContaining({ signal: "SIGTERM", outcome: "delivered" }),
			);
			expect(proof(harness)).toContainEqual(
				expect.objectContaining({
					kind: leaderExits ? "leader-exit" : "ignored-signal",
					pid: fixture.leader.pid,
					signal: "SIGTERM",
				}),
			);
			// The recorded descendant still pins the group after both leader and
			// reaper exit. A live reaper's own group KILL can beat the daemon's.
			const signals = proof(harness).filter(
				(mark) =>
					mark["kind"] === "signal" &&
					["SIGTERM", "SIGKILL"].includes(String(mark["signal"])) &&
					[fixture.leader.pid, fixture.descendant.pid].includes(
						Math.abs(Number(mark["childPid"])),
					),
			);
			const [term, kill, ...extra] = signals;
			expect(term?.["signal"]).toBe("SIGTERM");
			expect(extra).toEqual([]);
			if (kill || !leaderExits || killReaper) {
				expect(kill?.["signal"]).toBe("SIGKILL");
				expect(
					Number(kill?.["at"]) - Number(term?.["at"]),
				).toBeGreaterThanOrEqual(2800);
			}
			if (killReaper) {
				const exited = proof(harness).find(
					(mark) =>
						mark["kind"] === "leader-exit" &&
						mark["pid"] === fixture.leader.pid,
				);
				expect(Number(kill?.["at"])).toBeGreaterThan(Number(exited?.["at"]));
				expect(kill?.["childPid"]).toBe(-fixture.leader.pid);
			} else if (!leaderExits) {
				expect(proof(harness)).toContainEqual(
					expect.objectContaining({
						kind: "exit",
						childPid: fixture.leader.pid,
						code: null,
						signal: "SIGKILL",
					}),
				);
			}
			unlinkSync(join(harness.root, "d1-selected-pid"));
			const resumed = await fixture.browser.send(
				fixture.sessionId,
				"reaper-after-stop",
			);
			expect(resumed.chunks.join("")).toBe(
				responseChunks("reaper-after-stop").join(""),
			);
			expect(resumed.done["status"]).toBe("idle");
			const replacement = harness.marks
				.filter(
					(mark) =>
						mark.kind === "runner-started" &&
						mark.sessionId === fixture.sessionId,
				)
				.at(-1);
			assert(replacement?.kind === "runner-started");
			members.push(identity(replacement.pid));
			expect(replacement.pid).not.toBe(fixture.leader.pid);
			const originalQuery = harness.marks.find(
				(mark) => mark.kind === "query" && mark.pid === fixture.leader.pid,
			);
			const resumedQuery = harness.marks.find(
				(mark) => mark.kind === "query" && mark.pid === replacement.pid,
			);
			assert(originalQuery?.kind === "query" && resumedQuery?.kind === "query");
			expect(resumedQuery.sessionId).toBe(originalQuery.sessionId);
			const resumedOptions = harness
				.claudeOptions()
				.find(
					(options) =>
						options.pid === replacement.pid &&
						options.prompt === "reaper-after-stop",
				);
			expect(resumedOptions?.resumeId).toBe(originalQuery.sessionId);
			evidence["replacement"] = replacement;
			evidence["nativeSessionId"] = resumedQuery.sessionId;
			evidence["resumeOption"] = resumedOptions?.resumeId;
			evidence["passed"] = true;
		} catch (cause) {
			evidence["failure"] = String(cause);
			if (typeof evidence["runnerId"] === "string")
				evidence["retirementAfterFailure"] = cursor(
					harness,
					evidence["runnerId"],
				);
			throw cause;
		} finally {
			evidence["proof"] = proof(harness);
			try {
				await cleanupOwned(harness, members);
				evidence["cleanup"] = harness.proof();
			} catch (cause) {
				evidence["passed"] = false;
				evidence["cleanupFailure"] = String(cause);
				await Promise.reject(cause);
			} finally {
				writeFileSync(artifactPath, JSON.stringify(evidence, null, 2));
			}
		}
	}, 95_000);

	it("reaps a SIGKILLed leader independently of the paused daemon and prunes its settled record", async () => {
		const artifactPath = artifact("leader-crash-without-stop");
		const evidence: Record<string, unknown> = { passed: false };
		const harness = ProcessHarness.create({
			dist,
			deadline: performance.now() + 75_000,
		});
		let members: RunnerMember[] = [];
		let daemon: RunnerMember | undefined;
		try {
			installForcedStopFixture(harness);
			const fixture = await selectedRunner(harness, false);
			members = [...fixture.members];
			const daemonPid = harness.generations.at(-1)?.pid;
			assert(daemonPid);
			daemon = identity(daemonPid);
			signalOwned(daemon, "SIGSTOP");
			evidence["daemonPaused"] = daemon;
			evidence["before"] = {
				leader: fixture.leader,
				reaper: fixture.reaper,
				descendant: fixture.descendant,
				members,
			};
			signalOwned(fixture.leader, "SIGKILL");
			await expectGroupGone(harness, fixture.leader.pid, members);
			evidence["groupGoneWhileDaemonPaused"] = members.map((member) => ({
				...member,
				observation: processTable.identify([member.pid]).get(member.pid),
			}));
			signalOwned(daemon, "SIGCONT");
			daemon = undefined;
			await fixture.pending;
			await vi.waitFor(
				() =>
					expect(
						cursor(harness, basename(fixture.runner.socketPath)),
					).toBeUndefined(),
				{ timeout: harness.remainingTimeMs(12_000) },
			);
			evidence["pruned"] = true;
			evidence["passed"] = true;
		} catch (cause) {
			evidence["failure"] = String(cause);
			if (typeof evidence["runnerId"] === "string")
				evidence["retirementAfterFailure"] = cursor(
					harness,
					evidence["runnerId"],
				);
			throw cause;
		} finally {
			if (daemon) signalOwned(daemon, "SIGCONT");
			evidence["proof"] = proof(harness);
			try {
				await cleanupOwned(harness, members);
				evidence["cleanup"] = harness.proof();
			} catch (cause) {
				evidence["passed"] = false;
				evidence["cleanupFailure"] = String(cause);
				await Promise.reject(cause);
			} finally {
				writeFileSync(artifactPath, JSON.stringify(evidence, null, 2));
			}
		}
	}, 95_000);

	it.each([
		"before-first-observe",
		"before-shutdown",
		"before-term",
		"during-grace",
		"after-kill",
		"refused-kill",
	] as const)("recovers the durable members after a daemon crash %s", async (crash) => {
		const artifactPath = artifact(`crash-${crash}`);
		const evidence: Record<string, unknown> = { passed: false, crash };
		const harness = ProcessHarness.create({
			dist,
			restartProof: true,
			deadline: performance.now() + 100_000,
		});
		let members: RunnerMember[] = [];
		try {
			installForcedStopFixture(harness);
			const fixture = await selectedRunner(
				harness,
				false,
				{ crash },
				crash === "before-shutdown" ? "upgrade-long-turn" : undefined,
			);
			members = [...fixture.members];
			evidence["acceptedRun"] = fixture.acceptedRun;
			evidence["runnerId"] = basename(fixture.runner.socketPath);
			evidence["before"] = {
				leader: fixture.leader,
				reaper: fixture.reaper,
				descendant: fixture.descendant,
				members,
			};
			await harness
				.requestRpc({
					_tag: "CancelSession",
					sessionId: fixture.sessionId,
					commandId: randomUUID(),
				})
				.catch(() => undefined);
			await harness.waitForExit();
			await fixture.pending.catch(() => undefined);
			expect(harness.generations.at(-1)?.signal).toBe("SIGKILL");
			expect(proof(harness)).toContainEqual(
				expect.objectContaining({
					kind: crash === "refused-kill" ? "refused-kill" : "crash-cut",
				}),
			);
			const retired = cursor(harness, basename(fixture.runner.socketPath));
			assert(retired);
			expect(retired.retired_at).toEqual(expect.any(Number));
			expect(retired.pid).toBe(fixture.leader.pid);
			expect(retired.start_time).toBe(fixture.leader.startTime);
			expect(retired.reaper_pid).toBe(fixture.reaper.pid);
			expect(retired.reaper_start_time).toBe(fixture.reaper.startTime);
			if (crash === "before-first-observe") {
				expect(retired.stop_state).toBe("Requested");
				expect(JSON.parse(retired.member_snapshot)).toEqual([]);
				expect(JSON.parse(retired.signal_log)).toEqual([]);
			} else {
				const snapshot = Schema.decodeUnknownSync(
					Schema.fromJsonString(
						Schema.Array(
							Schema.Struct({ pid: Schema.Number, ...ProcessStart.fields }),
						),
					),
				)(retired.member_snapshot);
				expect(snapshot).toEqual(
					expect.arrayContaining([fixture.leader, fixture.reaper]),
				);
				const descendant = snapshot.filter(
					(member) => member.pid === fixture.descendant.pid,
				);
				// Early cuts retain the interim ps capture; later native passes persist
				// the precise child start. Either form must equal the observed identity.
				expect(descendant).toEqual([
					descendant[0]?.startKey === undefined
						? Schema.decodeUnknownSync(PreviousMember)(fixture.descendant)
						: fixture.descendant,
				]);
			}
			expect(
				runnerRuns(harness, basename(fixture.runner.socketPath)),
			).toContainEqual(
				expect.objectContaining({
					id: fixture.acceptedRun.id,
					runner_id: basename(fixture.runner.socketPath),
				}),
			);
			evidence["durableBeforeRestart"] = retired;
			evidence["observationsBeforeRestart"] = members.map((member) => ({
				...member,
				observation: processTable.identify([member.pid]).get(member.pid),
			}));
			if (crash !== "after-kill") {
				expect(
					processTable
						.identify([fixture.descendant.pid])
						.get(fixture.descendant.pid),
				).toMatchObject({
					state: "running",
					startTime: fixture.descendant.startTime,
				});
			}
			let lateText: string | undefined;
			if (crash === "before-shutdown") {
				expect(retired.stop_state).toBe("Requested");
				expect(retired.stop_reason).toEqual(expect.any(String));
				expect(JSON.parse(retired.signal_log)).toEqual([]);
				expect(
					proof(harness).filter((entry) => entry["kind"] === "signal"),
				).toEqual([]);
				for (const member of members)
					expect(
						processTable.identify([member.pid]).get(member.pid),
					).toMatchObject({
						state: "running",
						startTime: member.startTime,
					});
				writeFileSync(
					join(harness.root, "release-upgrade-turn"),
					"late output",
				);
				lateText = responseChunks("upgrade-long-turn")[2];
				assert(lateText);
				await vi.waitFor(
					() =>
						expect(
							readFileSync(`${fixture.runner.socketPath}.spool`, "utf8"),
						).toContain(lateText),
					{ timeout: harness.remainingTimeMs(10_000) },
				);
				evidence["spooledAfterStopCommit"] = lateText;
			}
			await harness.restart();
			await expectGroupGone(harness, fixture.leader.pid, members);
			evidence["settledRun"] = await expectRunSettled(
				harness,
				basename(fixture.runner.socketPath),
				fixture.acceptedRun.id,
			);
			if (lateText) {
				const browser = await harness.connect(fixture.sessionId);
				expect(
					JSON.stringify(await browser.history(fixture.sessionId)),
				).not.toContain(lateText);
				const db = new Database(harness.daemonStorePath(), { readonly: true });
				try {
					expect(
						db
							.prepare(
								"SELECT COUNT(*) AS count FROM events WHERE session_id = ? AND type = 'text.delta' AND data LIKE ?",
							)
							.get(fixture.sessionId, `%${lateText}%`),
					).toEqual({ count: 0 });
				} finally {
					db.close();
				}
				evidence["retiredOutputWasNotReplayed"] = true;
			}
			await vi.waitFor(
				() =>
					expect(
						cursor(harness, basename(fixture.runner.socketPath)),
					).toBeUndefined(),
				{ timeout: harness.remainingTimeMs(35_000) },
			);
			evidence["prunedAfterRestart"] = true;
			evidence["passed"] = true;
		} catch (cause) {
			evidence["failure"] = String(cause);
			if (typeof evidence["runnerId"] === "string")
				evidence["retirementAfterFailure"] = cursor(
					harness,
					evidence["runnerId"],
				);
			throw cause;
		} finally {
			evidence["proof"] = proof(harness);
			try {
				await cleanupOwned(harness, members);
				evidence["cleanup"] = harness.proof();
			} catch (cause) {
				evidence["passed"] = false;
				evidence["cleanupFailure"] = String(cause);
				await Promise.reject(cause);
			} finally {
				writeFileSync(artifactPath, JSON.stringify(evidence, null, 2));
			}
		}
	}, 120_000);

	it("does not adopt or replay a surviving retired runner after daemon restart", async () => {
		const artifactPath = artifact("retired-runner-no-replay");
		const evidence: Record<string, unknown> = { passed: false };
		const owned: RunnerMember[] = [];
		const harness = ProcessHarness.create({
			dist,
			restartProof: true,
			deadline: performance.now() + 100_000,
		});
		let diagnosticRunnerId: string | undefined;
		const phases: Array<Record<string, unknown>> = [];
		evidence["phases"] = phases;
		const capture = (phase: string) => {
			const observed = processTable.identify(owned.map((member) => member.pid));
			const snapshot: Record<string, unknown> = {
				phase,
				at: Date.now(),
				proof: proof(harness),
				members: owned.map((member) => ({
					...member,
					observed: observed.get(member.pid),
				})),
			};
			try {
				if (diagnosticRunnerId && existsSync(harness.daemonStorePath())) {
					snapshot["cursor"] = cursor(harness, diagnosticRunnerId) ?? null;
					snapshot["runs"] = runnerRuns(harness, diagnosticRunnerId);
				}
			} catch (cause) {
				snapshot["captureFailure"] = String(cause);
			}
			phases.push(snapshot);
		};
		try {
			installForcedStopFixture(harness);
			await harness.restart();
			let browser = await harness.connect();
			const sessionId = await browser.createSession("Retired runner restart");
			await browser.send(sessionId, "r1-before-retirement");
			const first = harness.marks.find(
				(mark) =>
					mark.kind === "runner-started" && mark.sessionId === sessionId,
			);
			assert(first?.kind === "runner-started");
			owned.push(identity(first.pid));
			const runnerId = basename(first.socketPath);
			diagnosticRunnerId = runnerId;
			const originalQuery = harness.marks.find(
				(mark) => mark.kind === "query" && mark.pid === first.pid,
			);
			assert(originalQuery?.kind === "query");
			evidence["firstPid"] = first.pid;
			evidence["nativeSessionId"] = originalQuery.sessionId;
			writeFileSync(
				join(harness.root, "d1-selected-pid"),
				JSON.stringify({
					pid: first.pid,
					runnerId,
					sessionId,
					surviveSigkill: true,
				}),
			);
			const pending = browser.send(sessionId, "upgrade-long-turn", 90_000);
			void pending.catch(() => undefined);
			await harness.waitForMark(
				(mark) =>
					mark.kind === "assistant-held" && mark.prompt === "upgrade-long-turn",
			);
			const stopStartedAt = Date.now();
			await harness.requestRpc({
				_tag: "CancelSession",
				sessionId,
				commandId: randomUUID(),
			});
			const stopCompletedAt = Date.now();
			evidence["stopStartedAt"] = stopStartedAt;
			evidence["stopCompletedAt"] = stopCompletedAt;
			expect(() => process.kill(first.pid, 0)).not.toThrow();
			await vi.waitFor(
				() => {
					const row = cursor(harness, runnerId);
					expect(row?.retired_at).toEqual(expect.any(Number));
					expect(row?.attachment_id).toBe("");
				},
				{ timeout: harness.remainingTimeMs(20_000) },
			);
			const retired = cursor(harness, runnerId);
			assert(retired);
			expect(retired.pid).toBe(first.pid);
			expect(retired.start_time).toEqual(expect.any(String));
			evidence["retired_at"] = retired.retired_at;
			evidence["retiredCursor"] = retired;
			const held = runnerRuns(harness, runnerId).find(
				(run) => run.status === "running",
			);
			assert(held?.command_id);
			expect(held).toMatchObject({
				runner_id: runnerId,
				held_transmission: 1,
				completed_at: null,
				command_status: "running",
				receipt_status: "side_effect_requested",
				turn_state: "running",
			});
			evidence["heldWhileAlive"] = held;
			// The bounded Stop reply can precede the TERM grace deadline.
			await vi.waitFor(
				() =>
					expect(proof(harness)).toContainEqual(
						expect.objectContaining({
							kind: "refused-kill",
							target: -first.pid,
						}),
					),
				{ timeout: harness.remainingTimeMs(20_000) },
			);
			evidence["signalsBeforeRestart"] = proof(harness);
			await harness.kill();
			await pending.catch(() => undefined);
			evidence["daemonKilledAt"] = Date.now();
			writeFileSync(join(harness.root, "release-upgrade-turn"), "release");
			const lateText = responseChunks("upgrade-long-turn")[2];
			assert(lateText);
			await vi.waitFor(
				() =>
					expect(readFileSync(`${first.socketPath}.spool`, "utf8")).toContain(
						lateText,
					),
				{ timeout: harness.remainingTimeMs(20_000) },
			);
			evidence["spooledLateOutput"] = readFileSync(
				`${first.socketPath}.spool`,
				"utf8",
			);
			await harness.restart();
			evidence["daemonRestartedAt"] = Date.now();
			capture("after-restart");
			browser = await harness.connect(sessionId);
			expect(() => process.kill(first.pid, 0)).not.toThrow();
			// Only the reconciler's Stop progress may move across the restart, and
			// only forward: the runner is alive, so its Stop is still open, and
			// the signal log only grows.
			const restarted = cursor(harness, runnerId);
			assert(restarted);
			expect(restarted).toEqual({
				...retired,
				signal_log: expect.any(String),
				stop_state: expect.stringMatching(/^(Escalating|Escalated)$/),
			});
			const retiredLog: unknown[] = JSON.parse(retired.signal_log);
			const restartedLog: unknown[] = JSON.parse(restarted.signal_log);
			expect(restartedLog.slice(0, retiredLog.length)).toEqual(retiredLog);
			expect(
				runnerRuns(harness, runnerId).find(({ id }) => id === held.id),
			).toMatchObject({
				status: "running",
				held_transmission: 1,
				completed_at: null,
				command_status: "running",
			});
			expect(JSON.stringify(await browser.history(sessionId))).not.toContain(
				lateText,
			);
			const members = JSON.parse(retired.member_snapshot) as RunnerMember[];
			expect(members).toContainEqual(expect.objectContaining(owned[0]));
			owned.push(...members);
			const terminal = browser.waitForTurnEnd(
				sessionId,
				0,
				harness.remainingTimeMs(15_000),
				held.command_id,
			);
			capture("before-member-kill");
			for (const member of members) signalOwned(member, "SIGKILL");
			await vi.waitFor(() => expect(membersGone(members)).toBe(true), {
				timeout: harness.remainingTimeMs(5000),
			});
			capture("members-gone-before-settlement");
			await vi.waitFor(
				() => {
					const settled = runnerRuns(harness, runnerId).find(
						({ id }) => id === held.id,
					);
					expect(settled).toMatchObject({
						status: "interrupted",
						completed_at: expect.any(Number),
						command_status: "failed",
						receipt_status: "side_effect_failed",
						turn_state: "interrupted",
					});
					evidence["settledAfterGone"] = settled;
				},
				{ timeout: harness.remainingTimeMs(15_000) },
			);
			capture("settled-after-gone");
			const settledDb = new Database(harness.daemonStorePath(), {
				readonly: true,
			});
			try {
				const terminals = (
					settledDb
						.prepare(
							"SELECT type, data FROM events WHERE session_id = ? AND json_extract(metadata, '$.runId') = ? AND type IN ('turn.completed', 'turn.error', 'turn.interrupted') ORDER BY sequence",
						)
						.all(sessionId, held.id) as Array<{ type: string; data: string }>
				).map(({ type, data }) => ({
					type,
					data: JSON.parse(data) as unknown,
				}));
				expect(terminals).toEqual([
					{
						type: "turn.interrupted",
						data: { messageId: "", reason: "Provider process stopped" },
					},
				]);
				evidence["terminalsAfterGone"] = terminals;
			} finally {
				settledDb.close();
			}
			expect((await terminal)["status"]).toBe("idle");
			const resumed = await browser.send(sessionId, "r1-after-retirement");
			expect(resumed.chunks.join("")).toBe(
				responseChunks("r1-after-retirement").join(""),
			);
			expect(resumed.done["status"]).toBe("idle");
			const replacement = harness.marks
				.filter(
					(mark) =>
						mark.kind === "runner-started" && mark.sessionId === sessionId,
				)
				.at(-1);
			assert(replacement?.kind === "runner-started");
			owned.push(identity(replacement.pid));
			expect(replacement.pid).not.toBe(first.pid);
			const resumedQuery = harness.marks.find(
				(mark) => mark.kind === "query" && mark.pid === replacement.pid,
			);
			assert(resumedQuery?.kind === "query");
			expect(resumedQuery.sessionId).toBe(originalQuery.sessionId);
			expect(JSON.stringify(await browser.history(sessionId))).not.toContain(
				lateText,
			);
			const db = new Database(harness.daemonStorePath(), { readonly: true });
			try {
				expect(
					db
						.prepare(
							"SELECT COUNT(*) AS count FROM events WHERE session_id = ? AND type = 'text.delta' AND data LIKE ?",
						)
						.get(sessionId, `%${lateText}%`),
				).toEqual({ count: 0 });
			} finally {
				db.close();
			}
			await vi.waitFor(() => expect(cursor(harness, runnerId)).toBeUndefined());
			evidence["replacementPid"] = replacement.pid;
			evidence["resumedNativeSessionId"] = resumedQuery.sessionId;
			evidence["cursorAfterRestart"] = cursor(harness, runnerId);
			evidence["passed"] = true;
		} catch (cause) {
			evidence["failure"] = String(cause);
			capture("failure");
			throw cause;
		} finally {
			capture("before-cleanup");
			evidence["signals"] = proof(harness);
			try {
				await cleanupOwned(harness, owned);
				evidence["cleanup"] = harness.proof();
			} catch (cause) {
				evidence["passed"] = false;
				evidence["cleanupFailure"] = String(cause);
				await Promise.reject(cause);
			} finally {
				writeFileSync(artifactPath, JSON.stringify(evidence, null, 2));
				process.stdout.write(`R1 retired-restart artifact: ${artifactPath}\n`);
			}
		}
	}, 120_000);
});
