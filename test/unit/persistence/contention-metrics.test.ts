import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance, type RecordableHistogram } from "node:perf_hooks";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	contentionMetrics,
	startContentionMetrics,
} from "../../../src/lib/persistence/contention-metrics.js";

// The event loop monitor samples on a real timer, so tests record its delays.
const eventLoop = vi.hoisted(() => ({
	histogram: undefined as RecordableHistogram | undefined,
}));
vi.mock("node:perf_hooks", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:perf_hooks")>();
	return {
		...actual,
		monitorEventLoopDelay: () => {
			const histogram = actual.createHistogram();
			eventLoop.histogram = histogram;
			return Object.assign(histogram, {
				enable: () => true,
				disable: () => true,
			});
		},
	};
});

function recordEventLoopDelays(...ns: number[]) {
	for (const value of ns) eventLoop.histogram?.record(value);
}

const ENV = "CONDUIT_CONTENTION_METRICS";
let dir: string;
let file: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "contention-metrics-"));
	file = join(dir, "metrics.json");
	process.env[ENV] = file;
});

afterEach(async () => {
	await contentionMetrics?.close();
	delete process.env[ENV];
	await rm(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function start() {
	const metrics = startContentionMetrics();
	if (!metrics) throw new Error("metrics did not start");
	return metrics;
}

const passThrough = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;

async function sqliteBusyAfter(
	outcomes: ReadonlyArray<Effect.Effect<unknown, unknown>>,
) {
	const metrics = start();
	for (const outcome of outcomes)
		await Effect.runPromiseExit(metrics.withCommitPermit(passThrough, outcome));
	await metrics.close();
	return JSON.parse(await readFile(file, "utf8")).sqliteBusy;
}

describe("startContentionMetrics", () => {
	it("stays off without the env var", () => {
		delete process.env[ENV];
		expect(startContentionMetrics()).toBeUndefined();
		expect(contentionMetrics).toBeUndefined();
	});

	it("publishes the running metrics until close", async () => {
		const metrics = start();
		expect(contentionMetrics).toBe(metrics);
		await metrics.close();
		expect(contentionMetrics).toBeUndefined();
	});
});

describe("snapshot", () => {
	it("reports zeros for histograms without samples", async () => {
		const metrics = start();
		await metrics.close();
		const snapshot = JSON.parse(await readFile(file, "utf8"));
		expect(snapshot.commitPermitWaitMs).toEqual({
			count: 0,
			p50: 0,
			p99: 0,
			max: 0,
		});
		expect(snapshot).toStrictEqual({
			eventLoopDelayMs: { min: 0, mean: 0, p50: 0, p99: 0, max: 0 },
			commitPermitWaitMs: { count: 0, p50: 0, p99: 0, max: 0 },
			sqliteBusy: 0,
		});
		expect(Object.keys(snapshot)).toEqual([
			"eventLoopDelayMs",
			"commitPermitWaitMs",
			"sqliteBusy",
		]);
		expect(Object.keys(snapshot.eventLoopDelayMs)).toEqual([
			"min",
			"mean",
			"p50",
			"p99",
			"max",
		]);
	});

	it("records each permit wait and the event loop delay in milliseconds", async () => {
		vi.spyOn(performance, "now")
			.mockReturnValueOnce(1_000)
			.mockReturnValueOnce(1_002.5)
			.mockReturnValueOnce(2_000)
			.mockReturnValueOnce(2_008);
		const metrics = start();
		const result = await Effect.runPromise(
			metrics.withCommitPermit(passThrough, Effect.succeed("ok")),
		);
		await Effect.runPromise(metrics.withCommitPermit(passThrough, Effect.void));
		recordEventLoopDelays(2_000_000, 2_000_000, 2_000_000, 8_000_000);
		await metrics.close();
		const snapshot = JSON.parse(await readFile(file, "utf8"));
		expect(result).toBe("ok");
		expect(snapshot.commitPermitWaitMs).toEqual({
			count: 2,
			p50: 2.5,
			p99: 8,
			max: 8,
		});
		expect(snapshot.eventLoopDelayMs).toEqual({
			min: 2,
			mean: 3.5,
			p50: 2,
			p99: 8,
			max: 8,
		});
	});

	it("logs a failed write instead of throwing", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		process.env[ENV] = join(dir, "missing", "metrics.json");
		await start().close();
		expect(error).toHaveBeenCalledWith(
			"[daemon] Contention metrics write failed:",
			expect.objectContaining({ code: "ENOENT" }),
		);
	});

	it("writes once on repeated close", async () => {
		const metrics = start();
		await metrics.close();
		await rm(file);
		await metrics.close();
		await expect(readFile(file, "utf8")).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
});

describe("sqliteBusy", () => {
	it.each([
		["a SQLITE_BUSY message", "database is SQLITE_BUSY now"],
		["a SQLITE_BUSY_SNAPSHOT message", "SQLITE_BUSY_SNAPSHOT"],
		["code SQLITE_BUSY", { code: "SQLITE_BUSY" }],
		["code SQLITE_BUSY_SNAPSHOT", { code: "SQLITE_BUSY_SNAPSHOT" }],
		["errcode 5", { errcode: 5 }],
		["errcode 517", { errcode: 517 }],
		["a busy cause", new Error("wrapped", { cause: { errcode: 5 } })],
		[
			"a busy cause two levels down",
			{ cause: { cause: "SQLITE_BUSY: database is locked" } },
		],
	])("counts a failure with %s", async (_, error) => {
		expect(await sqliteBusyAfter([Effect.fail(error)])).toBe(1);
	});

	it("counts defects too", async () => {
		expect(await sqliteBusyAfter([Effect.die({ code: "SQLITE_BUSY" })])).toBe(
			1,
		);
	});

	it.each([
		["a message that only contains the code", "NOTSQLITE_BUSYX"],
		["another code", { code: "SQLITE_LOCKED" }],
		["a numeric code", { code: 5 }],
		["a string errcode", { errcode: "SQLITE_BUSY" }],
		["another errcode", { errcode: 6 }],
		["null", null],
		["a number", 5],
		["a cause that is not busy", { cause: new Error("nope") }],
	])("ignores a failure with %s", async (_, error) => {
		expect(await sqliteBusyAfter([Effect.fail(error)])).toBe(0);
	});

	it("stops at a busy code before reading other fields", async () => {
		const error = {
			code: "SQLITE_BUSY",
			get errcode(): never {
				throw new Error("errcode read");
			},
			get cause(): never {
				throw new Error("cause read");
			},
		};
		expect(await sqliteBusyAfter([Effect.fail(error)])).toBe(1);
	});

	it("reads only the fields an error has", async () => {
		const error = new Proxy(
			{},
			{ get: (_, key) => (key === "code" ? "SQLITE_BUSY" : undefined) },
		);
		expect(await sqliteBusyAfter([Effect.fail(error)])).toBe(0);
	});

	it("ignores a cyclic cause chain", async () => {
		const error: { cause?: unknown } = {};
		error.cause = { cause: error };
		expect(await sqliteBusyAfter([Effect.fail(error)])).toBe(0);
	});

	it("counts one per busy failure and none for successes", async () => {
		expect(
			await sqliteBusyAfter([
				Effect.fail({ code: "SQLITE_BUSY" }),
				Effect.succeed(1),
				Effect.fail({ errcode: 517 }),
			]),
		).toBe(2);
	});
});
