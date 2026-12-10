import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	CursorAgentOptions,
	CursorCustomTool,
} from "../../../../src/lib/provider/cursor/sdk-port.js";
import { createTraceCursorSdkPort } from "../../../../src/lib/provider/cursor/sdk-trace-player.js";
import { cursorCredentialFixture } from "../../../helpers/cursor-account-resources-fixture.js";

// Browser Tabs mint a fresh tab and visit id every run. Ways replay could go
// wrong: 1. a later call's args keep the recorded tab id, so it targets no tab;
// 2. deltas or stream rows keep recorded ids, so stored refs name a dead tab;
// 3. the visit id is left unmapped while the tab id is; 4. a recorded id leaks
// into any row once a live one is known.
const RECORDED_TAB = "tab-690d6de4-b2a8-45b2-9f48-3398b38238e9";
const RECORDED_VISIT = "visit-30ffc404-7254-4910-a964-fd2f32de12c3";
const LIVE_TAB = "tab-11111111-2222-4333-8444-555555555555";
const LIVE_VISIT = "visit-66666666-7777-4888-8999-aaaaaaaaaaaa";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

describe("trace player browser ids", () => {
	it("replays later calls, deltas and stream rows with the tab and visit ids the live callback returned", async () => {
		const storePath = mkdtempSync(join(tmpdir(), "cursor-trace-browser-"));
		roots.push(storePath);
		const credential = cursorCredentialFixture();
		const options: CursorAgentOptions = {
			cwd: "/workspace",
			dirs: [],
			settingSources: [],
			storePath,
			sandboxOptions: { enabled: false },
			autoReview: false,
			tools: [],
			disallowedTools: [],
			customToolNames: [],
			subagentInherit: { reportedWorkspacePath: "/workspace" },
			credentialFingerprint: credential.fingerprint,
		};
		const calls: Array<{ name: string; args: unknown }> = [];
		const tool = (name: string): CursorCustomTool => ({
			description: name,
			inputSchema: {},
			execute: async (args) => {
				calls.push({ name, args });
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({ tabId: LIVE_TAB, visitId: LIVE_VISIT }),
						},
					],
				};
			},
		});
		const names = ["browser_open", "browser_snapshot", "browser_act"];
		const port = createTraceCursorSdkPort(
			resolve("test/fixtures/cursor-sdk-traces/browser-open-act.jsonl"),
		);
		const store = await port.openStore(storePath, "/workspace");
		const agent = await port.createAgent(
			options,
			credential,
			store,
			Object.fromEntries(names.map((name) => [name, tool(name)])),
		);
		const deltas: unknown[] = [];
		const run = await agent.send(
			"open, snapshot, act",
			{ model: { id: "grok-4.7" }, mode: "plan" },
			(delta) => deltas.push(delta),
		);
		const streamed: unknown[] = [];
		for await (const row of run.stream) streamed.push(row);
		await run.wait();

		expect(calls).toEqual([
			{ name: "browser_open", args: { port: 56334 } },
			{ name: "browser_snapshot", args: { tabId: LIVE_TAB } },
			{
				name: "browser_act",
				args: { tabId: LIVE_TAB, action: "click", ref: "e3" },
			},
			{ name: "browser_snapshot", args: { tabId: LIVE_TAB } },
		]);
		const replayed = JSON.stringify([deltas, streamed]);
		expect(replayed).not.toContain(RECORDED_TAB);
		expect(replayed).not.toContain(RECORDED_VISIT);
		expect(replayed).toContain(LIVE_TAB);
		expect(replayed).toContain(LIVE_VISIT);
	});
});
