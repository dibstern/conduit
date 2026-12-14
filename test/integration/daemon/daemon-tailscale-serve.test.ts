// Failure cases: missing CLI, logged-out backend, disabled certificates, missing
// DNS name, malformed JSON, foreign root handlers, and failed Serve commands.
// Every daemon uses an isolated config directory and a fake Tailscale binary.

import { EventEmitter, once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result as Either } from "effect";
import {
	afterEach,
	assert,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { parseArgs } from "../../../src/bin/cli-utils.js";

import { loadDaemonConfigResult } from "../../../src/lib/daemon/config-persistence.js";
import { sendRpcRequest } from "../../../src/lib/daemon/daemon-rpc-client.js";
import type { DaemonOptions } from "../../../src/lib/daemon/daemon-types.js";
import {
	formatKeepAwakeCommand,
	resolveKeepAwakeCommand,
} from "../../../src/lib/daemon/keep-awake.js";
import {
	type ForegroundDaemonHandle,
	startForegroundDaemon,
} from "../../../src/lib/domain/daemon/Layers/daemon-foreground.js";
import {
	createKeepAwakeProbe,
	isProcessAlive,
} from "../../helpers/keep-awake-probe.js";

const dnsName = "conduit-test.example.ts.net";

const fakeScript = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "argv.jsonl"), JSON.stringify(args) + "\\n");
const read = (name) => fs.readFileSync(path.join(dir, name), "utf8");
if (JSON.stringify(args) === JSON.stringify(["status", "--json"])) {
  process.stdout.write(read("status.json"));
} else if (JSON.stringify(args) === JSON.stringify(["serve", "status", "--json"])) {
  process.stdout.write(read("serve.json"));
} else {
  if (fs.existsSync(path.join(dir, "fail-serve"))) {
    process.stderr.write("permission denied by fake Tailscale");
    process.exit(1);
  }
  const config = JSON.parse(read("serve.json"));
  const dns = JSON.parse(read("status.json")).Self.DNSName.replace(/\\.$/, "");
  const web = config.Web ??= {};
  const https = args.find(arg => arg.startsWith("--https="));
  const port = https?.slice("--https=".length);
  const server = web[dns + ":" + port] ??= { Handlers: {} };
  if (args.length === 5 && args.slice(0, 4).join(" ") === "serve --bg " + https + " --set-path=/") {
    server.Handlers["/"] = { Proxy: args[4] };
  } else if (args.join(" ") === "serve " + https + " --set-path=/ off") {
    delete server.Handlers["/"];
  } else {
    process.stderr.write("unexpected fake Tailscale command: " + JSON.stringify(args));
    process.exit(2);
  }
  fs.writeFileSync(path.join(dir, "serve.json"), JSON.stringify(config));
}
`;

describe("daemon Tailscale Serve", () => {
	let root: string;
	let configDir: string;
	let staticDir: string;
	let binary: string;
	let daemons: ForegroundDaemonHandle[];
	let probe: Awaited<ReturnType<typeof createKeepAwakeProbe>> | undefined;

	const writeJson = (name: string, value: unknown) =>
		writeFileSync(join(root, name), JSON.stringify(value));
	const invocations = (): string[][] => {
		const file = join(root, "argv.jsonl");
		return existsSync(file)
			? readFileSync(file, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
			: [];
	};
	const otherHandlers = (port?: number) => ({
		Web: {
			[`${dnsName}:443`]: {
				Handlers: {
					"/": { Proxy: `http://127.0.0.1:${port ?? 9000}` },
					"/composer-designs": { Proxy: "http://127.0.0.1:9002" },
				},
			},
			[`${dnsName}:8443`]: {
				Handlers: { "/": { Proxy: "http://127.0.0.1:9001" } },
			},
			...(port !== undefined && {
				[`${dnsName}:${port}`]: {
					Handlers: { "/composer-designs": { Proxy: "http://127.0.0.1:9003" } },
				},
			}),
		},
	});
	const start = async (options: DaemonOptions = {}) => {
		const daemon = await startForegroundDaemon({
			configDir,
			staticDir,
			smartDefault: false,
			tlsEnabled: false,
			...options,
		});
		daemons.push(daemon);
		return daemon;
	};
	const expectHttp = async (daemon: ForegroundDaemonHandle) => {
		expect(await daemon.getStatus()).toMatchObject({
			host: "127.0.0.1",
			tlsEnabled: false,
		});
		expect(daemon.onboardingPort).toBeNull();
		const response = await fetch(`http://127.0.0.1:${daemon.port}/health`);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: true,
			tlsEnabled: false,
		});
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "ts-serve-"));
		configDir = join(root, "config");
		staticDir = join(root, "static");
		mkdirSync(staticDir);
		writeFileSync(join(staticDir, "index.html"), "<html>Conduit</html>");
		binary = join(root, "tailscale.cjs");
		writeFileSync(binary, fakeScript, { mode: 0o755 });
		vi.stubEnv("CONDUIT_TAILSCALE_BIN", binary);
		writeJson("status.json", {
			BackendState: "Running",
			Self: { DNSName: `${dnsName}.` },
			CertDomains: [dnsName],
		});
		writeJson("serve.json", otherHandlers());
		daemons = [];
	});

	afterEach(async () => {
		for (const daemon of daemons) await daemon.stop();
		await probe?.close();
		probe = undefined;
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	it("claims only / on the actual bound port and keeps HTTP on loopback", async () => {
		const initial = await start({ port: 0 });
		await initial.stop();
		writeJson("serve.json", otherHandlers(initial.port));
		const daemon = await start({
			tailscaleServe: true,
			tlsEnabled: true,
		});
		await expectHttp(daemon);
		expect(daemon.port).toBeGreaterThan(0);
		await expect(
			fetch(`http://127.0.0.2:${daemon.port}/health`, {
				signal: AbortSignal.timeout(1000),
			}),
		).rejects.toThrow();
		expect(invocations()).toEqual([
			["status", "--json"],
			["serve", "status", "--json"],
			[
				"serve",
				"--bg",
				`--https=${daemon.port}`,
				"--set-path=/",
				`http://127.0.0.1:${daemon.port}`,
			],
		]);
		const url = `https://${dnsName}:${daemon.port}`;
		expect((await daemon.getStatus()).tailscaleServe).toEqual({ url });
		const status = await sendRpcRequest(join(configDir, "relay.sock"), {
			_tag: "GetStatus",
		});
		expect(status.tailscaleServe).toEqual({ url });
		expect(JSON.parse(readFileSync(join(root, "serve.json"), "utf8"))).toEqual({
			Web: {
				...otherHandlers(daemon.port).Web,
				[`${dnsName}:${daemon.port}`]: {
					Handlers: {
						"/composer-designs": { Proxy: "http://127.0.0.1:9003" },
						"/": { Proxy: `http://127.0.0.1:${daemon.port}` },
					},
				},
			},
		});
		expect(existsSync(join(configDir, "certs"))).toBe(false);
	});

	it("persists the mode, leaves the mapping on shutdown, and makes no mutation when / is already ours", async () => {
		const first = await start({ port: 0, tailscaleServe: true });
		await first.stop();
		expect(
			Either.getOrThrowWith(
				loadDaemonConfigResult(configDir),
				(error) => error,
			),
		).toMatchObject({
			tailscaleServe: true,
			tls: false,
			port: first.port,
		});
		const beforeRestart = invocations();
		expect(beforeRestart).toHaveLength(3);
		const restarted = await start({ tlsEnabled: true });
		await expectHttp(restarted);
		expect((await restarted.getStatus()).tailscaleServe).toEqual({
			url: `https://${dnsName}:${restarted.port}`,
		});
		expect(invocations().slice(beforeRestart.length)).toEqual([
			["status", "--json"],
			["serve", "status", "--json"],
		]);
	});

	it("claims / when Serve has no existing Web configuration", async () => {
		writeJson("serve.json", {});
		const daemon = await start({ port: 0, tailscaleServe: true });
		await expectHttp(daemon);
		expect((await daemon.getStatus()).tailscaleServe).toEqual({
			url: `https://${dnsName}:${daemon.port}`,
		});
		expect(invocations().at(-1)).toEqual([
			"serve",
			"--bg",
			`--https=${daemon.port}`,
			"--set-path=/",
			`http://127.0.0.1:${daemon.port}`,
		]);
	});

	it.each([
		{ Proxy: "http://127.0.0.1:9999" },
		{ Path: "/a/foreign/directory" },
	])("preserves a foreign / handler on the bound port (%j) and reports a conflict without stopping HTTP", async (handler) => {
		const initial = await start({ port: 0 });
		await initial.stop();
		const foreign = {
			Web: {
				...otherHandlers().Web,
				[`${dnsName}:${initial.port}`]: { Handlers: { "/": handler } },
			},
		};
		writeJson("serve.json", foreign);
		const daemon = await start({
			tailscaleServe: true,
			tlsEnabled: true,
		});
		await expectHttp(daemon);
		expect((await daemon.getStatus()).tailscaleServe).toEqual({
			error: expect.stringContaining(
				`conflict: '/' on ${dnsName}:${daemon.port}`,
			),
		});
		expect(invocations()).toEqual([
			["status", "--json"],
			["serve", "status", "--json"],
		]);
		expect(JSON.parse(readFileSync(join(root, "serve.json"), "utf8"))).toEqual(
			foreign,
		);
	});

	it.each([
		[
			{
				BackendState: "NeedsLogin",
				Self: { DNSName: `${dnsName}.` },
				CertDomains: [dnsName],
			},
			/running.*sign in/i,
		],
		[
			{
				BackendState: "Running",
				Self: { DNSName: `${dnsName}.` },
				CertDomains: [],
			},
			/certificates.*DNS/i,
		],
		[
			{
				BackendState: "Running",
				Self: { DNSName: "" },
				CertDomains: [dnsName],
			},
			/DNSName.*MagicDNS/i,
		],
	])("reports an unavailable Tailscale prerequisite and keeps serving HTTP (%j)", async (status, error) => {
		writeJson("status.json", status);
		const daemon = await start({
			port: 0,
			tailscaleServe: true,
			tlsEnabled: true,
		});
		await expectHttp(daemon);
		expect((await daemon.getStatus()).tailscaleServe).toEqual({
			error: expect.stringMatching(error),
		});
		expect(invocations()).toEqual([["status", "--json"]]);
	});

	it("reports a missing binary without falling back to the real binary or TLS", async () => {
		vi.stubEnv("CONDUIT_TAILSCALE_BIN", join(root, "missing-tailscale"));
		const daemon = await start({
			port: 0,
			tailscaleServe: true,
			tlsEnabled: true,
		});
		await expectHttp(daemon);
		expect((await daemon.getStatus()).tailscaleServe).toEqual({
			error: expect.stringMatching(/install Tailscale.*CONDUIT_TAILSCALE_BIN/i),
		});
		expect(invocations()).toEqual([]);
	});

	it("reports malformed Serve status without making any mutation", async () => {
		writeFileSync(join(root, "serve.json"), "{bad json");
		const daemon = await start({ port: 0, tailscaleServe: true });
		await expectHttp(daemon);
		expect((await daemon.getStatus()).tailscaleServe).toEqual({
			error: expect.stringMatching(/status.*JSON/i),
		});
		expect(invocations()).toHaveLength(2);
	});

	it("reports a failed Serve command while keeping HTTP available", async () => {
		writeFileSync(join(root, "fail-serve"), "");
		const daemon = await start({ port: 0, tailscaleServe: true });
		await expectHttp(daemon);
		expect((await daemon.getStatus()).tailscaleServe).toEqual({
			error: expect.stringMatching(/permission denied.*restart/i),
		});
		expect(invocations()).toHaveLength(3);
	});

	it("--no-tailscale-serve removes only our / on the bound port and persists the disabled choice", async () => {
		const initial = await start({ port: 0 });
		await initial.stop();
		writeJson("serve.json", otherHandlers(initial.port));
		const first = await start({ tailscaleServe: true });
		await first.stop();
		const beforeDisable = invocations().length;
		const args = parseArgs(["serve", "--no-tailscale-serve", "--no-https"]);
		assert(args.tailscaleServe === false);
		const disabled = await start({ tailscaleServe: args.tailscaleServe });
		await expectHttp(disabled);
		expect((await disabled.getStatus()).tailscaleServe).toBeUndefined();
		expect(invocations().slice(beforeDisable)).toEqual([
			["status", "--json"],
			["serve", "status", "--json"],
			["serve", `--https=${disabled.port}`, "--set-path=/", "off"],
		]);
		expect(JSON.parse(readFileSync(join(root, "serve.json"), "utf8"))).toEqual(
			otherHandlers(disabled.port),
		);
		await disabled.stop();
		expect(
			Either.getOrThrowWith(loadDaemonConfigResult(configDir), (error) => error)
				?.tailscaleServe,
		).toBe(false);
		const beforeOffRestart = invocations().length;
		const restarted = await start();
		expect((await restarted.getStatus()).tailscaleServe).toBeUndefined();
		expect(invocations()).toHaveLength(beforeOffRestart);
	});

	it("disabling preserves a foreign / handler", async () => {
		const first = await start({ port: 0, tailscaleServe: true });
		await first.stop();
		const foreign = {
			Web: {
				...otherHandlers().Web,
				[`${dnsName}:${first.port}`]: {
					Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } },
				},
			},
		};
		writeJson("serve.json", foreign);
		const beforeDisable = invocations().length;
		const disabled = await start({ tailscaleServe: false });
		await expectHttp(disabled);
		expect((await disabled.getStatus()).tailscaleServe).toBeUndefined();
		expect(invocations().slice(beforeDisable)).toEqual([
			["status", "--json"],
			["serve", "status", "--json"],
		]);
		expect(JSON.parse(readFileSync(join(root, "serve.json"), "utf8"))).toEqual(
			foreign,
		);
	});

	it.each([
		"missing binary",
		"failed removal",
	])("keeps an opt-out off and retries owned root cleanup after a %s", async (failure) => {
		const first = await start({ port: 0, tailscaleServe: true });
		await first.stop();
		if (failure === "missing binary") {
			vi.stubEnv("CONDUIT_TAILSCALE_BIN", join(root, "missing-tailscale"));
		} else {
			writeFileSync(join(root, "fail-serve"), "");
		}
		const disabled = await start({ tailscaleServe: false });
		await expectHttp(disabled);
		expect((await disabled.getStatus()).tailscaleServe).toBeUndefined();
		await disabled.stop();
		expect(
			Either.getOrThrowWith(
				loadDaemonConfigResult(configDir),
				(error) => error,
			),
		).toMatchObject({
			tailscaleServe: false,
			tailscaleServeCleanupPending: true,
		});
		vi.stubEnv("CONDUIT_TAILSCALE_BIN", binary);
		rmSync(join(root, "fail-serve"), { force: true });
		const beforeRetry = invocations().length;
		const retried = await start({ tailscaleServe: false });
		await expectHttp(retried);
		expect((await retried.getStatus()).tailscaleServe).toBeUndefined();
		expect(invocations().slice(beforeRetry)).toEqual([
			["status", "--json"],
			["serve", "status", "--json"],
			["serve", `--https=${retried.port}`, "--set-path=/", "off"],
		]);
		expect(JSON.parse(readFileSync(join(root, "serve.json"), "utf8"))).toEqual({
			Web: {
				...otherHandlers().Web,
				[`${dnsName}:${retried.port}`]: { Handlers: {} },
			},
		});
		await retried.stop();
		expect(
			Either.getOrThrowWith(loadDaemonConfigResult(configDir), (error) => error)
				?.tailscaleServeCleanupPending,
		).toBeUndefined();
	});

	it("respects an explicit bind host", async () => {
		const daemon = await start({
			port: 0,
			host: "0.0.0.0",
			tailscaleServe: true,
		});
		expect(await daemon.getStatus()).toMatchObject({
			host: "0.0.0.0",
			tlsEnabled: false,
			tailscaleServe: { url: `https://${dnsName}:${daemon.port}` },
		});
	});

	it("does not invoke Tailscale when the mode was already off", async () => {
		const daemon = await start({ port: 0, tailscaleServe: false });
		await expectHttp(daemon);
		expect((await daemon.getStatus()).tailscaleServe).toBeUndefined();
		expect(invocations()).toEqual([]);
	});

	it("reports Serve applied but not saved once, with memory and disk unchanged", async () => {
		const daemon = await start({ port: 0, tailscaleServe: false });
		const file = join(configDir, "daemon.json");
		const before = readFileSync(file, "utf8");
		chmodSync(configDir, 0o555);
		try {
			const error = await sendRpcRequest(join(configDir, "relay.sock"), {
				_tag: "SetTailscaleServe",
				enabled: true,
			}).catch((error: unknown) => error);
			expect(error).toMatchObject({ message: expect.any(String) });
			if (!(error instanceof Error)) throw new Error("Expected RPC failure");
			const logs: Array<{
				level: number;
				msg: string;
				prepares?: string[];
				fields?: string[];
				path?: string;
				cause?: unknown;
			}> = readFileSync(join(configDir, "daemon.log"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const failures = logs.filter(
				(line) => line.level === 50 && line.msg === error.message,
			);
			expect(failures).toHaveLength(1);
			const failure = failures[0];
			expect(failure).toMatchObject({
				prepares: ["tailscale-serve"],
				fields: ["tailscaleServeEnabled"],
				path: file,
				cause: expect.anything(),
			});
			const detail = error.message
				.split(`${file}: `)[1]
				?.split(". Settings still")[0];
			expect(detail).toMatch(/EACCES/);
			expect(error.message).toBe(
				`Tailscale Serve is now on at https://${dnsName}:${daemon.port} and stays on in Tailscale until conduit turns it off, but conduit couldn't save the change to ${file}: ${detail}. Settings still shows the previous value, and conduit goes back to it when it restarts. Check that ${configDir} is writable and that the file is valid daemon settings, then make the change again.`,
			);
			expect(readFileSync(file, "utf8")).toBe(before);
			expect(
				(
					await sendRpcRequest(join(configDir, "relay.sock"), {
						_tag: "GetStatus",
					})
				).tailscaleServe,
			).toBeUndefined();
			expect(
				JSON.parse(readFileSync(join(root, "serve.json"), "utf8")).Web[
					`${dnsName}:${daemon.port}`
				].Handlers["/"],
			).toEqual({ Proxy: `http://127.0.0.1:${daemon.port}` });
		} finally {
			chmodSync(configDir, 0o755);
		}
	});

	it("keeps absent Tailscale quiet while off, including pending cleanup", async () => {
		vi.stubEnv("CONDUIT_TAILSCALE_BIN", join(root, "missing-tailscale"));
		const daemon = await start({ port: 0, tailscaleServe: false });
		const socket = join(configDir, "relay.sock");
		await sendRpcRequest(socket, { _tag: "SetPageTools", enabled: false });
		const warnings = () =>
			existsSync(join(configDir, "daemon.log"))
				? readFileSync(join(configDir, "daemon.log"), "utf8")
						.split("\n")
						.filter((line) => /tailscale/i.test(line))
				: [];
		expect(warnings()).toEqual([]);
		await daemon.stop();
		const file = join(configDir, "daemon.json");
		writeFileSync(
			file,
			JSON.stringify({
				...JSON.parse(readFileSync(file, "utf8")),
				tailscaleServe: true,
				tailscaleServeCleanupPending: true,
			}),
		);
		const pending = await start({ tailscaleServe: false });
		await sendRpcRequest(socket, { _tag: "SetTailscaleServe", enabled: false });
		expect((await pending.getStatus()).tailscaleServe).toBeUndefined();
		expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
			tailscaleServe: false,
			tailscaleServeCleanupPending: true,
		});
		expect(warnings()).toEqual([]);
	});

	it("rejects a logged-out Serve enable with the reason and fix without changing stored settings", async () => {
		await start({ port: 0, tailscaleServe: false });
		const file = join(configDir, "daemon.json");
		const before = readFileSync(file, "utf8");
		writeJson("status.json", { BackendState: "Stopped" });
		await expect(
			sendRpcRequest(join(configDir, "relay.sock"), {
				_tag: "SetTailscaleServe",
				enabled: true,
			}),
		).rejects.toMatchObject({
			message:
				"Tailscale is not Running (Stopped). Open Tailscale and sign in, or run tailscale up. Tailscale Serve stays off.",
		});
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(
			(
				await sendRpcRequest(join(configDir, "relay.sock"), {
					_tag: "GetStatus",
				})
			).tailscaleServe,
		).toBeUndefined();
		const warnings = readFileSync(join(configDir, "daemon.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter(
				(line) =>
					line.level === 40 && /Tailscale is not Running/.test(line.msg),
			);
		expect(warnings).toHaveLength(1);
	});

	it("a failed RPC save leaves settings, feed, file and keep-awake child unchanged", async () => {
		const marker = join(root, "child-started");
		await start({
			port: 0,
			keepAwake: false,
			keepAwakeCommand: process.execPath,
			keepAwakeArgs: [
				"-e",
				`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started'); setInterval(() => {}, 1000)`,
			],
		});
		const socketPath = join(configDir, "relay.sock");
		const connection = createConnection(socketPath);
		const frames: unknown[] = [];
		const received = new EventEmitter();
		let buffer = "";
		connection.on("data", (chunk) => {
			buffer += chunk.toString();
			for (
				let end = buffer.indexOf("\n");
				end >= 0;
				end = buffer.indexOf("\n")
			) {
				const frame = JSON.parse(buffer.slice(0, end));
				buffer = buffer.slice(end + 1);
				if (frame._tag === "Chunk") {
					frames.push(...frame.values);
					received.emit("frame");
					connection.write(
						`${JSON.stringify({ _tag: "Ack", requestId: "settings" })}\n`,
					);
				}
			}
		});
		const initialFrame = once(received, "frame", {
			signal: AbortSignal.timeout(5_000),
		});
		connection.write(
			`${JSON.stringify({ _tag: "Request", id: "settings", tag: "SubscribeDaemonSettings", payload: {}, headers: [] })}\n`,
		);
		try {
			await initialFrame;
			expect(frames).toHaveLength(1);
			const file = join(configDir, "daemon.json");
			const before = readFileSync(file, "utf8");
			chmodSync(configDir, 0o555);
			try {
				const error = await sendRpcRequest(socketPath, {
					_tag: "SetKeepAwake",
					enabled: true,
				}).catch((error: unknown) => error);
				expect(error).toMatchObject({
					message: expect.stringMatching(
						/^Couldn't save daemon settings to .*EACCES.*The save did not complete and the file was left as it was\. Check that .* is writable and that the file is valid daemon settings\.$/,
					),
				});
				expect(
					(await sendRpcRequest(socketPath, { _tag: "GetStatus" })).keepAwake,
				).toBe(false);
				expect(readFileSync(file, "utf8")).toBe(before);
				expect(existsSync(marker)).toBe(false);
				expect(frames).toHaveLength(1);
			} finally {
				chmodSync(configDir, 0o755);
			}
			// A successful public change is a barrier proving the feed is still live.
			const changedFrame = once(received, "frame", {
				signal: AbortSignal.timeout(5_000),
			});
			await sendRpcRequest(socketPath, {
				_tag: "SetPageTools",
				enabled: false,
			});
			await changedFrame;
			expect(frames).toHaveLength(2);
		} finally {
			connection.destroy();
		}
	});

	it("a rejected command keeps the old keep-awake command and child", async () => {
		probe = await createKeepAwakeProbe();
		await start({
			port: 0,
			keepAwake: true,
			keepAwakeCommand: probe.command,
			keepAwakeArgs: probe.args("old"),
		});
		const { pid } = await probe.nextChild();
		const socket = join(configDir, "relay.sock");
		const beforeStatus = await sendRpcRequest(socket, { _tag: "GetStatus" });
		const file = join(configDir, "daemon.json");
		const before = readFileSync(file, "utf8");
		const command = join(root, "missing-keep-awake");
		const error = await sendRpcRequest(socket, {
			_tag: "SetKeepAwakeCommand",
			command,
			args: [],
		}).catch((error: unknown) => error);
		expect(error).toMatchObject({
			message: expect.stringContaining(
				`Keep-awake command \`${command}\` could not start:`,
			),
		});
		expect(error).toMatchObject({
			message: expect.stringContaining(
				`Keep-awake still uses \`${beforeStatus.keepAwakeCommand}\`. Check that the command is installed and on PATH, or enter a different command.`,
			),
		});
		expect(() => process.kill(pid, 0)).not.toThrow();
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(
			(await sendRpcRequest(socket, { _tag: "GetStatus" })).keepAwakeCommand,
		).toBe(beforeStatus.keepAwakeCommand);
		const logs = readFileSync(join(configDir, "daemon.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(
			logs.filter(
				(line) =>
					line.level === 40 &&
					line.msg === (error instanceof Error ? error.message : ""),
			),
		).toHaveLength(1);
	});

	it("an applied command that cannot be saved leaves Settings showing the previous command", async () => {
		probe = await createKeepAwakeProbe();
		await start({
			port: 0,
			keepAwake: true,
			keepAwakeCommand: probe.command,
			keepAwakeArgs: probe.args("old"),
		});
		const original = await probe.nextChild();
		const socket = join(configDir, "relay.sock");
		const before = await sendRpcRequest(socket, { _tag: "GetStatus" });
		const file = join(configDir, "daemon.json");
		const bytes = readFileSync(file, "utf8");
		chmodSync(configDir, 0o555);
		try {
			await expect(
				sendRpcRequest(socket, {
					_tag: "SetKeepAwakeCommand",
					command: probe.command,
					args: probe.args("new"),
				}),
			).rejects.toMatchObject({
				message: expect.stringMatching(
					/^Keep-awake now runs `.*Settings still shows the previous value, and conduit goes back to it when it restarts\./,
				),
			});
			const child = await probe.nextChild();
			await original.closed;
			expect(isProcessAlive(original.pid)).toBe(false);
			expect(() => process.kill(child.pid, 0)).not.toThrow();
			expect(
				(await sendRpcRequest(socket, { _tag: "GetStatus" })).keepAwakeCommand,
			).toBe(before.keepAwakeCommand);
			expect(readFileSync(file, "utf8")).toBe(bytes);
		} finally {
			chmodSync(configDir, 0o755);
		}
	});

	it("an applied command that cannot be saved over no stored command leaves Settings showing the platform default", async () => {
		// Off at start, so the platform default (caffeinate on macOS) never spawns.
		probe = await createKeepAwakeProbe();
		await start({ port: 0, keepAwake: false });
		const socket = join(configDir, "relay.sock");
		const platformDefault = resolveKeepAwakeCommand();
		const shown =
			platformDefault &&
			formatKeepAwakeCommand([
				platformDefault.command,
				...platformDefault.args,
			]);
		expect(
			(await sendRpcRequest(socket, { _tag: "GetStatus" })).keepAwakeCommand,
		).toBe(shown);
		const file = join(configDir, "daemon.json");
		const bytes = readFileSync(file, "utf8");
		const args = probe.args("applied");
		chmodSync(configDir, 0o555);
		try {
			await expect(
				sendRpcRequest(socket, {
					_tag: "SetKeepAwakeCommand",
					command: probe.command,
					args,
				}),
			).rejects.toMatchObject({
				message: expect.stringMatching(
					/^Keep-awake now runs `.*Settings still shows the previous value, and conduit goes back to it when it restarts\./,
				),
			});
			expect(readFileSync(file, "utf8")).toBe(bytes);
		} finally {
			chmodSync(configDir, 0o755);
		}
		expect(
			(await sendRpcRequest(socket, { _tag: "GetStatus" })).keepAwakeCommand,
		).toBe(shown);
		// The applied command is the one that runs, while Settings shows the stored default.
		await sendRpcRequest(socket, { _tag: "SetKeepAwake", enabled: true });
		const child = await probe.nextChild();
		expect(probe.active()).toEqual([child.pid]);
		expect(
			(await sendRpcRequest(socket, { _tag: "GetStatus" })).keepAwakeCommand,
		).toBe(shown);
	});
});
