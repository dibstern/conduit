import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { loadavg, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect } from "effect";
import { expect, it } from "vitest";
import type { DaemonBudgetMeasurement } from "../helpers/daemon-budget-metrics.js";
import { ProcessHarness } from "../helpers/process-harness.js";

// test/setup.ts moves HOME, which hides the browsers Playwright installed.
process.env["PLAYWRIGHT_BROWSERS_PATH"] ??= join(
	userInfo().homedir,
	process.platform === "darwin" ? "Library/Caches" : ".cache",
	"ms-playwright",
);
const { chromium } = await import("@playwright/test");

// Clock B's median over 5 restarts, in ms, measured on d6980b1b2 (before the
// Keeper) at a 1-minute load average of 215. Other sessions held the load near
// 200, and medians there ranged from 1635 to 5850 ms (1621 when quieter), so the
// gate allows 60% over the baseline. Check d6980b1b2 out to re-measure it quiet.
const BASELINE_MS = 3835;
const RESTARTS = 5;
const PROMPT = "load-stream-clock-restart-budget";
const MILESTONES = [
	"reconnected",
	"sessionList",
	"openSession",
	"streaming",
] as const;
type Milestones = Record<(typeof MILESTONES)[number], number>;

/** Wall-clock times the page saw, recorded from before the app loads. */
interface Timeline {
	drops: number[];
	opens: number[];
	/** [the socket's open time, the first frame its replay was rendered in] */
	sessionList: [number, number][];
	openSession: [number, number][];
	/** [when the fake SDK made the newest visible tick, the frame it was in] */
	ticks: [number, number][];
}

declare global {
	interface Window {
		restartBudget: Timeline;
	}
}

function recordTimeline({
	sessionId,
	prompt,
}: {
	sessionId: string;
	prompt: string;
}): void {
	const timeline: Timeline = {
		drops: [],
		opens: [],
		sessionList: [],
		openSession: [],
		ticks: [],
	};
	window.restartBudget = timeline;
	// A replay that ended on a socket, by the socket's open time, until a frame shows it.
	const replayed = new Map<"sessionList" | "openSession", number>();
	const frames = (data: unknown) =>
		(typeof data === "string"
			? data
			: new TextDecoder().decode(data as ArrayBuffer)
		)
			.split("\n")
			.filter(Boolean)
			.flatMap(
				(line) =>
					[JSON.parse(line)].flat() as {
						_tag: string;
						id?: string | number;
						tag?: string;
						requestId?: string | number;
						values?: { _tag: string }[];
					}[],
			);
	const NativeWebSocket = window.WebSocket;
	window.WebSocket = class extends NativeWebSocket {
		constructor(url: string | URL, protocols?: string | string[]) {
			super(url, protocols);
			if (!String(url).includes("/rpc")) return;
			let openedAt = 0;
			const tags = new Map<string, string>();
			const send = this.send.bind(this);
			this.send = (data) => {
				for (const frame of frames(data))
					if (frame._tag === "Request" && frame.tag)
						tags.set(String(frame.id), frame.tag);
				send(data);
			};
			this.addEventListener("open", () => {
				openedAt = Date.now();
				timeline.opens.push(openedAt);
			});
			this.addEventListener("close", () => timeline.drops.push(Date.now()));
			this.addEventListener("message", ({ data }) => {
				for (const frame of frames(data)) {
					const tag = tags.get(String(frame.requestId));
					const milestone =
						tag === "SubscribeShell"
							? "sessionList"
							: tag === "SubscribeSessionDetail"
								? "openSession"
								: undefined;
					// The DOM survives the drop, so only the replay's end proves it caught up.
					if (
						milestone &&
						frame._tag === "Chunk" &&
						frame.values?.some((value) => value._tag === "synchronized")
					)
						replayed.set(milestone, openedAt);
				}
			});
		}
	};
	let newestTick = 0;
	const frame = () => {
		const now = Date.now();
		const messages = document.getElementById("messages")?.textContent ?? "";
		const shown = {
			sessionList:
				document.querySelector(
					`#session-list [data-session-id="${sessionId}"]`,
				) !== null,
			openSession: messages.includes(prompt),
		};
		for (const [milestone, openedAt] of replayed)
			if (shown[milestone]) {
				timeline[milestone].push([openedAt, now]);
				replayed.delete(milestone);
			}
		const tick = /^tick\(\d+@(\d+)\)/.exec(
			messages.slice(messages.lastIndexOf("tick(")),
		);
		if (tick && Number(tick[1]) !== newestTick) {
			newestTick = Number(tick[1]);
			timeline.ticks.push([newestTick, now]);
		}
		requestAnimationFrame(frame);
	};
	requestAnimationFrame(frame);
}

