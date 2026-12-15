#!/usr/bin/env node

/**
 * Proves the server ends real background runs (conduit-test-819ve.7).
 *
 * Each case replays a recorded Claude, Codex or Cursor run through an isolated
 * verify-conduit server, captures the background card while it runs, causes
 * the end the case names (release the replay, click Stop, kill the runner),
 * and captures the card again once the store records the end. A case can also
 * send again, to show an end survives a later turn. The artifact
 * lists each case's tool rows (status, ended_at, ended_by) from the event store,
 * with screenshots and ARIA snapshots for both moments, and checks each row
 * against the end it should have.
 *
 * Usage: pnpm build && pnpm verify:background-ends [case ...]
 * Writes test-results/verify-conduit/background-ends/{artifact.json,summary.md}
 * plus one folder of evidence per case. Exits 1 if any case fails.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CLI = ".agents/skills/verify-conduit/scripts/conduit-verify.mjs";
const OUT = "test-results/verify-conduit/background-ends";

const cli = (run, ...args) =>
	JSON.parse(
		execFileSync("node", [CLI, ...args, "--run", run], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		}),
	);

const ROWS = `SELECT m.session_id AS session, p.call_id AS callId, p.tool_name AS tool,
	p.status, p.started_at AS startedAt, p.ended_at AS endedAt, p.ended_by AS endedBy,
	json_extract(p.metadata, '$.providerTaskId') AS taskId,
	json_extract(p.metadata, '$.backgrounded') AS backgrounded
	FROM message_parts p JOIN messages m ON m.id = p.message_id
	WHERE p.type = 'tool' ORDER BY p.created_at`;

const rows = (run) => cli(run, "store", "sql", ROWS);

const until = async (what, probe, timeoutMs = 60_000) => {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const found = probe();
		if (found) return found;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
};

const claude = { harness: "claude", model: "opus", provider: "claude" };
const codex = { harness: "codex", model: "gpt-6.1-sol", provider: "codex" };
const cursor = { harness: "cursor", model: "composer-2.5", provider: "cursor" };

const release = (run) => {
	cli(run, "release");
	return "released the replay";
};
const holdCodex = (at) => (run) => {
	cli(run, "hold", "--codex", String(at));
	return `let the Codex replay run to ${at}`;
};
const killRunner = (run) => {
	const [runner] = cli(
		run,
		"store",
		"sql",
		"SELECT pid FROM claude_runner_cursors WHERE retired_at IS NULL AND pid IS NOT NULL",
	);
	if (!runner) throw new Error("no live runner to kill");
	process.kill(runner.pid, "SIGKILL");
	return `killed runner pid ${runner.pid}`;
};

// Stop ignores clicks within 1.5 s of Send (InputArea's double-click guard).
const stopTurn = async (run) => {
	await new Promise((resolve) => setTimeout(resolve, 2_000));
	cli(run, "click", "#stop");
	return "clicked Stop";
};

// The child view has no composer, so send from the top session, then return.
// Fails unless the turn completes and every earlier row keeps its end.
const sendAgain = (prompt, pick) => (run, first) => {
	const before = rows(run);
	const [top] = cli(
		run,
		"store",
		"sql",
		"SELECT id FROM sessions WHERE parent_id IS NULL",
	);
	cli(run, "open-session", top.id);
	const sent = cli(
		run,
		"send",
		prompt,
		"--harness",
		pick.harness,
		"--model",
		pick.model,
		"--provider",
		pick.provider,
	);
	if (sent.turnStatus !== "completed")
		throw new Error(`the later turn ended ${sent.turnStatus}`);
	const after = rows(run).slice(0, before.length);
	if (JSON.stringify(after) !== JSON.stringify(before))
		throw new Error("the later send changed an earlier row");
	cli(run, "open-session", first.session);
	return `sent "${prompt}" in ${top.id}`;
};

/** The usual two moments: the card running, then `act` ends it as `expect` says. */
const endsBy = (act, expect) => [
	{ moment: "running", until: "open" },
	{ moment: "ended", act, until: "ended", expect },
];

/**
 * `watch` picks the case's background rows. `card.open` and `card.ended`
 * match the card's accessible name in the ARIA snapshot while it shows running
 * and once it shows ended. Each step acts (`act` gets the run and the first
 * watched row), waits for the watched rows to be open or ended, waits for the card to agree, and captures evidence named
 * after its moment. `expect` is the end every watched row must have;
 * `endedBy: null` means the row ended by its own outcome. `settle` waits for
 * the turn to finish before the first moment; `childView` opens the watched
 * row's own session, where its card is drawn.
 */
