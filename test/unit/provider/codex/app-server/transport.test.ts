// Failure modes: the wrong binary, arguments, cwd or env reach the child; a
// line split across chunks, a CRLF, a blank or undecodable line, or a final
// line without a newline is mangled, dropped or crashes the stream; a send to
// an exited child hangs; an unencodable message escapes as a defect; close
// leaves the process running, or never escalates past an ignored stdin EOF or
// SIGTERM; exit details lose the code, signal or stderr.
import { chmodSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Deferred, Effect, type Exit, Queue, Stream } from "effect";
import { afterEach, expect, vi } from "vitest";
import {
	AppServerExited,
	type AppServerTransportError,
	type SpawnAppServerOptions,
	spawnAppServerTransport,
} from "../../../../../src/lib/provider/codex/app-server/transport.js";
import { tempDir } from "./trace-files.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

/** A stand-in Codex: greets, then obeys one JSON command per stdin line. */
const FAKE_CODEX = `#!${process.execPath}
const readline = require("node:readline");
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
out({ argv: process.argv.slice(2), cwd: process.cwd(), tag: process.env.FAKE_TAG ?? null, pid: process.pid });
const commands = {
	echo: (params) => out({ echo: params }),
	raw: (params) => process.stdout.write(Buffer.from(params, "base64")),
	split: ([first, second]) => {
		process.stdout.write(Buffer.from(first, "base64"));
		setTimeout(() => process.stdout.write(Buffer.from(second, "base64")), 50);
	},
	stderr: (params) => process.stderr.write(params),
	exit: (code) => process.exit(code),
	partialExit: (text) => process.stdout.write(text, () => process.exit(0)),
	signal: (name) => process.kill(process.pid, name),
	ignoreEnd: () => setInterval(() => {}, 1000),
	ignoreTerm: () => process.on("SIGTERM", () => {}),
	orphan: () => {
		const script = "console.log(JSON.stringify({ orphan: process.pid })); setTimeout(() => {}, 30000)";
		require("node:child_process")
			.spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "inherit", "ignore"] })
			.unref();
		setTimeout(() => process.exit(0), 200);
	},
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const { method, params } = JSON.parse(line);
	commands[method](params);
	if (method === "ignoreEnd" || method === "ignoreTerm") out({ ready: method });
});
`;

/** A Codex that closes its end of stdin, then idles. */
const DEAF_CODEX = `#!/bin/sh
exec 0<&-
echo '{"deaf":true}'
exec sleep 30
`;

const fakeCodex = (script = FAKE_CODEX) => {
	const dir = tempDir();
	const binary = join(dir, "fake-codex");
	writeFileSync(binary, script);
	chmodSync(binary, 0o755);
	return { dir, binary };
};

const b64 = (text: string | Buffer) => Buffer.from(text).toString("base64");