const median = (values: number[]) =>
	[...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? NaN;

it.skipIf(!["darwin", "linux"].includes(process.platform))(
	"a replace is back within the restart budget",
	async () => {
		const harness = ProcessHarness.create({
			dist: process.env["CONDUIT_TEST_DIST"] ?? "dist",
			logLevel: "warn",
			respawnOnExit: true,
		});
		const metricsDir = join(harness.root, "restart-budget");
		mkdirSync(metricsDir);
		let requestId = 0;
		const requestMetrics = (action: "begin" | "end") => {
			writeFileSync(
				join(metricsDir, "request.tmp"),
				JSON.stringify({ id: ++requestId, action }),
			);
			renameSync(
				join(metricsDir, "request.tmp"),
				join(metricsDir, "request.json"),
			);
			return requestId;
		};
		const restarts: {
			milestonesMs: Milestones;
			totalMs: number;
			diagnostics: {
				daemonSpawnedMs: number;
				daemonReadyMs: number;
				windowMs: number;
				launches: DaemonBudgetMeasurement["launches"];
				cpuMs: DaemonBudgetMeasurement["cpuMs"];
			};
		}[] = [];
		const loadAverage1m = [loadavg()[0]];
		const report: Record<string, unknown> = {
			schemaVersion: 1,
			bead: "conduit-test-sxfe9.1",
			commit: execFileSync("git", ["rev-parse", "HEAD"], {
				encoding: "utf8",
			}).trim(),
			environment: {
				node: process.version,
				platform: process.platform,
				arch: process.arch,
				/** At the start and the end of the run. */
				loadAverage1m,
			},
			baselineMs: BASELINE_MS,
			restarts,
		};
		const browser = await chromium.launch();
		try {
			requestMetrics("begin");
			await harness.restart({
				serviceEnvironment: {
					CONDUIT_SERVICE: "1",
					CONDUIT_TEST_SUBPROCESS_BUDGET: metricsDir,
				},
			});
			const driver = await harness.connect();
			const sessionId = await driver.createSession("Restart budget");
			await Effect.runPromise(
				driver.rpc["input.submit"]({
					sessionId,
					originId: driver.originId,
					inputId: randomUUID(),
					text: PROMPT,
					delivery: "queue",
				}),
			);
			await driver.close();
			const page = await browser.newPage();
			await page.addInitScript(recordTimeline, { sessionId, prompt: PROMPT });
			await page.goto(`${harness.baseUrl}/s/${sessionId}?p=process-test`);
			await page.waitForFunction(() => window.restartBudget.ticks.length > 0);
			for (let restart = 0; restart < RESTARTS; restart++) {
				// test-waits-allow real-wait: restarts are seconds apart, as a developer's are, so one boot's tail stays out of the next clock.
				await sleep(2000);
				const known = new Set(harness.generations.map(({ pid }) => pid));
				requestMetrics("begin");
				const triggeredAt = Date.now();
				await harness.requestRpc({ _tag: "RestartWithConfig" });
				// The respawned daemon is the harness child once a browser reaches it.
				await page.waitForFunction((since) => {
					const { drops, opens } = window.restartBudget;
					const dropped = drops.find((at) => at >= since);
					return dropped !== undefined && opens.some((at) => at >= dropped);
				}, triggeredAt);
				const ready = await harness.waitForMark(
					(mark) =>
						mark.kind === "startup-phase" &&
						mark.phase === "ready-received" &&
						!known.has(mark.pid),
				);
				if (ready.kind !== "startup-phase" || ready.phase !== "ready-received")
					throw new Error("not a ready mark");
				const spawnedAt = ready.at - ready.elapsedMs;
				// A tick made after the old daemon exited reached the page only
				// through the new daemon, so the runner reattached and still streams.
				const reached = await page.waitForFunction(
					({ since, spawnedAt }) => {
						const timeline = window.restartBudget;
						const dropped = timeline.drops.find((at) => at >= since);
						if (dropped === undefined) return false;
						const reconnected = timeline.opens.find((at) => at >= dropped);
						if (reconnected === undefined) return false;
						const rendered = (entries: [number, number][]) =>
							entries.find(([openedAt]) => openedAt >= reconnected)?.[1];
						const milestones = {
							reconnected,
							sessionList: rendered(timeline.sessionList),
							openSession: rendered(timeline.openSession),
							streaming: timeline.ticks.find(
								([madeAt]) => madeAt > spawnedAt,
							)?.[1],
						};
						return Object.values(milestones).every((at) => at !== undefined)
							? milestones
							: false;
					},
					{ since: triggeredAt, spawnedAt },
				);
				const reachedAt = (await reached.jsonValue()) as Milestones;
				const milestonesMs = Object.fromEntries(
					MILESTONES.map((milestone) => [
						milestone,
						reachedAt[milestone] - triggeredAt,
					]),
				) as Milestones;
				const endId = requestMetrics("end");
				const snapshot = await harness.waitForMark(
					(mark) =>
						mark.kind === "budget-snapshot" && mark.measurement.id === endId,
				);
				if (snapshot.kind !== "budget-snapshot")
					throw new Error("not a budget snapshot");
				restarts.push({
					milestonesMs,
					totalMs: Math.max(...Object.values(milestonesMs)),
					diagnostics: {
						daemonSpawnedMs: spawnedAt - triggeredAt,
						daemonReadyMs: ready.at - triggeredAt,
						windowMs: Math.round(snapshot.measurement.durationMs),
						launches: snapshot.measurement.launches,
						cpuMs: snapshot.measurement.cpuMs,
					},
				});
			}
			const medianMs = {
				...Object.fromEntries(
					MILESTONES.map((milestone) => [
						milestone,
						median(restarts.map(({ milestonesMs }) => milestonesMs[milestone])),
					]),
				),
				total: median(restarts.map(({ totalMs }) => totalMs)),
			};
			report["medianMs"] = medianMs;
			expect(medianMs.total, "median restart (clock B)").toBeLessThanOrEqual(
				BASELINE_MS * 1.6,
			);
		} catch (error) {
			report["error"] = error instanceof Error ? error.message : String(error);
			throw error;
		} finally {
			try {
				await browser.close();
				await harness.dispose();
			} finally {
				loadAverage1m.push(loadavg()[0]);
				mkdirSync("test-output", { recursive: true });
				writeFileSync(
					"test-output/restart-budget.json",
					`${JSON.stringify(report, null, 2).replaceAll(harness.root, "<fixture>")}\n`,
				);
			}
		}
	},
);
