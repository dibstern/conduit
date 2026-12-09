// Failure modes: section saves erase other owners, failed writes leave partial
// files or temporary files, invalid input is overwritten, concurrent saves lose
// updates, cached reads erase outside edits, deletion differs from omission,
// runtime keys leak to disk, or credentials become readable by other users.
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultDaemonConfig } from "../../../src/lib/daemon/config-persistence.js";
import { DaemonConfigFileLive } from "../../../src/lib/domain/daemon/Layers/daemon-config-file-layer.js";
import {
	ConfigWriteError,
	DaemonConfigFile,
} from "../../../src/lib/domain/daemon/Services/daemon-config-file.js";

describe("DaemonConfigFile", () => {
	let directory: string;
	let path: string;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "daemon-config-file-"));
		path = join(directory, "daemon.json");
	});

	afterEach(() => {
		chmodSync(directory, 0o700);
		rmSync(directory, { recursive: true, force: true });
	});

	it("saving one section keeps the other sections on disk", async () => {
		writeFileSync(
			path,
			JSON.stringify({
				...defaultDaemonConfig(),
				debug: true,
				pinHash: "saved",
			}),
		);
		await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				yield* file.save({ port: 7777 });
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			port: 7777,
			debug: true,
			pinHash: "saved",
		});
	});

	it("a failed write preserves the file and leaves no temporary file", async () => {
		writeFileSync(path, JSON.stringify(defaultDaemonConfig()));
		const before = readFileSync(path);
		chmodSync(directory, 0o500);
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				return yield* Effect.result(file.save({ port: 7777, keepAwake: true }));
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		expect(Result.isFailure(result)).toBe(true);
		if (Result.isFailure(result)) {
			expect(result.failure).toBeInstanceOf(ConfigWriteError);
			expect(result.failure.path).toBe(path);
			expect(result.failure.fields).toEqual(["port", "keepAwake"]);
			expect(result.failure.message).toContain(path);
			expect(result.failure.message).toContain("The save did not complete");
			expect(result.failure.message).toContain(directory);
			expect(result.failure.cause).toBeDefined();
		}
		expect(readFileSync(path)).toEqual(before);
		expect(readdirSync(directory)).toEqual(["daemon.json"]);
	});

	it("a corrupt file makes save fail and stays byte-identical", async () => {
		writeFileSync(path, "{broken json\n");
		const before = readFileSync(path);
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				return yield* Effect.result(file.save({ port: 7777 }));
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		expect(Result.isFailure(result)).toBe(true);
		if (Result.isFailure(result)) {
			expect(result.failure).toBeInstanceOf(ConfigWriteError);
			expect(result.failure).toMatchObject({ path, fields: ["port"] });
		}
		expect(readFileSync(path)).toEqual(before);
		expect(readdirSync(directory)).toEqual(["daemon.json"]);
	});

	it("concurrent saves of different sections both land", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				const first = yield* Effect.forkChild(file.save({ port: 7777 }));
				const second = yield* Effect.forkChild(file.save({ keepAwake: true }));
				yield* Fiber.join(first);
				yield* Fiber.join(second);
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			port: 7777,
			keepAwake: true,
		});
	});

	it("an outside edit between saves survives the next save", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				yield* file.save({ port: 7777 });
				yield* Effect.sync(() => {
					const disk: object = JSON.parse(readFileSync(path, "utf8"));
					writeFileSync(path, JSON.stringify({ ...disk, pinHash: "outside" }));
				});
				yield* file.save({ port: 8888 });
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			port: 8888,
			pinHash: "outside",
		});
	});

	it("undefined removes a key while an absent key is kept", async () => {
		writeFileSync(
			path,
			JSON.stringify({
				...defaultDaemonConfig(),
				keepAwakeCommand: "caffeinate",
				keepAwakeArgs: ["-dims"],
			}),
		);
		await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				yield* file.save({ keepAwakeCommand: undefined });
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		const disk: unknown = JSON.parse(readFileSync(path, "utf8"));
		expect(disk).not.toHaveProperty("keepAwakeCommand");
		expect(disk).toHaveProperty("keepAwakeArgs", ["-dims"]);
	});

	it("unknown section keys never reach disk", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				const section = { port: 7777, runtimeOnly: "secret" };
				yield* file.save(section);
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		const disk: unknown = JSON.parse(readFileSync(path, "utf8"));
		expect(disk).toHaveProperty("port", 7777);
		expect(disk).not.toHaveProperty("runtimeOnly");
	});

	it("writes mode 0600 even when replacing a readable file", async () => {
		writeFileSync(path, JSON.stringify(defaultDaemonConfig()), { mode: 0o644 });
		await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				yield* file.save({ port: 7777 });
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	it("schema-rejected values leave the existing file unchanged", async () => {
		writeFileSync(path, JSON.stringify(defaultDaemonConfig()));
		const before = readFileSync(path);
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const file = yield* DaemonConfigFile;
				return yield* Effect.result(file.save({ autoSettleAfterDays: 0 }));
			}).pipe(Effect.provide(DaemonConfigFileLive(directory))),
		);
		expect(Result.isFailure(result)).toBe(true);
		if (Result.isFailure(result)) {
			expect(result.failure).toBeInstanceOf(ConfigWriteError);
			expect(result.failure).toMatchObject({
				path,
				fields: ["autoSettleAfterDays"],
			});
		}
		expect(readFileSync(path)).toEqual(before);
		expect(readdirSync(directory)).toEqual(["daemon.json"]);
	});
});
