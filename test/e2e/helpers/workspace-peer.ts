// The controller can stage these replay fixtures and observe their effects.
// This interface crosses stdin/stdout only. There is no test endpoint on Serve.
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { DaemonSettings } from "../../../src/lib/domain/daemon/Services/daemon-settings.js";
import { publishAlert } from "../../../src/lib/domain/project-services/Services/alerts.js";
import { fixtureRows } from "../../helpers/codex-app-server.js";
import type { ReplayHarness } from "./e2e-harness.js";
import { openTab, publish } from "./environment-content.js";

function holdLogin(folder: string) {
	// The actual Codex app-server replay is gated before login completion.
	const trace = resolve(
		"test/fixtures/codex-app-server-traces/login-device-code.jsonl",
	);
	const map = join(folder, "trace-map.json");
	const gate = join(folder, "login-gate");
	const done = fixtureRows("login-device-code").find(
		(r) => r.message?.method === "account/login/completed",
	);
	writeFileSync(gate, String(Number(done?.["at"]) - 1));
	writeFileSync(map, JSON.stringify({ "*": { "codex-login": { trace } } }));
	const vars = {
		NODE_ENV: "test",
		CONDUIT_TEST_CODEX_TRACE_MAP: map,
		CONDUIT_CODEX_APP_SERVER_TRACE_GATE: gate,
	};
	const previous = Object.keys(vars).map(
		(key) => [key, process.env[key]] as const,
	);
	Object.assign(process.env, vars);

	return () => {
		writeFileSync(gate, String(Number.MAX_SAFE_INTEGER));
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}
export const toolsEnabled = (h: ReplayHarness) =>
	h.project.daemon.runPromise(
		Effect.gen(function* () {
			return (yield* (yield* DaemonSettings).get).sessionTools === true;
		}),
	);

export type Command =
	| "hold"
	| "release"
	| "open"
	| "clicked"
	| "alert"
	| "restart"
	| "tools"
	| "admitted";
export function admissions(h: ReplayHarness) {
	const db = new DatabaseSync(h.eventsDbPath, { readOnly: true });
	try {
		return Number(
			db
				.prepare("SELECT count(*) AS n FROM events WHERE type='input.admitted'")
				.get()?.["n"],
		);
	} finally {
		db.close();
	}
}
export function workspacePeer(
	b: ReplayHarness,
	sessionId: string,
	folder: string,
	mobile: boolean,
) {
	let tab: Awaited<ReturnType<typeof openTab>> | undefined;
	let release: (() => void) | undefined;
	if (!mobile) {
		publish(b.eventsDbPath, sessionId);
		b.mock.holdRepliesUntilAnswered();
	}
	return async (
		command: Command,
		active?: string,
	): Promise<boolean | number> => {
		switch (command) {
			case "hold":
				release = holdLogin(folder);
				break;
			case "release":
				release?.();
				release = undefined;
				break;
			case "open":
				if (!active) throw new Error("Expected a session for Browser Tabs");
				tab = await openTab(active, b, "blue");
				break;
			case "clicked":
				return (await tab?.target.title()) === "clicked";
			case "alert":
				await b.project.daemon.runPromise(
					publishAlert({
						_tag: "alert",
						sessionId,
						alertId: "return-to-B",
						kind: "done",
					}),
				);
				break;
			case "restart":
				await b.restart();
				break;
			case "tools":
				return toolsEnabled(b);
			case "admitted":
				return admissions(b);
			default:
				throw new Error("Invalid workspace command");
		}
		return true;
	};
}
