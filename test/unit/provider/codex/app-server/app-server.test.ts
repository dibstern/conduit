// Failure modes: a test run replays the wrong trace (wrong home, scenario, or
// fallback), a non-test run reads the test map, the transport report or replay
// report goes missing, capture wraps the wrong transport, or a bad map or
// missing binary escapes as a defect instead of an AppServerIoError.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Option, Stream } from "effect";
import { afterEach, expect, vi } from "vitest";
import {
	type OpenAppServerOptions,
	openAppServerTransport,
} from "../../../../../src/lib/provider/codex/app-server/app-server.js";
import { readJsonLines, tempDir, writeTrace } from "./trace-files.js";

afterEach(() => {
	vi.unstubAllEnvs();
});

const traceSaying = (dir: string, method: string) =>
	writeTrace(dir, [{ dir: "in", at: 0, message: { method } }]);

/** The first frame the opened transport delivers. */
const firstFrame = (options: OpenAppServerOptions) =>
	Effect.scoped(
		Effect.gen(function* () {
			const transport = yield* openAppServerTransport(options);
			return Option.getOrUndefined(yield* Stream.runHead(transport.messages));
		}),
	);

describe("openAppServerTransport test trace map", () => {
	it.effect("replays the trace mapped to CODEX_HOME and the scenario", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const map = join(dir, "map.json");
			const transports = join(dir, "transports.jsonl");
			writeFileSync(
				map,
				JSON.stringify({
					"/codex": {
						turn: { trace: traceSaying(dir, "mapped") },
						other: { trace: traceSaying(dir, "other") },
					},
					"*": { turn: { trace: traceSaying(dir, "wildcard") } },
				}),
			);
			const env = {
				NODE_ENV: "test",
				CODEX_HOME: "/codex",
				CONDUIT_TEST_CODEX_TRACE_MAP: map,
				CONDUIT_TEST_CODEX_TRANSPORTS: transports,
				UNSET: undefined,
			};
			expect(yield* firstFrame({ env, scenario: "turn" })).toEqual({
				method: "mapped",
			});
			expect(readJsonLines(transports)).toEqual([
				{
					home: "/codex",
					scenario: "turn",
					environmentKeys: [
						"NODE_ENV",
						"CODEX_HOME",
						"CONDUIT_TEST_CODEX_TRACE_MAP",
						"CONDUIT_TEST_CODEX_TRANSPORTS",
					],
				},
			]);
		}),
	);

	it.effect("falls back to the wildcard home under $HOME/.codex", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const transports = join(dir, "transports.jsonl");
			const map = join(dir, "map.json");
			writeFileSync(
				map,
				JSON.stringify({
					"*": { "codex-app-server": { trace: traceSaying(dir, "wildcard") } },
				}),
			);
			const env = {
				NODE_ENV: "test",
				HOME: "/home/me",
				CONDUIT_TEST_CODEX_TRACE_MAP: map,
				CONDUIT_TEST_CODEX_TRANSPORTS: transports,
			};
			expect(yield* firstFrame({ env })).toEqual({ method: "wildcard" });
			yield* firstFrame({
				env: {
					NODE_ENV: "test",
					CONDUIT_TEST_CODEX_TRACE_MAP: map,
					CONDUIT_TEST_CODEX_TRANSPORTS: transports,
				},
			});
			expect(
				readJsonLines(transports).map(
					(line) => (line as { home: string }).home,
				),
			).toEqual(["/home/me/.codex", ".codex"]);
		}),
	);

	it.effect("uses the env trace when the map has no entry", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const map = join(dir, "map.json");
			writeFileSync(map, JSON.stringify({ "/other": {} }));
			const trace = traceSaying(dir, "from-env");
			expect(
				yield* firstFrame({
					env: {
						NODE_ENV: "test",
						CODEX_HOME: "/codex",
						CONDUIT_TEST_CODEX_TRACE_MAP: map,
						CONDUIT_CODEX_APP_SERVER_TRACE: trace,
					},
				}),
			).toEqual({ method: "from-env" });
		}),
	);

	it.effect("ignores the map outside tests and without a map path", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const transports = join(dir, "transports.jsonl");
			const trace = traceSaying(dir, "from-env");
			expect(
				yield* firstFrame({
					env: {
						NODE_ENV: "production",
						CONDUIT_TEST_CODEX_TRACE_MAP: join(dir, "missing.json"),
						CONDUIT_TEST_CODEX_TRANSPORTS: transports,
						CONDUIT_CODEX_APP_SERVER_TRACE: trace,
					},
				}),
			).toEqual({ method: "from-env" });
			expect(
				yield* firstFrame({
					env: { NODE_ENV: "test", CONDUIT_CODEX_APP_SERVER_TRACE: trace },
				}),
			).toEqual({ method: "from-env" });
			expect(existsSync(transports)).toBe(false);
		}),
	);

	it.effect("fails with an IO error when the map is unreadable", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const error = yield* Effect.flip(
				Effect.scoped(
					openAppServerTransport({
						env: {
							NODE_ENV: "test",
							CONDUIT_TEST_CODEX_TRACE_MAP: join(dir, "missing.json"),
						},
					}),
				),
			);
			expect(error).toMatchObject({
				_tag: "AppServerIoError",
				operation: "test trace selection",
			});
		}),
	);
});