const CASES = [
	{
		name: "claude-launch-delist",
		why: "launch, then the task leaves the list before its outcome",
		up: ["--claude-turns", "background-shell-ends-between-turns"],
		hold: ["--claude", "1:85"],
		send: ["Run sleep 8 in the background", claude],
		watch: (row) => row.taskId === "bxtrbpf91",
		card: { open: /"Running sleep 8, running,/, ended: /"Ran sleep 8, done,/ },
		steps: endsBy(release, { endedBy: "delisted", status: "completed" }),
	},
	{
		name: "claude-outcome-then-delist",
		why: "the outcome arrives while the task is still listed; the drop comes after",
		up: ["--claude-turns", "background-shell-outcome-before-delist"],
		hold: ["--claude", "1:85"],
		send: ["Run sleep 8 in the background", claude],
		watch: (row) => row.taskId === "bxtrbpf91",
		card: { open: /"Running sleep 8, running,/, ended: /"Ran sleep 8, done,/ },
		steps: endsBy(release, { endedBy: null, status: "completed" }),
	},
	{
		name: "claude-runner-lost",
		why: "the runner process dies while its background task runs",
		up: ["--claude-turns", "background-shell-ends-between-turns"],
		hold: ["--claude", "1:85"],
		send: ["Run sleep 8 in the background", claude],
		watch: (row) => row.taskId === "bxtrbpf91",
		card: {
			open: /"Running sleep 8, running,/,
			ended: /"Ran sleep 8, no longer running"/,
		},
		steps: endsBy(killRunner, { endedBy: "lost", status: null }),
	},
	{
		name: "codex-stop",
		why: "Stop interrupts the turn and its running subagent",
		up: ["--codex-turn", "subagent-stop"],
		send: ["Spawn a subagent", codex],
		watch: (row) => row.tool === "Task",
		card: {
			open: /"Running Inspect the patch"/,
			ended: /"Delegated Inspect the patch, stopped"/,
		},
		steps: endsBy(stopTurn, { endedBy: null, status: "stopped" }),
	},
	{
		name: "codex-resume",
		why: "a settled subagent takes another turn: its card reopens, then ends again",
		up: ["--codex-turn", "subagent-resume"],
		hold: ["--codex", "9999"],
		send: ["Spawn a subagent", codex],
		watch: (row) => row.tool === "Task",
		card: {
			open: /"Running Inspect the patch"/,
			ended: /"Delegated Inspect the patch"/,
		},
		// Each hold stops just after the child's own turn ends (10006, 20006), so the parent's
		// later wait, closeAgent and subAgentActivity items cannot be what ends the card.
		steps: [
			{ moment: "running", until: "open" },
			{
				moment: "settled",
				act: holdCodex(10_006),
				until: "ended",
				expect: { endedBy: null, status: "completed" },
			},
			{ moment: "resumed", act: holdCodex(20_003), until: "open" },
			{
				moment: "ended",
				act: holdCodex(20_006),
				until: "ended",
				expect: { endedBy: null, status: "completed" },
			},
		],
	},
	{
		name: "cursor-next-send",
		why: "a subagent Cursor backgrounds inside a foreground subagent ends with that subagent, and a later send leaves the end alone",
		up: ["--cursor-trace", "subagent-background-receipt"],
		send: ["Spawn a background subagent", cursor],
		settle: true,
		childView: true,
		watch: (row) => row.callId === "c4-bg-task",
		card: { ended: /"Delegated Watch the build in the background · [^"]+"/ },
		steps: [
			{
				moment: "ended",
				until: "ended",
				expect: { endedBy: null, status: "completed" },
			},
			{
				moment: "next-send",
				act: sendAgain("Spawn it again", cursor),
				until: "ended",
				expect: { endedBy: null, status: "completed" },
			},
		],
	},
];