const start = (options: SpawnAppServerOptions) =>
	Effect.gen(function* () {
		const transport = yield* spawnAppServerTransport(options);
		const received = yield* Queue.unbounded<unknown>();
		const ended =
			yield* Deferred.make<Exit.Exit<void, AppServerTransportError>>();
		yield* Stream.runForEach(transport.messages, (message) =>
			Queue.offer(received, message),
		).pipe(
			Effect.exit,
			Effect.flatMap((exit) => Deferred.succeed(ended, exit)),
			Effect.forkScoped,
		);
		const hello = (yield* Queue.take(received)) as {
			argv: string[];
			cwd: string;
			tag: string | null;
			pid: number;
		};
		return { transport, received, ended, hello };
	});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("spawnAppServerTransport launch", () => {
	it.live("runs the binary as an app-server with the given cwd and env", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { dir, binary } = fakeCodex();
				const { hello } = yield* start({
					binary,
					cwd: dir,
					env: { FAKE_TAG: "options" },
				});
				expect(hello).toMatchObject({
					argv: ["app-server", "--listen", "stdio://"],
					cwd: realpathSync(dir),
					tag: "options",
				});
			}),
		),
	);

	it.live("finds the binary in options.env, then process.env", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { binary } = fakeCodex();
				const fromOptions = yield* start({
					env: { CONDUIT_CODEX_BINARY: binary, FAKE_TAG: "env" },
				});
				expect(fromOptions.hello.tag).toBe("env");
				vi.stubEnv("CONDUIT_CODEX_BINARY", binary);
				vi.stubEnv("FAKE_TAG", "process");
				const fromProcess = yield* start({});
				expect(fromProcess.hello.tag).toBe("process");
				expect(fromProcess.hello.cwd).toBe(process.cwd());
			}),
		),
	);

	it.live("fails to spawn a binary path node rejects outright", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				Effect.scoped(spawnAppServerTransport({ binary: "co\0dex", env: {} })),
			);
			expect(error).toMatchObject({
				_tag: "AppServerIoError",
				operation: "spawn",
			});
		}),
	);

	it.live("fails to spawn a missing codex", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				Effect.scoped(spawnAppServerTransport({ env: { PATH: tempDir() } })),
			);
			expect(error).toMatchObject({
				_tag: "AppServerIoError",
				operation: "spawn",
			});
		}),
	);
});

describe("spawnAppServerTransport framing", () => {
	it.live("decodes one JSON message per line, however it is chunked", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
				const { binary } = fakeCodex();
				const { transport, received } = yield* start({ binary, env: {} });
				const accent = Buffer.from('{"word":"café"}\n');
				yield* transport.send({
					method: "raw",
					params: b64('\n  \n{"a":1}\r\nnot json\n{"b":2}\n{"c":'),
				});
				yield* transport.send({
					method: "split",
					params: [b64('3}\n{"d"'), b64(":4}\n")],
				});
				const frames = [];
				for (let i = 0; i < 4; i++) frames.push(yield* Queue.take(received));
				yield* transport.send({
					method: "split",
					params: [
						b64(accent.subarray(0, accent.length - 4)),
						b64(accent.subarray(accent.length - 4)),
					],
				});
				frames.push(yield* Queue.take(received));
				expect(frames).toEqual([
					{ a: 1 },
					{ b: 2 },
					{ c: 3 },
					{ d: 4 },
					{ word: "café" },
				]);
				expect(warn).toHaveBeenCalledWith("codex.decode_failed", {
					method: "unknown",
					bytes: 8,
				});
			}),
		),
	);

	it.live("round-trips a message larger than the pipe buffer", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { binary } = fakeCodex();
				const { transport, received } = yield* start({ binary, env: {} });
				const big = "x".repeat(4 * 1024 * 1024);
				yield* transport.send({ method: "echo", params: big });
				expect(yield* Queue.take(received)).toEqual({ echo: big });
			}),
		),
	);

	it.live("emits a final line that has no newline", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { binary } = fakeCodex();
				const { transport, received } = yield* start({ binary, env: {} });
				yield* transport.send({ method: "partialExit", params: '{"tail":1}' });
				expect(yield* Queue.take(received)).toEqual({ tail: 1 });
			}),
		),
	);

	it.live("fails to encode a message that is not JSON", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { binary } = fakeCodex();
				const { transport } = yield* start({ binary, env: {} });
				for (const message of [undefined, { n: 1n }])
					expect(yield* Effect.flip(transport.send(message))).toMatchObject({
						_tag: "AppServerIoError",
						operation: "encode message",
					});
			}),
		),
	);
});

