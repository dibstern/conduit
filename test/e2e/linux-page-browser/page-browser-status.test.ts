// Why the page browser cannot start, as Daemon Settings show it on Linux.
// run.sh runs this inside a fresh container per scenario, as a regular user;
// skipped anywhere else. An in-process daemon runs one page job on the real
// pinned chrome-headless-shell, and the page tools feed the settings page
// subscribes to must say what to fix. What this must catch:
// - a browser that cannot start leaves the status Ready;
// - the status shows playwright-core's raw error instead of the fix;
// - a missing library is not named, or named with the wrong apt package;
// - blocked user namespaces read as a generic failure;
// - Retry leaves a start failure showing;
// - the control fails, so the sandbox result says nothing about the sandbox.
// Scenarios: install (image build: the real installer fetches the pinned
// browser), sandbox-available (control), missing-library (libnss3.so hidden),
// sandbox-unavailable (seccomp refuses new user namespaces). Each writes the
// statuses it saw to $CONDUIT_LINUX_PAGE_BROWSER_ARTIFACTS/<scenario>.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer, Option, Stream, SubscriptionRef } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import {
	type PageToolsSettings,
	WsRpcGroup,
} from "../../../src/lib/contracts/ws-rpc.js";
import { PageBrowser } from "../../../src/lib/domain/daemon/Services/page-browser.js";
import { CHROME_FOR_TESTING_DOWNLOADS } from "../../../src/lib/page-browser/chrome-for-testing.js";
import { CHROME_HEADLESS_SHELL } from "../../../src/lib/page-browser/chrome-headless-shell-pin.js";
import { createDaemonProject } from "../../helpers/in-process-daemon.js";

type Status = PageToolsSettings["browser"];

const SCENARIO = process.env["CONDUIT_LINUX_PAGE_BROWSER_SCENARIO"];
const CONFIG_DIR = process.env["CONDUIT_LINUX_PAGE_BROWSER_CONFIG_DIR"] ?? "";
const ARTIFACTS = process.env["CONDUIT_LINUX_PAGE_BROWSER_ARTIFACTS"] ?? "";

const MISSING_LIBRARY =
	"Chromium can’t start: libnss3.so is missing. Install it (apt install libnss3), then retry.";
const NO_USER_NAMESPACES =
	"Chromium can’t start: its sandbox needs unprivileged user namespaces, and this machine or container blocks them. Allow them, or run conduit outside a restricted container, then retry.";
const failedWith = (reason: string) => ({
	state: "failed",
	reason,
	failures: 0,
	nextAttemptAt: null,
});

const job = {
	viewport: { width: 480, height: 320 },
	colorScheme: "light" as const,
	document: { body: "<p>sandboxed</p>", headers: {} },
	run: (page: Page, url: string) =>
		Effect.tryPromise(async () => {
			await page.goto(url);
			return page.textContent("p");
		}),
};

describe.skipIf(
	SCENARIO === undefined || CONFIG_DIR === "" || ARTIFACTS === "",
)("page browser on Linux", () => {
	it(String(SCENARIO), async () => {
		// A test daemon fetches the browser only from a mirror; this one is Chrome for Testing.
		process.env["CONDUIT_TEST_PAGE_BROWSER_MIRROR"] = JSON.stringify({
			downloadBase: CHROME_FOR_TESTING_DOWNLOADS,
			pin: CHROME_HEADLESS_SHELL,
		});
		const project = await createDaemonProject("chat-simple", {
			configDir: CONFIG_DIR,
		});
		try {
			const evidence = await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* RpcClient.make(WsRpcGroup);
					const seen: Status[] = [];
					const latest = yield* SubscriptionRef.make<Status | undefined>(
						undefined,
					);
					yield* client.SubscribePageTools({}).pipe(
						Stream.runForEach(({ browser }) =>
							Effect.andThen(
								Effect.sync(() => seen.push(browser)),
								SubscriptionRef.set(latest, browser),
							),
						),
						Effect.forkScoped,
					);
					/** The first status, current one included, that `done` accepts. */
					const until = (done: (status: Status) => boolean) =>
						SubscriptionRef.changes(latest).pipe(
							Stream.filter(
								(status): status is Status =>
									status !== undefined && done(status),
							),
							Stream.runHead,
							Effect.map(Option.getOrThrow),
						);
					const ready = yield* until((status) => status.state === "ready");
					if (SCENARIO === "install") return { ready, seen };

					const outcome = yield* Effect.promise(() =>
						project.run(
							PageBrowser.pipe(
								Effect.flatMap((browser) => browser.run(job)),
								Effect.match({
									onSuccess: ({ value }) => ({ ok: value }),
									onFailure: (error) => ({
										error: error._tag,
										reason: "reason" in error ? error.reason : null,
									}),
								}),
							),
						),
					);
					const evidence = { ready, outcome, seen };
					if (SCENARIO === "sandbox-available") {
						expect(outcome).toEqual({ ok: "sandboxed" });
						expect(seen.map((status) => status.state)).not.toContain("failed");
						return evidence;
					}
					const reason =
						SCENARIO === "missing-library"
							? MISSING_LIBRARY
							: NO_USER_NAMESPACES;
					expect(outcome).toEqual({
						error: "PageBrowserUnavailable",
						reason,
					});
					const failed = yield* until((status) => status.state === "failed");
					expect(failed).toEqual(failedWith(reason));
					yield* client.RetryPageBrowserInstall({});
					const retried = yield* until((status) => status.state !== "failed");
					expect(retried).toEqual(ready);
					return { ...evidence, failed, retried };
				}).pipe(
					Effect.provide(
						RpcClient.layerProtocolSocket().pipe(
							Layer.provide(
								Socket.layerWebSocket(`ws://127.0.0.1:${project.port}/rpc`),
							),
							Layer.provide(Socket.layerWebSocketConstructorGlobal),
							Layer.provide(RpcSerialization.layerJson),
						),
					),
					Effect.scoped,
				),
			);
			mkdirSync(ARTIFACTS, { recursive: true });
			writeFileSync(
				join(ARTIFACTS, `${SCENARIO}.json`),
				`${JSON.stringify({ scenario: SCENARIO, uid: process.getuid?.(), ...evidence }, null, 2)}\n`,
			);
		} finally {
			await project.stop();
		}
	});
});
