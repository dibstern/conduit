/* The session orchestration tools inside a session, on a built daemon with the fake Claude SDK:
 * - With Session tools on, a Claude session in acceptEdits is offered all nine
 *   tools. It launches a session through conduit_session_launch, at its own
 *   mode, recorded as launched by it. conduit_session_wait after the brief
 *   returns the launched session idle once the brief's turn has completed.
 * - Turned off, a new session is offered none of them, and a call from the
 *   runner that declared them before is refused with the off text.
 * Failure modes: the switch does not reach the runner's declaration, or the
 * daemon still answers once it is off; the call runs as a token or another
 * session instead of the calling one; a launch widens the caller's mode; the
 * wait returns before the brief's turn ends.
 * Every call and reply, and the store's evidence, is written to
 * test-results/mcp-in-session/report.json.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessHarness } from "../../helpers/process-harness.js";

const DIST = resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist");
const RESULTS = "test-results/mcp-in-session";
const SESSION_TOOLS = [
	"conduit_project_list",
	"conduit_capabilities",
	"conduit_session_list",
	"conduit_session_read",
	"conduit_session_launch",
	"conduit_session_wait",
	"conduit_session_send",
	"conduit_session_answer",
	"conduit_session_interrupt",
].map((name) => `mcp__conduit__${name}`);

describe("Session tools in a session", () => {
	let harness: ProcessHarness | undefined;
	const evidence: Record<string, unknown> = {};

	afterEach(async () => {
		const logs = harness?.logTail;
		const calls = harness?.marks.filter(
			({ kind }) => kind === "mcp-tool-call" || kind === "mcp-tools",
		);
		try {
			await harness?.dispose();
		} finally {
			mkdirSync(RESULTS, { recursive: true });
			writeFileSync(
				join(RESULTS, "report.json"),
				JSON.stringify(
					{
						ticket: "conduit-test-md2y.7",
						evidence,
						calls,
						proof: harness?.proof(),
						logs,
					},
					null,
					2,
				),
			);
			harness = undefined;
		}
	});

	it("a session launches and waits on another session while Session tools is on, and is offered none once it is off", async () => {
		const fixture = ProcessHarness.create({
			dist: DIST,
			foregroundCli: true,
			capabilityModels: [
				{
					id: "sonnet",
					name: "Sonnet",
					providerId: "claude",
					contextWindowOptions: [{ value: "200k", label: "200K" }],
				},
			],
		});
		harness = fixture;
		const configPath = join(fixture.configDir, "daemon.json");
		writeFileSync(
			configPath,
			JSON.stringify({
				...JSON.parse(readFileSync(configPath, "utf8")),
				sessionTools: true,
			}),
		);
		await fixture.restart();
		const browser = await fixture.connect();

		/** One turn of the session that calls a conduit tool; its reply's text and error flag. */
		const call = async (
			sessionId: string,
			name: string,
			args: Record<string, unknown>,
		) => {
			const cursor = fixture.marks.length;
			await browser.send(
				sessionId,
				`conduit-tool-call ${name} ${JSON.stringify(args)}`,
			);
			const mark = fixture.marks
				.slice(cursor)
				.find((candidate) => candidate.kind === "mcp-tool-call");
			if (mark?.kind !== "mcp-tool-call")
				throw new Error(`No ${name} call marked`);
			const text = mark.result.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("");
			return { isError: mark.result.isError === true, text };
		};
		const offered = async (sessionId: string) => {
			const cursor = fixture.marks.length;
			await browser.send(sessionId, "conduit-tools-offered");
			const mark = fixture.marks
				.slice(cursor)
				.find((candidate) => candidate.kind === "mcp-tools");
			if (mark?.kind !== "mcp-tools") throw new Error("No tool listing marked");
			return mark.toolNames.filter((name) => SESSION_TOOLS.includes(name));
		};

		const lead = await browser.createSession("Lead", undefined, "claude", {
			permissionMode: "acceptEdits",
		});
		expect(await offered(lead)).toEqual(SESSION_TOOLS);

		const capabilities = await call(lead, "conduit_capabilities", {
			projectSlug: "process-test",
		});
		expect(capabilities.isError).toBe(false);
		const provider = (
			JSON.parse(capabilities.text) as {
				providers: { id: string; driver: string }[];
			}
		).providers.find(({ driver }) => driver === "claude")?.id;
		if (!provider) throw new Error("no Claude account in capabilities");

		const launched = await call(lead, "conduit_session_launch", {
			projectSlug: "process-test",
			brief: "Summarise this repository",
			provider,
			model: "sonnet",
			workspace: "local",
			title: "Launched in session",
			clientRequestId: "task-1",
		});
		expect(launched.isError).toBe(false);
		const ids = JSON.parse(launched.text) as {
			sessionId: string;
			inputId: string;
		};
		expect(ids).toEqual({
			sessionId: expect.stringMatching(/^ses_/),
			inputId: expect.any(String),
		});

		const waited = await call(lead, "conduit_session_wait", {
			sessionId: ids.sessionId,
			afterInputId: ids.inputId,
			timeoutSeconds: 60,
		});
		expect(waited.isError).toBe(false);
		const state = JSON.parse(waited.text) as Record<string, unknown>;
		evidence["wait"] = state;
		expect(state).toMatchObject({ state: "idle" });

		const db = new Database(fixture.daemonStorePath(), { readonly: true });
		try {
			evidence["launched"] = db
				.prepare(
					"SELECT id, parent_id, launched_by, permission_mode FROM sessions WHERE id = ?",
				)
				.get(ids.sessionId);
			evidence["turns"] = db
				.prepare(
					"SELECT type FROM events WHERE session_id = ? AND type IN ('input.admitted', 'turn.completed') ORDER BY sequence",
				)
				.all(ids.sessionId);
		} finally {
			db.close();
		}
		expect(evidence["launched"]).toEqual({
			id: ids.sessionId,
			parent_id: null,
			launched_by: lead,
			permission_mode: "acceptEdits",
		});
		expect(evidence["turns"]).toEqual([
			{ type: "input.admitted" },
			{ type: "turn.completed" },
		]);

		await Effect.runPromise(browser.rpc.SetSessionTools({ enabled: false }));
		const refused = await call(lead, "conduit_session_list", {
			projectSlug: "process-test",
		});
		expect(refused).toEqual({
			isError: true,
			text: "Session tools are turned off in conduit's Daemon Settings, so the call did not run.",
		});
		const after = await browser.createSession("After", undefined, "claude", {
			permissionMode: "acceptEdits",
		});
		expect(await offered(after)).toEqual([]);
	});
});