const runCase = async (spec) => {
	const run = `bge-${spec.name}`;
	const dir = join(OUT, spec.name);
	mkdirSync(dir, { recursive: true });
	const cardShows = (state) => {
		const probe = join(dir, "probe.aria.yml");
		cli(run, "snapshot", "--file", probe);
		const aria = readFileSync(probe, "utf8");
		rmSync(probe);
		// The connection overlay can still cover a card that is already in the snapshot.
		return !aria.includes("status: Connecting") && spec.card[state].test(aria);
	};
	const moments = [];
	const failures = [];
	try {
		cli(run, "up", ...spec.up);
		if (spec.hold) cli(run, "hold", ...spec.hold);
		const [prompt, pick] = spec.send;
		cli(
			run,
			"send",
			prompt,
			"--harness",
			pick.harness,
			"--model",
			pick.model,
			"--provider",
			pick.provider,
			"--no-wait",
		);
		const [first] = await until("the background row to start", () => {
			const watched = rows(run).filter(spec.watch);
			return watched.length > 0 && watched;
		});
		if (spec.settle) cli(run, "wait-settle");
		if (spec.childView) cli(run, "open-session", first.session);
		try {
			cli(run, "click", '[aria-label="Expand turn"]');
		} catch {
			// The turn is already expanded, or has no collapsed toggle.
		}
		for (const step of spec.steps) {
			const action = (await step.act?.(run, first)) ?? "sent the prompt";
			const open = step.until === "open";
			await until(`every watched row to be ${step.until}`, () => {
				const watched = rows(run).filter(spec.watch);
				return (
					watched.length > 0 &&
					watched.every((row) => (row.endedAt === null) === open)
				);
			});
			const storeAt = Date.now();
			// The server's change reaches the card over the socket; give it a bounded moment.
			const cardAgrees = await until(
				"the card to agree",
				() => cardShows(step.until),
				15_000,
			).catch(() => false);
			const cardLagMs = cardAgrees ? Date.now() - storeAt : null;
			cli(run, "screenshot", "--file", join(dir, `${step.moment}.png`));
			cli(run, "snapshot", "--file", join(dir, `${step.moment}.aria.yml`));
			const all = rows(run);
			writeFileSync(
				join(dir, `${step.moment}.rows.json`),
				`${JSON.stringify(all, null, "\t")}\n`,
			);
			const watched = all.filter(spec.watch);
			if (!cardAgrees)
				failures.push(
					`${step.moment}: card never showed ${spec.card[step.until]} within 15s of the store`,
				);
			const wireEnded = {};
			if (step.expect) {
				// .8 will draw the card from the wire alone, so record whether the end reached it.
				const frames = cli(run, "ws-log", "--last", "2000", "--payloads")
					.filter((frame) => frame.direction === "in")
					.map((frame) => JSON.stringify(frame.payload));
				for (const row of watched) {
					const mark =
						step.expect.endedBy === null
							? `"end":${row.endedAt}`
							: `"endedBy":"${step.expect.endedBy}"`;
					wireEnded[row.callId] = frames.some(
						(frame) => frame.includes(row.callId) && frame.includes(mark),
					);
					for (const key of ["endedBy", "status"])
						if (row[key] !== step.expect[key])
							failures.push(
								`${step.moment}: ${row.callId} ${key}=${row[key]}, expected ${step.expect[key]}`,
							);
				}
			}
			moments.push({
				moment: step.moment,
				action,
				expect: step.expect,
				cardLagMs,
				wireEnded,
				rows: watched,
			});
		}
	} catch (error) {
		failures.push(String(error.message ?? error));
		try {
			cli(run, "screenshot", "--file", join(dir, "failed.png"));
			cli(run, "snapshot", "--file", join(dir, "failed.aria.yml"));
			writeFileSync(
				join(dir, "failed.rows.json"),
				`${JSON.stringify(rows(run), null, "\t")}\n`,
			);
			writeFileSync(
				join(dir, "failed.turns.json"),
				`${JSON.stringify(cli(run, "store", "sql", "SELECT session_id, state FROM turns"), null, "\t")}\n`,
			);
		} catch {
			// Nothing more to capture when the server never came up.
		}
	} finally {
		try {
			cli(run, "down");
		} catch (error) {
			console.error(`${run}: down failed: ${error.message}`);
		}
	}
	return {
		case: spec.name,
		why: spec.why,
		pass: failures.length === 0,
		failures,
		moments,
	};
};

const only = process.argv.slice(2);
const results = [];
for (const spec of CASES.filter(
	(c) => only.length === 0 || only.includes(c.name),
)) {
	const result = await runCase(spec);
	console.log(
		`${result.pass ? "PASS" : "FAIL"} ${result.case}${result.pass ? "" : `: ${result.failures.join("; ")}`}`,
	);
	results.push(result);
}

mkdirSync(OUT, { recursive: true });
writeFileSync(
	join(OUT, "artifact.json"),
	`${JSON.stringify(results, null, "\t")}\n`,
);
const cell = (value) =>
	value === null || value === undefined ? "NULL" : String(value);
const table = [
	"| case | moment | row | ended_at | ended_by | status | expected | end on the wire | card agreed after | result |",
	"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	...results.flatMap((r) =>
		r.moments.flatMap((m) =>
			m.rows.map(
				(row) =>
					`| ${r.case} | ${m.moment} | ${row.tool} ${row.callId} | ${cell(row.endedAt)} | ${cell(row.endedBy)} | ${cell(row.status)} | ${m.expect ? `${cell(m.expect.endedBy)} / ${cell(m.expect.status)}` : "open"} | ${m.expect ? (m.wireEnded[row.callId] ? "yes" : "no") : ""} | ${m.cardLagMs === null ? "never" : `${m.cardLagMs} ms`} | ${r.pass ? "pass" : "FAIL"} |`,
			),
		),
	),
	"",
	...results
		.filter((r) => !r.pass)
		.map((r) => `- ${r.case}: ${r.failures.join("; ")}`),
];
writeFileSync(join(OUT, "summary.md"), `${table.join("\n")}\n`);
console.log(`artifact: ${join(OUT, "artifact.json")}`);
process.exit(results.every((r) => r.pass) ? 0 : 1);
