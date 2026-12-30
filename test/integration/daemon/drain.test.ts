/* Worker activity and drain end to end, on a built daemon with the fake Claude
 * SDK. Ways this could fail:
 * - A start racing the drain is neither counted nor refused, or is refused after
 *   it was stored: browser sends and MCP launches are raced against BeginDrain,
 *   and each must be running work or a retryable refusal that left nothing.
 * - An open question, a permission prompt, a live terminal or a child run is
 *   missed: each is left as the only blocker in turn, and none is safe to stop.
 * - A job that outlives its turn is missed: a title still being written, and a
 *   setup script in a session with no message, each block on their own.
 * - Keep-awake can be turned on during a drain, or can't be turned off.
 * - A second BeginDrain mints another id, or drops the first.
 * - A stale or invented id confirms: after a cancel, a new drain and a restart.
 * - Cancel does not reopen: the refused launch is retried and must run.
 * - Draining blocks the reads, answers and Stops that let work finish.
 * - A drive token can drain, or a paired device without maintenance can.
 * - The snapshot carries a prompt or a title.
 * - The CLI reads an unreachable daemon as idle.
 * Every exchange is written to test-results/drain/report.json.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { WsRpcRequest } from "../../../src/lib/contracts/ws-rpc.js";
import { environmentPermissions } from "../../../src/lib/server/environment-access.js";
import { connectMcp, type McpExchange } from "../../helpers/mcp-client.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const DIST = resolve(process.env["CONDUIT_TEST_DIST"] ?? "dist");
const PROJECT = "process-test";
const ORIGIN = "drain-test";

describe("worker drain", () => {
	let harness: ProcessHarness | undefined;
	const exchanges: McpExchange[] = [];

	afterEach(async () => {
		const logs = harness?.logTail;
		try {
			await harness?.dispose();
		} finally {
			mkdirSync("test-results/drain", { recursive: true });
			writeFileSync(
				"test-results/drain/report.json",
				JSON.stringify({ exchanges, proof: harness?.proof(), logs }, null, 2),
			);
			harness = undefined;
		}
	});

	it("counts or refuses every racing start, and is safe only once nothing is left", async () => {
		const fixture = ProcessHarness.create({
			dist: DIST,
			foregroundCli: true,
			capabilityModels: [
				{ id: "sonnet", name: "Sonnet", providerId: "claude", variants: {} },
			],
		});
		harness = fixture;
		const gitEnv = Object.fromEntries(
			Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
		);
		for (const args of [
			["init", "-b", "main"],
			[
				...["-c", "user.name=Drain", "-c", "user.email=drain@example.test"],
				...["-c", "core.hooksPath=/dev/null"],
				...["commit", "--allow-empty", "-m", "Initial commit"],
			],
		])
			execFileSync("git", ["-C", fixture.projectDir, ...args], {
				env: gitEnv,
				stdio: "pipe",
			});
		await fixture.restart({ skipBrowserProbe: true });

		const rpc = async <R extends WsRpcRequest>(request: R) => {
			const reply = await fixture.requestRpc(request);
			exchanges.push({ call: request._tag, request, reply });
			return reply;
		};
		/** The typed error a refused call fails with. */
		const refused = async (request: WsRpcRequest) => {
			const error = await fixture.requestRpc(request).then(
				() => undefined,
				(cause: unknown) => cause as { code?: string; message: string },
			);
			exchanges.push({
				call: request._tag,
				request,
				reply: { code: error?.code, message: error?.message },
			});
			return error;
		};
		const query = <Row>(sql: string, ...values: string[]) => {
			const db = new Database(fixture.daemonStorePath(), { readonly: true });
			try {
				return db.prepare(sql).all(...values) as Row[];
			} finally {
				db.close();
			}
		};
		const activity = () => rpc({ _tag: "GetActivity" });
		/** Ask again, as a scheduler does, while a turn's last events still land. */
		const askUntil = async <A>(
			ask: () => Promise<A>,
			accepts: (answer: A) => boolean,
		) => {
			let answer = await ask();
			for (let asked = 1; asked < 200 && !accepts(answer); asked += 1)
				answer = await ask();
			return answer;
		};
		const check = (drainId: string) => rpc({ _tag: "CheckDrain", drainId });

		const args = ["mcp", "token", "create", "--name", "lead"];
		const created = await fixture.runCli([
			...args,
			"--access",
			"drive",
			"--ceiling",
			"acceptEdits",
		]);
		const secret = created.output.match(/^([A-Za-z0-9_-]{43})$/m)?.[1];
		if (!secret) throw new Error(`no token in: ${created.output}`);
		const lead = await connectMcp(fixture.baseUrl, secret, exchanges);
		try {
			const capabilities = await lead.callTool("conduit_capabilities", {
				projectSlug: PROJECT,
			});
			const provider = (
				capabilities.structuredContent as {
					providers: { id: string; driver: string }[];
				}
			).providers.find(({ driver }) => driver === "claude")?.id;
			if (!provider) throw new Error("no Claude account in capabilities");
			const tryLaunch = (brief: string, permissionMode = "acceptEdits") =>
				lead.callTool("conduit_session_launch", {
					projectSlug: PROJECT,
					brief,
					provider,
					model: "sonnet",
					workspace: "local",
					clientRequestId: brief,
					permissionMode,
				});
			const launch = async (brief: string, permissionMode?: string) => {
				const launched = await tryLaunch(brief, permissionMode);
				expect(launched.isError).not.toBe(true);
				return launched.structuredContent as {
					sessionId: string;
					inputId: string;
				};
			};
			const wait = async (sessionId: string, afterInputId?: string) => {
				const waited = await lead.callTool("conduit_session_wait", {
					sessionId,
					...(afterInputId ? { afterInputId } : {}),
					timeoutSeconds: 20,
				});
				return waited.structuredContent as { state: string };
			};
			const stop = async (sessionId: string) => {
				await rpc({ _tag: "CancelSession", sessionId, commandId: sessionId });
				expect((await wait(sessionId)).state).toBe("idle");
			};
			const code = (reply: Awaited<ReturnType<typeof tryLaunch>>) =>
				(
					JSON.parse(
						(reply.content as { text: string }[])[0]?.text ?? "{}",
					) as { code?: string }
				).code;

			// Before any drain: idle work is idle, and a repeat keeps its start.
			const parent = await launch("Summarise secret-brief");
			expect((await wait(parent.sessionId, parent.inputId)).state).toBe("idle");
			const targets = await Promise.all(
				["one", "two", "three"].map((name) => launch(`Target ${name}`)),
			);
			await Promise.all(
				targets.map(({ sessionId, inputId }) => wait(sessionId, inputId)),
			);
			let idleSince: number | null = null;
			const quiet = await askUntil(activity, (seen) => {
				const held = seen.idle && seen.idleSince === idleSince;
				idleSince = seen.idleSince;
				return held;
			});
			expect(quiet).toMatchObject({
				complete: true,
				idle: true,
				drain: null,
				counts: {
					starting: 0,
					running: 0,
					queued: 0,
					questions: 0,
					approvals: 0,
					terminals: 0,
					keepAwake: 0,
				},
			});
			expect(quiet.environmentId).toBeTruthy();
			expect(quiet.idleSince).not.toBeNull();
			expect(JSON.stringify(quiet)).not.toMatch(/secret-brief|Summarise/);
			const later = await activity();
			expect(later.idleSince).toBe(quiet.idleSince);
			expect(later.observedAt).toBeGreaterThan(quiet.observedAt);

			// Work a list of idle top-level sessions would miss.
			const question = await launch("question-drain", "ask");
			const approval = await launch("approval-drain", "ask");
			expect((await wait(question.sessionId, question.inputId)).state).toBe(
				"needs_answer",
			);
			expect((await wait(approval.sessionId, approval.inputId)).state).toBe(
				"needs_approval",
			);
			const titled = await launch("hold-title");
			expect((await wait(titled.sessionId, titled.inputId)).state).toBe("idle");
			const releaseSetup = join(fixture.root, "release-setup");
			await rpc({
				_tag: "SaveProject",
				slug: PROJECT,
				folders: [fixture.projectDir],
				setupScript: `while [ ! -f '${releaseSetup}' ]; do sleep 0.05; done`,
			});
			await rpc({
				_tag: "CreateSession",
				permissionMode: "ask",
				projectSlug: PROJECT,
				originId: ORIGIN,
				providerId: provider,
				model: { providerId: "claude", modelId: "sonnet" },
				title: "Setting up",
				newWorktree: true,
			});
			await rpc({ _tag: "CreatePty", projectSlug: PROJECT, originId: ORIGIN });
			const child = await rpc({
				_tag: "StartSideThread",
				sessionId: parent.sessionId,
				title: "Child",
				inputId: "child-input",
				text: "stall-child",
			});
			await fixture.waitForMark(
				(mark) => mark.kind === "enqueue" && mark.request === "stall-child",
			);
			expect(await activity()).toMatchObject({
				idle: false,
				idleSince: null,
				counts: { questions: 1, approvals: 1, terminals: 1 },
			});

			// The race: sends and launches on both sides of BeginDrain.
			const sendTo = (index: number) => {
				const inputId = `race-send-${index}`;
				return fixture
					.requestRpc({
						_tag: "input.submit",
						sessionId: targets[index]?.sessionId ?? "",
						inputId,
						text: `stall-send-${index}`,
						delivery: "queue",
						originId: inputId,
					})
					.then(
						(reply) => ({ inputId, admitted: reply.ok, code: undefined }),
						(error: { code?: string }) => ({
							inputId,
							admitted: false,
							code: error.code,
						}),
					);
			};
			const launchRace = async (index: number) => {
				const brief = `stall-launch-${index}`;
				const reply = await tryLaunch(brief);
				return reply.isError
					? { brief, admitted: false, code: code(reply) }
					: { brief, admitted: true, code: undefined };
			};
			const before = [sendTo(0), launchRace(0), sendTo(1), launchRace(1)];
			const beginning = rpc({ _tag: "BeginDrain" });
			const after = [sendTo(2), launchRace(2)];
			const drain = await beginning;
			const raced = await Promise.all([...before, ...after]);
			exchanges.push({ call: "race", request: {}, reply: raced });
			for (const start of raced) {
				const text =
					"brief" in start
						? start.brief
						: start.inputId.replace("race-send", "stall-send");
				const stored = query<{ type: string }>(
					"SELECT type FROM events WHERE type = 'input.admitted' AND json_extract(data, '$.request.text') = ?",
					text,
				);
				expect(stored).toHaveLength(start.admitted ? 1 : 0);
				if (!start.admitted)
					expect(start.code).toBe("brief" in start ? "Draining" : "draining");
			}
			const admitted = raced.filter((start) => start.admitted).length;
			const { starting, running, queued } = drain.activity.counts;
			// The child and the two prompts' turns are running as well.
			expect(
				(starting ?? 0) + (running ?? 0) + (queued ?? 0),
			).toBeGreaterThanOrEqual(admitted + 1);
			expect(drain.activity.drain).toEqual({
				id: drain.drainId,
				since: drain.since,
			});

			// Idempotent, and the gate holds for each kind of start.
			expect((await rpc({ _tag: "BeginDrain" })).drainId).toBe(drain.drainId);
			for (const request of [
				{
					_tag: "input.submit",
					sessionId: parent.sessionId,
					inputId: "late-send",
					text: "Late",
					delivery: "queue",
				},
				{ _tag: "CreatePty", projectSlug: PROJECT, originId: ORIGIN },
				{ _tag: "SetKeepAwake", enabled: true },
				{ _tag: "SetKeepAwakeCommand", command: "true", args: [] },
				{
					_tag: "StartSideThread",
					sessionId: parent.sessionId,
					title: "Late child",
					inputId: "late-child",
					text: "Late",
				},
			] satisfies WsRpcRequest[])
				expect(await refused(request)).toMatchObject({ code: "draining" });
			await rpc({ _tag: "SetKeepAwake", enabled: false });
			expect(code(await tryLaunch("Late launch"))).toBe("Draining");
			expect(
				await refused({ _tag: "CheckDrain", drainId: "invented" }),
			).toMatchObject({ code: "drain-not-current" });

			// A drive token has no way to drain, and a paired device needs maintenance.
			const tools = (await lead.listTools()).tools.map(({ name }) => name);
			expect(tools.filter((name) => /drain/i.test(name))).toEqual([]);
			const forged = await fetch(new URL("/rpc", fixture.baseUrl), {
				method: "POST",
				headers: { Authorization: `Bearer ${secret}` },
				body: JSON.stringify({ _tag: "CancelDrain", drainId: drain.drainId }),
			});
			expect(forged.ok).toBe(false);
			expect((await activity()).drain?.id).toBe(drain.drainId);
			expect([
				environmentPermissions.BeginDrain,
				environmentPermissions.CancelDrain,
				environmentPermissions.CheckDrain,
			]).toEqual(["maintenance", "maintenance", "maintenance"]);

			// Stops still work. Then each blocker in turn is the last one left.
			const stalled = query<{ session_id: string }>(
				"SELECT session_id FROM events WHERE type = 'input.admitted' AND json_extract(data, '$.request.text') LIKE 'stall-%' AND session_id != ?",
				child.sessionId,
			);
			await Promise.all(stalled.map(({ session_id }) => stop(session_id)));
			const blocked = await check(drain.drainId);
			expect(blocked).toMatchObject({
				safeToStop: false,
				activity: {
					counts: { questions: 1, approvals: 1, terminals: 1, queued: 0 },
				},
			});

			await stop(question.sessionId);
			await stop(approval.sessionId);
			expect(await check(drain.drainId)).toMatchObject({
				safeToStop: false,
				activity: { counts: { questions: 0, approvals: 0, running: 1 } },
			});
			await stop(child.sessionId);
			expect(await check(drain.drainId)).toMatchObject({
				safeToStop: false,
				activity: { counts: { running: 0, terminals: 1 } },
			});
			const { ptys } = await rpc({
				_tag: "ListPtys",
				projectSlug: PROJECT,
				originId: ORIGIN,
			});
			for (const { id } of ptys)
				await rpc({ _tag: "ClosePty", projectSlug: PROJECT, ptyId: id });
			// The setup script and the title are all that is left, then the title.
			const only = async (starting: number) =>
				expect(
					await askUntil(
						() => check(drain.drainId),
						({ activity: { counts } }) =>
							counts.starting === starting &&
							counts.background === 0 &&
							counts.terminals === 0,
					),
				).toMatchObject({
					safeToStop: false,
					activity: {
						idle: false,
						counts: { starting, running: 0, queued: 0, background: 0 },
					},
				});
			await only(2);
			writeFileSync(releaseSetup, "");
			await only(1);
			writeFileSync(join(fixture.root, "release-title"), "");
			expect(
				await askUntil(
					() => check(drain.drainId),
					({ safeToStop }) => safeToStop,
				),
			).toMatchObject({
				safeToStop: true,
				activity: { complete: true, idle: true },
			});

			// The CLI agrees, and a wrong id is not a confirmation.
			const cliCheck = await fixture.runCli([
				"drain",
				"--check",
				drain.drainId,
			]);
			expect(cliCheck.code).toBe(0);
			expect(JSON.parse(cliCheck.output)).toMatchObject({ safeToStop: true });
			expect((await fixture.runCli(["drain", "--check", "stale"])).code).toBe(
				1,
			);

			// Cancel reopens the gate for the very launch it refused.
			const wrongCancel = await refused({
				_tag: "CancelDrain",
				drainId: "invented",
			});
			expect(wrongCancel).toMatchObject({ code: "drain-not-current" });
			await rpc({ _tag: "CancelDrain", drainId: drain.drainId });
			expect(
				await refused({ _tag: "CheckDrain", drainId: drain.drainId }),
			).toMatchObject({ code: "drain-not-current" });
			const resumed = await launch("Late launch");
			expect((await wait(resumed.sessionId, resumed.inputId)).state).toBe(
				"idle",
			);

			// A restart drops the drain with its id.
			const second = await rpc({ _tag: "BeginDrain" });
			expect(second.drainId).not.toBe(drain.drainId);
			await fixture.kill();
			await fixture.restart({ skipBrowserProbe: true });
			expect(
				await refused({ _tag: "CheckDrain", drainId: second.drainId }),
			).toMatchObject({ code: "drain-not-current" });
			const reborn = await activity();
			expect(reborn.drain).toBeNull();
			expect(reborn.generation).not.toBe(quiet.generation);
			expect(reborn.environmentId).toBe(quiet.environmentId);

			// A daemon that is not there is never idle.
			await rpc({ _tag: "Shutdown" });
			await fixture.waitForExit();
			const gone = await fixture.runCli(["activity"]);
			expect(gone.code).toBe(1);
			expect(gone.output).not.toMatch(/"idle": ?true/);
		} finally {
			await lead.close();
		}
	});
});
