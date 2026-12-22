// Startup ordering can lose CLI overrides, fail to save the bound port or TLS
// fallback, reset debug, forget the saved keep-awake command, leave the Page
// Browser off at boot, or restore a previous generation's shuttingDown flag.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Result, Stream } from "effect";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadDaemonConfigResult } from "../../../src/lib/daemon/config-persistence.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import {
	installPageBrowser,
	PAGE_BROWSER_INSTALL_TIMEOUT_MS,
} from "../../helpers/page-browser.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const REPORT = "test-results/daemon-settings-restart/report.json";

const saved = (harness: ProcessHarness) =>
	Result.getOrThrowWith(loadDaemonConfigResult(harness.configDir), (e) => e);

describe("daemon settings across restarts", () => {
	let harness: ProcessHarness | undefined;
	let executable: string;
	// test-waits-allow timeout-override: the first run downloads the shared pinned browser.
	beforeAll(async () => {
		executable = await installPageBrowser();
	}, PAGE_BROWSER_INSTALL_TIMEOUT_MS);
	afterEach(async () => {
		if (!harness) return;
		try {
			await harness.dispose();
		} finally {
			mkdirSync("test-results/daemon-settings-restart", { recursive: true });
			appendFileSync(
				"test-results/daemon-settings-restart/process-proofs.jsonl",
				`${JSON.stringify({ proof: harness.proof(), daemonLog: harness.logTail })}\n`,
			);
			harness = undefined;
		}
	});

	// test-waits-allow timeout-override: three full daemon generations, as in keep-awake.test.ts.
	it("saves internal settings and restores settings followers before use", async () => {
		harness = ProcessHarness.create({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			foregroundCli: true,
		});
		const current = harness;
		// Reuse the pinned browser. SubscribePageTools must report the saved
		// executable at boot without needing a preview job to start its follower.
		writeFileSync(
			join(current.configDir, "daemon.json"),
			JSON.stringify({
				...saved(current),
				port: 1,
				tls: true,
				debug: true,
				pageTools: false,
				pageBrowserPath: executable,
			}),
		);
		const socket = join(current.configDir, "relay.sock");
		const status = () => sendRpcRequest(socket, { _tag: "GetStatus" });
		const start = (cliArgs: string[]) =>
			current.restart({ cliArgs, exactCliArgs: true, skipBrowserProbe: true });
		const boot = async () => {
			const generation = current.generations.at(-1);
			if (!generation) throw new Error("No daemon generation");
			const observed = await status();
			expect(observed.tlsEnabled).toBe(false);
			expect(observed.port).toBeGreaterThan(0);
			expect(saved(current)).toMatchObject({
				port: observed.port,
				tls: false,
				debug: true,
			});
			return { pid: generation.pid, status: observed, saved: saved(current) };
		};
		const childrenOf = (pid: number) =>
			execFileSync("pgrep", ["-P", String(pid)], {
				encoding: "utf8",
				timeout: 2000,
				maxBuffer: 4096,
			})
				.trim()
				.split(/\s+/);
		const keepAwakeChild = async (keeperPid: number) => {
			if (process.platform !== "darwin") return null;
			// test-waits-allow polling: child ownership is observable only through the OS process table.
			return vi
				.waitFor(
					() => {
						// The Keeper's one child is the Daemon Generation, which owns keep-awake.
						const daemon = Number(childrenOf(keeperPid)[0]);
						const rows = execFileSync(
							"ps",
							["-o", "pid=,ppid=,command=", "-p", childrenOf(daemon).join(",")],
							{ encoding: "utf8", timeout: 2000, maxBuffer: 16384 },
						);
						const child = rows.split("\n").find((row) => {
							const match = /^\s*\d+\s+(\d+)\s+(?:\S*\/)?sleep 86400$/.exec(
								row,
							);
							return Number(match?.[1]) === daemon;
						});
						expect(child).toBeDefined();
						return child?.trim();
					},
					{ timeout: 5000 },
				)
				.catch((error: unknown) => ({ error: String(error) }));
		};

		await start(["serve", "--port", "0", "--no-https"]);
		const first = await boot();
		await sendRpcRequest(socket, {
			_tag: "SetKeepAwakeCommand",
			command: "sleep",
			args: ["86400"],
		});
		await sendRpcRequest(socket, { _tag: "SetKeepAwake", enabled: true });
		await sendRpcRequest(socket, { _tag: "SetPageTools", enabled: true });
		const firstChild = await keepAwakeChild(first.pid);
		await current.signal("SIGTERM");

		await start(["serve"]);
		const second = await boot();
		expect(second.pid).not.toBe(first.pid);
		expect(second.status.port).toBe(first.status.port);
		expect(second.status.keepAwake).toBe(true);
		expect(second.saved).toMatchObject({
			keepAwake: true,
			keepAwakeCommand: "sleep",
			keepAwakeArgs: ["86400"],
			pageTools: true,
		});
		const secondChild = await keepAwakeChild(second.pid);
		const browser = await current.connect();
		const pageTools = await Effect.runPromise(
			browser.rpc.SubscribePageTools({}).pipe(
				Stream.filter(
					({ browser }) => browser.state === "custom" && browser.runnable,
				),
				Stream.runHead,
				Effect.timeout("5 seconds"),
			),
		);
		expect(pageTools._tag).toBe("Some");
		if (pageTools._tag === "Some")
			expect(pageTools.value.browser).toEqual({
				state: "custom",
				executable,
				runnable: true,
			});
		await browser.close();
		// RestartWithConfig replaces the Daemon Generation under the same Keeper,
		// which must leave the next generation usable on the same port.
		const replaced = await current.replaceServer();
		const third = await boot();
		expect(third.pid).toBe(second.pid);
		expect(replaced.next).not.toBe(replaced.previous);
		expect(third.status.port).toBe(second.status.port);
		expect(third.status.keepAwake).toBe(true);
		await sendRpcRequest(socket, { _tag: "Shutdown" });
		await current.waitForExit();
		// ADR-0012: SIGTERM keeps children (75); Shutdown exits 0.
		expect(current.generations.map((g) => g.exitCode)).toEqual([75, 0]);
		mkdirSync("test-results/daemon-settings-restart", { recursive: true });
		writeFileSync(
			REPORT,
			JSON.stringify(
				{
					first,
					second,
					replaced,
					third,
					firstChild,
					secondChild,
					pageTools,
					proof: current.proof(),
				},
				null,
				2,
			),
		);
		// Keep all restart evidence even when the OS refuses process inspection.
		if (process.platform === "darwin") {
			expect(firstChild).toEqual(expect.any(String));
			expect(secondChild).toEqual(expect.any(String));
		}
	}, 60_000);

	it("persists a CLI PIN before the command returns and refuses offline writes", async () => {
		harness = ProcessHarness.create({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			foregroundCli: true,
		});
		await harness.restart({ skipBrowserProbe: true });
		const result = await harness.runCli(["--pin", "123456"]);
		expect(result.code, result.output).toBe(0);
		expect(saved(harness).pinHash).toBeTruthy();
		expect(
			await sendRpcRequest(join(harness.configDir, "relay.sock"), {
				_tag: "GetStatus",
			}),
		).toMatchObject({ pinEnabled: true });
		await harness.signal("SIGTERM");
		const pinHash = saved(harness).pinHash;
		const offline = await harness.runCli(["--pin", "654321"]);
		expect(offline.code).toBe(1);
		expect(saved(harness).pinHash).toBe(pinHash);
	});
});
