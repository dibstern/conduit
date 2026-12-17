import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccountIdSchema } from "../../../src/lib/contracts/account.js";
import type { DaemonConfig } from "../../../src/lib/daemon/config-persistence.js";
import { loadOpenCodeRecording } from "../../e2e/helpers/recorded-loader.js";
import {
	createDaemonProject,
	type DaemonProject,
} from "../../helpers/in-process-daemon.js";
import { MockOpenCodeServer } from "../../helpers/mock-opencode-server.js";

const NAMED_INSTANCE_ID = "work-oc";

function requestCount(
	mock: MockOpenCodeServer,
	matches: (detail: string) => boolean,
): number {
	return mock.diagnostics.filter(
		(entry) =>
			entry.event === "request" &&
			entry.detail !== undefined &&
			matches(entry.detail),
	).length;
}

// A launched session's first turn creates its native session on v2's /api/session.
const sessionCreateCount = (mock: MockOpenCodeServer): number =>
	requestCount(mock, (detail) =>
		/^POST \/(?:api\/)?session(?:\?|$)/.test(detail),
	);

/** Prompts to `sessionId`, or to any session when it is omitted. */
const promptCount = (mock: MockOpenCodeServer, sessionId?: string): number =>
	requestCount(mock, (detail) => {
		const prompted = /^POST \/session\/([^/?]+)\/prompt_async(?:\?|$)/.exec(
			detail,
		)?.[1];
		return (
			prompted !== undefined &&
			(sessionId === undefined || prompted === sessionId)
		);
	});

describe("Integration: named OpenCode instance routing", () => {
	let harness: DaemonProject;
	let namedMock: MockOpenCodeServer;
	let defaultMock: MockOpenCodeServer;
	let tempDir: string;

	beforeAll(async () => {
		tempDir = mkdtempSync(join(tmpdir(), "conduit-named-instance-"));
		// The mock rewrites the recording's session id to the one each prompt names.
		namedMock = new MockOpenCodeServer(loadOpenCodeRecording("chat-simple"));
		await namedMock.start();
		defaultMock = new MockOpenCodeServer(loadOpenCodeRecording("chat-simple"));
		await defaultMock.start();

		const daemonConfig: DaemonConfig = {
			pid: 1234,
			port: 2633,
			pinHash: null,
			tls: false,
			debug: false,
			keepAwake: false,
			projects: [],
			// Server A stays the default; the daemon would otherwise pick the
			// first named server once it is healthy.
			accountDefaults: { opencode: AccountIdSchema.make("opencode") },
			instances: [
				{
					id: "opencode",
					name: "Default",
					port: 0,
					managed: false,
					driver: "opencode",
					url: defaultMock.url,
				},
				{
					id: NAMED_INSTANCE_ID,
					name: "Work OpenCode",
					port: 0,
					managed: false,
					driver: "opencode",
					url: namedMock.url,
				},
			],
		};
		writeFileSync(join(tempDir, "daemon.json"), JSON.stringify(daemonConfig));
		harness = await createDaemonProject("chat-simple", {
			configDir: tempDir,
			opencodeUrl: defaultMock.url,
		});
	}, 30_000);

	afterAll(async () => {
		if (harness) await harness.stop();
		if (namedMock) await namedMock.stop();
		if (defaultMock) await defaultMock.stop();
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	});

	it("creates, prompts, and streams on the bound server at the first turn without changing default routing", async () => {
		const client = await harness.connectWsClient();
		await client.waitForInitialState();

		const defaultCreatesBefore = sessionCreateCount(defaultMock);
		const namedCreatesBefore = sessionCreateCount(namedMock);
		const created = await client.createSession("Named instance", {
			instanceId: NAMED_INSTANCE_ID,
		});
		const sessionId = created["id"] as string;
		// Session Launch picks the id; no server hears of the session before its first turn.
		expect(sessionCreateCount(namedMock)).toBe(namedCreatesBefore);
		expect(sessionCreateCount(defaultMock)).toBe(defaultCreatesBefore);

		client.clearReceived();
		const defaultPromptsBeforeNamedTurn = promptCount(defaultMock);
		const namedDelta = client.waitForAssistantText(sessionId, 15_000);
		const namedDone = client.waitForTurnEnd(sessionId, 15_000);
		await client.sendMessage("Reply with just the word 'pong'.", {
			sessionId,
			originId: client.getClientId(),
		});
		const [delta, done] = await Promise.all([namedDelta, namedDone]);
		expect(
			delta.parts?.find((part) => part.type === "text")?.text,
		).toBeTruthy();
		expect(done.status).toBe("idle");
		expect(done.attention).not.toBe("error");
		// The first turn creates the native session on the bound server and prompts it there.
		expect(sessionCreateCount(namedMock)).toBe(namedCreatesBefore + 1);
		expect(promptCount(namedMock, sessionId)).toBe(1);
		// Isolation: the named turn never touched the project-default server A.
		// (Positive default-instance -> A routing is unchanged by 4.4 — the
		// clientFor-returns-undefined default path — and is covered by the wider
		// OpenCode integration suite; the harness default session is
		// Claude-backed, so it must not be used to assert OpenCode routing here.)
		expect(sessionCreateCount(defaultMock)).toBe(defaultCreatesBefore);
		expect(promptCount(defaultMock)).toBe(defaultPromptsBeforeNamedTurn);

		await client.viewSession(sessionId);
		await namedMock.stop();
		client.clearReceived();
		const defaultPromptsBeforeFailure = promptCount(defaultMock);
		const failure = client.waitForTranscriptMessage(
			(message) =>
				message.parts?.some(
					(part) => part.type === "error" && part["code"] === "SEND_FAILED",
				) === true,
			sessionId,
			8_000,
		);
		const failedDone = client.waitForTurnEnd(sessionId, 8_000);
		await client.sendMessage("This must not fall back to server A.", {
			sessionId,
			originId: client.getClientId(),
		});
		const [failureMessage, failedRow] = await Promise.all([
			failure,
			failedDone,
		]);
		expect(failedRow.attention).toBe("error");
		// conduit classifies a dead named server as an OpenCodeConnectionError
		// ("OpenCode unreachable during <label>") regardless of the volatile raw
		// cause (ECONNREFUSED / fetch failed / undici Request-reuse). Assert that
		// stable connection-failure classification, not the platform-specific cause.
		expect(
			failureMessage.parts?.find((part) => part.type === "error")?.text,
		).toMatch(/unreachable|ECONNREFUSED|fetch failed|timed out/i);
		expect(sessionCreateCount(defaultMock)).toBe(defaultCreatesBefore);
		expect(promptCount(defaultMock)).toBe(defaultPromptsBeforeFailure);
	}, 45_000);
});