describe("spawnAppServerTransport exit and close", () => {
	it.live("reports the exit code and stderr, then refuses sends", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { binary } = fakeCodex();
				const { transport, ended } = yield* start({ binary, env: {} });
				yield* transport.send({ method: "stderr", params: "boom" });
				yield* transport.send({ method: "echo", params: 1 });
				yield* transport.send({ method: "exit", params: 3 });
				const details = { code: 3, signal: null, stderrTail: "boom" };
				expect(yield* transport.exit).toEqual(details);
				const exit = yield* Deferred.await(ended);
				expect(exit).toMatchObject({
					_tag: "Failure",
				});
				expect(yield* Effect.flip(transport.send({ method: "echo" }))).toEqual(
					new AppServerExited(details),
				);
			}),
		),
	);

	it.live("names the exit in its message", () =>
		Effect.sync(() => {
			const exit = { code: 1, signal: null, stderrTail: "" };
			expect(new AppServerExited(exit).message).toBe(
				"Codex app-server exited (code 1, signal null)",
			);
			expect(new AppServerExited({ ...exit, stderrTail: "boom" }).message).toBe(
				"Codex app-server exited (code 1, signal null): boom",
			);
		}),
	);

	it.live("fails a send whose pipe the child closed", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { binary } = fakeCodex(DEAF_CODEX);
				const { transport } = yield* start({ binary, env: {} });
				const error = yield* Effect.flip(
					Effect.gen(function* () {
						for (;;) yield* transport.send({ method: "echo", params: 1 });
					}),
				);
				expect(error).toMatchObject({ _tag: "AppServerExited", code: null });
			}),
		),
	);

	it.live(
		"ends the stream when an orphan holds stdout past exit",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { binary } = fakeCodex();
					const { transport, received, ended } = yield* start({
						binary,
						env: {},
					});
					yield* transport.send({ method: "orphan" });
					const { orphan } = (yield* Queue.take(received)) as {
						orphan: number;
					};
					yield* Effect.addFinalizer(() =>
						Effect.sync(() => process.kill(orphan, "SIGKILL")),
					);
					expect(yield* transport.exit).toMatchObject({ code: 0 });
					const exit = yield* Deferred.await(ended);
					expect(exit).toMatchObject({ _tag: "Failure" });
					expect(alive(orphan)).toBe(true);
				}),
			),
		10_000,
	);

	it.live("reports a signal", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const { binary } = fakeCodex();
				const { transport } = yield* start({ binary, env: {} });
				yield* transport.send({ method: "signal", params: "SIGKILL" });
				expect(yield* transport.exit).toMatchObject({
					code: null,
					signal: "SIGKILL",
				});
			}),
		),
	);

	it.live("closes by ending stdin, once", () =>
		Effect.gen(function* () {
			const { binary } = fakeCodex();
			const pid = yield* Effect.scoped(
				Effect.gen(function* () {
					const { transport, hello } = yield* start({ binary, env: {} });
					yield* Effect.all([transport.close, transport.close], {
						concurrency: 2,
					});
					expect(yield* transport.exit).toEqual({
						code: 0,
						signal: null,
						stderrTail: "",
					});
					expect(
						yield* Effect.flip(transport.send({ method: "echo" })),
					).toMatchObject({ _tag: "AppServerExited" });
					return hello.pid;
				}),
			);
			expect(alive(pid)).toBe(false);
		}),
	);

	it.live(
		"escalates to SIGTERM, then SIGKILL, when the child ignores close",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const { binary } = fakeCodex();
					const term = yield* start({ binary, env: {} });
					yield* term.transport.send({ method: "ignoreEnd" });
					yield* Queue.take(term.received);
					yield* term.transport.close;
					expect(yield* term.transport.exit).toMatchObject({
						signal: "SIGTERM",
					});

					const kill = yield* start({ binary, env: {} });
					yield* kill.transport.send({ method: "ignoreEnd" });
					yield* kill.transport.send({ method: "ignoreTerm" });
					yield* Queue.take(kill.received);
					yield* Queue.take(kill.received);
					yield* kill.transport.close;
					expect(yield* kill.transport.exit).toMatchObject({
						signal: "SIGKILL",
					});
				}),
			),
		20_000,
	);
});
