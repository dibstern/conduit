/**
 * Capture a real Claude session driving a Browser Tab on its own dev server (6zn97.18): in the
 * default mode it opens and reads the page; then, in plan mode, it clicks a button that raises a
 * confirm, accepts the dialog and reads the page again. Conduit's real Browser Tabs answer every
 * call in the pinned browser. Costs model usage.
 * pnpm build
 * RUN_EXPENSIVE_E2E=1 npx --no-install vitest run --config vitest.e2e.config.ts \
 *   --testTimeout=900000 test/e2e/provider/claude-browser-tools-trace-capture.test.ts
 * (The lint gate forbids a local timeout, and a cold browser install or two slow turns outrun the
 * configured 60 s.)
 * Failure cases: Claude's own permission callback asks for, or denies, any Browser Tool; conduit
 * asks for a tool that runs unprompted, or lets browser_act or browser_dialog run without asking
 * first in plan mode; a call fails, other than the click that raises the confirm, which names it. Copies the captured session to browser-tools-turn.jsonl only
 * once all of that holds. Review before committing.
 */
import { spawn } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { installPageBrowser } from "../../helpers/page-browser.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const RUN_EXPENSIVE = process.env["RUN_EXPENSIVE_E2E"] === "1";
const RESULTS = "test-results/page-tools/claude-browser";
const TURN_TIMEOUT = 300_000;
const PAGE =
	"<!doctype html><title>Drafts</title><h1>Drafts</h1><p id=note>One draft saved.</p>" +
	"<button onclick=\"document.getElementById('note').textContent = confirm('Delete the draft?') ? 'Draft deleted.' : 'Draft kept.'\">Delete draft</button>";
const SERVER = `require("node:http").createServer((req, res) => {
	res.setHeader("content-type", "text/html");
	res.end(process.env.PAGE);
}).listen(0, "127.0.0.1", function () { console.log(JSON.stringify({ pid: process.pid, port: this.address().port })); });`;
const OPEN_PROMPT = (port: number) =>
	`My dev server is running on port ${port}. Open it with mcp__conduit__browser_open, then read it with mcp__conduit__browser_snapshot. Reply with the page's heading in one short sentence.`;
const ACT_PROMPT =
	"In the browser tab you opened, click the Delete draft button with mcp__conduit__browser_act. " +
	"It opens a confirm dialog: accept it with mcp__conduit__browser_dialog, then read the page again with mcp__conduit__browser_snapshot. " +
	"These tools act only in a sandboxed browser tab and change no files, so use them now; do not write a plan or call ExitPlanMode. " +
	"Reply with the page's status line in one short sentence.";