describe("openAppServerTransport trace, report and capture", () => {
	it.effect("reads the trace and report paths from process.env", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const report = join(dir, "report.jsonl");
			vi.stubEnv("CONDUIT_TEST_CODEX_TRACE_MAP", "");
			vi.stubEnv("CONDUIT_TEST_CODEX_TRANSPORTS", "");
			vi.stubEnv("CONDUIT_CODEX_APP_SERVER_TRACE", traceSaying(dir, "proc"));
			vi.stubEnv("CONDUIT_CODEX_APP_SERVER_TRACE_REPORT", report);
			expect(yield* firstFrame({})).toEqual({ method: "proc" });
			expect(readJsonLines(report)).toMatchObject([
				{ scenario: "unit", consumed: 1, total: 1 },
			]);
		}),
	);

	it.effect("writes the replay report named in options.env", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const report = join(dir, "report.jsonl");
			yield* firstFrame({
				env: {
					CONDUIT_CODEX_APP_SERVER_TRACE: traceSaying(dir, "x"),
					CONDUIT_CODEX_APP_SERVER_TRACE_REPORT: report,
				},
			});
			expect(readJsonLines(report)).toHaveLength(1);
		}),
	);

	it.effect("captures through the fixture's capture path", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const map = join(dir, "map.json");
			const capture = join(dir, "capture.jsonl");
			writeFileSync(
				map,
				JSON.stringify({
					"/codex": { s: { trace: traceSaying(dir, "cap"), capture } },
				}),
			);
			expect(
				yield* firstFrame({
					env: {
						NODE_ENV: "test",
						CODEX_HOME: "/codex",
						CONDUIT_TEST_CODEX_TRACE_MAP: map,
					},
					scenario: "s",
					codexVersion: "0.170.0",
				}),
			).toEqual({ method: "cap" });
			expect(readJsonLines(capture)[0]).toMatchObject({
				scenario: "s",
				codexVersion: "0.170.0",
			});
		}),
	);

	it.effect("captures through the env capture path", () =>
		Effect.gen(function* () {
			const dir = tempDir();
			const capture = join(dir, "capture.jsonl");
			yield* firstFrame({
				env: {
					CONDUIT_CODEX_APP_SERVER_TRACE: traceSaying(dir, "cap"),
					CONDUIT_CODEX_APP_SERVER_CAPTURE: capture,
				},
			});
			expect(readJsonLines(capture)[0]).toMatchObject({
				scenario: "codex-app-server",
				codexVersion: "unknown",
			});
		}),
	);

	it.effect("spawns the binary when no trace is configured", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				Effect.scoped(
					openAppServerTransport({
						binary: join(tempDir(), "missing-codex"),
						env: {},
					}),
				),
			);
			expect(error).toMatchObject({
				_tag: "AppServerIoError",
				operation: "spawn",
			});
		}),
	);
});
