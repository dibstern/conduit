// Failure cases: enabling never spawns, command changes leave the old child,
// disabling or daemon shutdown leaks a child, status reports a stale command,
// or persisted keepAwake fails to spawn at boot.
// Run after building: CONDUIT_TEST_DIST=dist pnpm exec vitest run
// --config vitest.integration.config.ts test/integration/daemon/keep-awake.test.ts

import {
	appendFileSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Result as Either } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadDaemonConfigResult } from "../../../src/lib/daemon/config-persistence.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import {
	isProcessAlive as alive,
	createKeepAwakeProbe,
} from "../../helpers/keep-awake-probe.js";
import { ProcessHarness } from "../../helpers/process-harness.js";

const RUN_LOG = "test-results/keep-awake/run.log";

function record(event: string, data: Record<string, unknown> = {}): void {
	appendFileSync(
		RUN_LOG,
		`${JSON.stringify({ time: new Date().toISOString(), event, ...data })}\n`,
	);
}

describe("daemon keep-awake", () => {
	let harness: ProcessHarness | undefined;
	let probe: Awaited<ReturnType<typeof createKeepAwakeProbe>> | undefined;
	const ownedPids = new Set<number>();

	async function nextChild() {
		if (!probe) throw new Error("No keep-awake probe");
		const child = await probe.nextChild();
		ownedPids.add(child.pid);
		return child;
	}

	afterEach(async () => {
		if (!harness) return;
		try {
			await harness.dispose();
		} finally {
			const remaining = [...ownedPids].filter(alive);
			record("cleanup", { remaining, proof: harness.proof() });
			// Only signal children observed under this isolated daemon.
			for (const pid of remaining) process.kill(pid, "SIGKILL");
			harness = undefined;
			await probe?.close();
			probe = undefined;
			ownedPids.clear();
			expect(remaining).toEqual([]);
		}
	});

	it.skipIf(process.platform !== "darwin")(
		"spawns, replaces, stops, and restores the persisted command",
		async () => {
			mkdirSync("test-results/keep-awake", { recursive: true });
			writeFileSync(RUN_LOG, "");
			record("start", {
				platform: process.platform,
				dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			});
			harness = ProcessHarness.create({
				dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
				foregroundCli: true,
			});
			const commandProbe = await createKeepAwakeProbe();
			probe = commandProbe;
			const originalCommand = [
				commandProbe.command,
				...commandProbe.args("original"),
			].join(" ");
			const replacementCommand = [
				commandProbe.command,
				...commandProbe.args("replacement"),
			].join(" ");
			try {
				await harness.restart({ skipBrowserProbe: true });
				const initial = harness.generations.at(-1);
				if (!initial) throw new Error("No daemon generation");
				const socket = join(harness.configDir, "relay.sock");
				const before = await sendRpcRequest(socket, { _tag: "GetStatus" });
				expect(before.keepAwake).toBe(false);
				expect(before.keepAwakeCommand).toBe("caffeinate -di");
				expect(commandProbe.active()).toEqual([]);
				record("disabled-at-boot", { daemonPid: initial.pid, status: before });
				await sendRpcRequest(socket, {
					_tag: "SetKeepAwakeCommand",
					command: commandProbe.command,
					args: commandProbe.args("original"),
				});

				const enabled = await sendRpcRequest(socket, {
					_tag: "SetKeepAwake",
					enabled: true,
				});
				expect(
					Either.getOrThrowWith(
						loadDaemonConfigResult(harness.configDir),
						(error) => error,
					).keepAwake,
				).toBe(true);
				expect(enabled).toEqual({ ok: true, supported: true });
				const original = await nextChild();
				expect(commandProbe.active()).toEqual([original.pid]);
				record("enabled", {
					daemonPid: initial.pid,
					child: original,
					response: enabled,
				});
				const savedBeforeRejection = readFileSync(
					join(harness.configDir, "daemon.json"),
					"utf8",
				);
				const missing = join(harness.configDir, "missing-keep-awake");
				await expect(
					sendRpcRequest(socket, {
						_tag: "SetKeepAwakeCommand",
						command: missing,
						args: [],
					}),
				).rejects.toMatchObject({
					message: expect.stringContaining(
						`Keep-awake still uses \`${originalCommand}\`. Check that the command is installed and on PATH, or enter a different command.`,
					),
				});
				expect(
					readFileSync(join(harness.configDir, "daemon.json"), "utf8"),
				).toBe(savedBeforeRejection);
				expect(alive(original.pid)).toBe(true);
				expect(
					(await sendRpcRequest(socket, { _tag: "GetStatus" }))
						.keepAwakeCommand,
				).toBe(originalCommand);
				record("rejected-command", {
					child: original,
					oldAlive: alive(original.pid),
				});

				await sendRpcRequest(socket, {
					_tag: "SetKeepAwakeCommand",
					command: commandProbe.command,
					args: commandProbe.args("replacement"),
				});
				expect(
					Either.getOrThrowWith(
						loadDaemonConfigResult(harness.configDir),
						(error) => error,
					),
				).toMatchObject({
					keepAwakeCommand: commandProbe.command,
					keepAwakeArgs: commandProbe.args("replacement"),
				});
				const replacement = await nextChild();
				expect(replacement.pid).not.toBe(original.pid);
				await original.closed;
				await vi.waitFor(() => expect(alive(original.pid)).toBe(false), {
					timeout: 5000,
				});
				expect(commandProbe.active()).toEqual([replacement.pid]);
				const changed = await sendRpcRequest(socket, { _tag: "GetStatus" });
				expect(changed.keepAwake).toBe(true);
				expect(changed.keepAwakeCommand).toBe(replacementCommand);
				record("command-replaced", {
					original,
					replacement,
					oldAlive: alive(original.pid),
					status: changed,
				});

				const disabled = await sendRpcRequest(socket, {
					_tag: "SetKeepAwake",
					enabled: false,
				});
				expect(disabled).toEqual({ ok: true, supported: true });
				await vi.waitFor(
					() => {
						expect(alive(replacement.pid)).toBe(false);
						expect(commandProbe.active()).toEqual([]);
					},
					{ timeout: 5000 },
				);
				const off = await sendRpcRequest(socket, { _tag: "GetStatus" });
				expect(off.keepAwake).toBe(false);
				expect(off.keepAwakeCommand).toBe(replacementCommand);
				record("disabled", { childAlive: alive(replacement.pid), status: off });

				await sendRpcRequest(socket, { _tag: "SetKeepAwake", enabled: true });
				const beforeRestart = await nextChild();
				await harness.signal("SIGTERM");
				expect(initial.exitCode).toBe(75);
				expect(initial.signal).toBeNull();
				await vi.waitFor(() => expect(alive(beforeRestart.pid)).toBe(false), {
					timeout: 5000,
				});
				const persisted = Either.getOrThrowWith(
					loadDaemonConfigResult(harness.configDir),
					(error) => error,
				);
				expect(persisted?.keepAwake).toBe(true);
				expect(persisted?.keepAwakeCommand).toBe(commandProbe.command);
				expect(persisted?.keepAwakeArgs).toEqual(
					commandProbe.args("replacement"),
				);
				record("signal-shutdown", {
					daemonPid: initial.pid,
					child: beforeRestart,
					childAlive: alive(beforeRestart.pid),
					persisted,
				});

				await harness.restart({ skipBrowserProbe: true });
				const rebooted = harness.generations.at(-1);
				if (!rebooted) throw new Error("No restarted daemon generation");
				expect(rebooted.pid).not.toBe(initial.pid);
				const bootChild = await nextChild();
				const restored = await sendRpcRequest(socket, { _tag: "GetStatus" });
				expect(restored.keepAwake).toBe(true);
				expect(restored.keepAwakeCommand).toBe(replacementCommand);
				record("restored-at-boot", {
					daemonPid: rebooted.pid,
					child: bootChild,
					status: restored,
				});

				await sendRpcRequest(socket, { _tag: "Shutdown" });
				await harness.waitForExit();
				expect(rebooted.exitCode).toBe(0);
				expect(rebooted.signal).toBeNull();
				await vi.waitFor(() => expect(alive(bootChild.pid)).toBe(false), {
					timeout: 5000,
				});
				record("stopped", {
					daemonPid: rebooted.pid,
					childAlive: alive(bootChild.pid),
					children: commandProbe.active(),
				});
				record("passed");
			} catch (error) {
				record("failed", {
					error: error instanceof Error ? error.stack : String(error),
					daemonLog: harness.logTail,
				});
				throw error;
			}
		},
		60_000,
	);
});