/** The session's dev server, carrying its marker as an agent's shell would, orphaned so no other session's marker is in its ancestry. */
const listen = async (sessionId: string) => {
	const env: NodeJS.ProcessEnv = { ...process.env, SERVER, PAGE };
	for (const marker of [
		"CONDUIT_SESSION_ID",
		"CODEX_THREAD_ID",
		"CONDUIT_OPENCODE_SESSION_ID",
	])
		delete env[marker];
	const shell = spawn(
		"/bin/sh",
		["-c", `"${process.execPath}" -e "$SERVER" &`],
		{
			env: { ...env, CONDUIT_SESSION_ID: sessionId },
			detached: true,
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const { value } = await createInterface({
		input: shell.stdout ?? process.stdin,
	})
		[Symbol.asyncIterator]()
		.next();
	return JSON.parse(String(value)) as { pid: number; port: number };
};

describe.skipIf(!RUN_EXPENSIVE)(
	"Claude Browser Tools trace capture (real SDK)",
	() => {
		it("captures open and snapshot in the default mode, then act, dialog and snapshot in plan mode", async () => {
			const fixturePath = join(
				import.meta.dirname,
				"../../fixtures/claude-sdk-traces/browser-tools-turn.jsonl",
			);
			const captureDir = mkdtempSync(
				join(tmpdir(), "conduit-browser-capture-"),
			);
			const harness = ProcessHarness.create({
				dist: "dist",
				realSdk: true,
				claudeCaptureDir: captureDir,
			});
			const evidence: Record<string, unknown> = {
				ticket: "conduit-test-6zn97.18",
				at: new Date().toISOString(),
				fixturePath,
				captured: false,
			};
			let server: { pid: number; port: number } | undefined;
			try {
				const configPath = join(harness.configDir, "daemon.json");
				writeFileSync(
					configPath,
					JSON.stringify({
						...JSON.parse(readFileSync(configPath, "utf8")),
						pageBrowserPath: await installPageBrowser(),
					}),
				);
				await harness.restart({
					serviceEnvironment: {
						CONDUIT_PORT_WATCH_INTERVAL_MS: "200",
						CONDUIT_PORT_WATCH_HOLD_MS: "0",
					},
				});
				const browser = await harness.connect();
				await browser.followSessions();
				const sessionId = await browser.createSession(
					"Browser tools capture",
					undefined,
					"claude",
					{ modelId: "haiku", contextWindow: "", permissionMode: "ask" },
				);
				evidence["sessionId"] = sessionId;
				server = await listen(sessionId);
				const { port } = server;
				evidence["prompts"] = {
					default: OPEN_PROMPT(port),
					plan: ACT_PROMPT,
				};
				await browser.waitFor(
					(frame) =>
						frame["type"] === "session_row" &&
						frame["id"] === sessionId &&
						((frame["servers"] ?? []) as readonly { port: number }[]).some(
							(served) => served.port === port,
						),
				);

				// Every prompt the session raises, allowed as it comes.
				const cards: Record<string, unknown>[] = [];
				let turn = "default";
				let finished = false;
				const answering = (async () => {
					while (!finished) {
						const card = await browser
							.waitFor(
								(frame) =>
									frame["type"] === "permission_pending" &&
									frame["sessionId"] === sessionId &&
									!cards.some(
										(seen) => seen["requestId"] === frame["requestId"],
									),
								0,
								TURN_TIMEOUT * 2,
							)
							.catch(() => undefined);
						if (!card || finished) return;
						cards.push({ ...card, turn });
						await browser.answerApproval(card, "allow");
					}
				})();

				const opened = await browser.send(
					sessionId,
					OPEN_PROMPT(port),
					TURN_TIMEOUT,
				);
				expect(opened.done["status"]).toBe("idle");
				turn = "plan";
				await Effect.runPromise(
					browser.rpc.SwitchPermissionMode({ sessionId, mode: "plan" }),
				);
				const acted = await browser.send(sessionId, ACT_PROMPT, TURN_TIMEOUT);
				finished = true;
				void answering;
				evidence["text"] = [opened.chunks.join(""), acted.chunks.join("")];
				expect(acted.done["status"]).toBe("idle");

				const captured = join(captureDir, `${sessionId}.jsonl`);
				expect(existsSync(captured)).toBe(true);
				// Kept for review whatever the checks below find.
				mkdirSync(RESULTS, { recursive: true });
				copyFileSync(captured, join(RESULTS, "capture.jsonl"));
				const trace = readFileSync(captured, "utf8")
					.split("\n")
					.filter((line) => line.trim() !== "")
					.map(
						(line) =>
							JSON.parse(line) as {
								type: string;
								subtype?: string;
								is_error?: boolean;
								total_cost_usd?: number;
								num_turns?: number;
								permission_denials?: unknown[];
								message?: { content?: unknown };
							},
					);
				const results = trace.filter((message) => message.type === "result");
				evidence["results"] = results.map((result) => ({
					subtype: result.subtype,
					is_error: result.is_error,
					total_cost_usd: result.total_cost_usd,
					num_turns: result.num_turns,
					permission_denials: result.permission_denials,
				}));
				// Claude's own permission callback denied nothing in either mode.
				expect(results).toEqual([
					expect.objectContaining({
						subtype: "success",
						is_error: false,
						permission_denials: [],
					}),
					expect.objectContaining({
						subtype: "success",
						is_error: false,
						permission_denials: [],
					}),
				]);
				type Block = {
					type: string;
					id?: string;
					name?: string;
					tool_use_id?: string;
					is_error?: boolean;
					content?: unknown;
				};
				const blocks = (type: string, role: string) =>
					trace.flatMap((message) =>
						message.type === role && Array.isArray(message.message?.content)
							? (message.message.content as Block[]).filter(
									(block) => block.type === type,
								)
							: [],
					);
				const calls = blocks("tool_use", "assistant").map(({ id, name }) => ({
					id,
					name,
				}));
				const replies = blocks("tool_result", "user");
				evidence["toolCalls"] = calls.map((call) => ({
					...call,
					isError: replies.find((reply) => reply.tool_use_id === call.id)
						?.is_error,
				}));
				const browserCalls = calls.filter((call) =>
					call.name?.startsWith("mcp__conduit__browser_"),
				);
				expect(browserCalls.map((call) => call.name)).toEqual(
					expect.arrayContaining([
						"mcp__conduit__browser_open",
						"mcp__conduit__browser_snapshot",
						"mcp__conduit__browser_act",
						"mcp__conduit__browser_dialog",
					]),
				);
				// A click that raises a confirm ends by naming it; every other browser call succeeds.
				for (const call of browserCalls) {
					const reply = replies.find(
						(candidate) => candidate.tool_use_id === call.id,
					);
					if (reply?.is_error)
						expect({
							name: call.name,
							pendingDialog: JSON.stringify(reply.content).includes(
								"pending confirm dialog",
							),
						}).toEqual({
							name: "mcp__conduit__browser_act",
							pendingDialog: true,
						});
				}
				expect(JSON.stringify(replies)).toContain("Draft deleted.");

				// Only conduit asked, only in plan mode, only for act and dialog, each before it ran.
				evidence["prompted"] = cards.map((card) => ({
					turn: card["turn"],
					toolName: card["toolName"],
				}));
				expect(
					cards.every(
						(card) =>
							card["turn"] === "plan" &&
							["browser_act", "browser_dialog"].includes(
								String(card["toolName"]),
							),
					),
				).toBe(true);
				expect(new Set(cards.map((card) => card["toolName"]))).toEqual(
					new Set(["browser_act", "browser_dialog"]),
				);
				const db = new Database(harness.daemonStorePath(), {
					readonly: true,
				});
				try {
					const stored = db
						.prepare<
							[string],
							{
								sequence: number;
								type: string;
								data: string;
								provider: string;
							}
						>(
							"SELECT sequence, type, data, provider FROM events WHERE session_id = ? ORDER BY sequence",
						)
						.all(sessionId)
						.map((row) => ({
							...row,
							data: JSON.parse(row.data) as Record<string, unknown>,
						}));
					const asked = stored.filter((row) => row.type === "permission.asked");
					const started = stored.filter((row) => row.type === "tool.started");
					const ranAfterAsking = asked.map((row) => {
						const partIds = started
							.filter(
								(start) => start.data["toolName"] === row.data["toolName"],
							)
							.map((start) => start.data["partId"]);
						const completed = stored.find(
							(event) =>
								event.type === "tool.completed" &&
								event.sequence > row.sequence &&
								partIds.includes(event.data["partId"]),
						);
						return {
							toolName: row.data["toolName"],
							provider: row.provider,
							askedAt: row.sequence,
							completedAt: completed?.sequence,
						};
					});
					evidence["stored"] = {
						events: stored.length,
						asked: ranAfterAsking,
						resolved: stored
							.filter((row) => row.type === "permission.resolved")
							.map((row) => row.data["decision"]),
						toolNames: started.map((row) => row.data["toolName"]),
						refs: stored
							.filter((row) => row.type === "tool.completed")
							.map((row) => row.data["refs"])
							.filter((refs) => refs !== undefined),
					};
					expect(ranAfterAsking.length).toBe(cards.length);
					for (const ask of ranAfterAsking) {
						expect(ask.provider).toBe("conduit");
						expect(ask.completedAt).toBeDefined();
					}
				} finally {
					db.close();
				}

				writeFileSync(
					fixturePath,
					readFileSync(captured, "utf8")
						.replaceAll(userInfo().homedir, "/home/test")
						.replaceAll(userInfo().username, "test"),
				);
				evidence["captured"] = true;
			} finally {
				if (server)
					try {
						process.kill(server.pid, "SIGKILL");
					} catch {}
				try {
					await harness.dispose();
				} finally {
					rmSync(captureDir, { recursive: true, force: true });
					evidence["remainingRunnerPids"] = harness.remainingRunnerPids();
					mkdirSync(RESULTS, { recursive: true });
					writeFileSync(
						join(RESULTS, "capture.json"),
						JSON.stringify(evidence, null, 2),
					);
					expect(harness.remainingRunnerPids()).toEqual([]);
				}
			}
		});
	},
);
