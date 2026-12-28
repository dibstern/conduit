// The real Keeper, run in this process, over a scripted fake daemon
// (test/helpers/fake-daemon-process.mjs) in a real child. Each test waits on the
// marks the daemon sends through the Keeper's relay, reads the daemon's
// timeline and polls the main port: no two generations ever hold the store, and
// no connection is ever refused.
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
import { createServer, get } from "node:http";
import { createConnection, Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runKeeper } from "../../../src/lib/keeper/keeper.js";
import type { PortBinding } from "../../../src/lib/keeper/protocol.js";

interface TimelineEvent {
	readonly at: number;
	readonly pid: number;
	/** Its place in spawn order, from 1. */
	readonly generation: number;
	readonly event: string;
	readonly code?: number;
	readonly keepChildren?: boolean;
	readonly endpoints?: Record<string, PortBinding>;
}

const fakeDaemon = fileURLToPath(
	new URL("../../helpers/fake-daemon-process.mjs", import.meta.url),
);
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const configDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "keeper-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const startKeeper = (
	dir: string,
	env: Record<string, string> = {},
	ownFiles?: readonly string[],
) => {
	const marks: TimelineEvent[] = [];
	const waiting: Array<() => void> = [];
	const wake = () => {
		for (const resolve of waiting.splice(0)) resolve();
	};
	/** Resolves once `find` finds something, checked after each mark or stderr write. */
	const until = async <T>(find: () => T | undefined): Promise<T> => {
		for (;;) {
			const found = find();
			if (found !== undefined) return found;
			await new Promise<void>((resolve) => waiting.push(resolve));
		}
	};
	const signals = new EventEmitter();
	let stderr = "";
	const exited = runKeeper({
		socketPath: join(dir, "relay.sock"),
		buildId: "keeper-build",
		daemon: {
			modulePath: fakeDaemon,
			args: [],
			env: { ...process.env, CONDUIT_CONFIG_DIR: dir, ...env },
		},
		stderr: {
			write: (text) => {
				stderr += text;
				wake();
			},
		},
		relay: (message) => {
			marks.push((message as { mark: TimelineEvent }).mark);
			wake();
		},
		signals,
		...(ownFiles && { ownFiles }),
	});
	/** A generation's mark of this event, relayed by the Keeper. */
	const mark = (event: string, generation = 1): Promise<TimelineEvent> =>
		until(() =>
			marks.find((m) => m.event === event && m.generation === generation),
		);
	/** Resolves once the Keeper has written `text` to its stderr. */
	const logged = (text: string) =>
		until(() => stderr.includes(text) || undefined);
	// A failed test still stops its daemon before the directory goes.
	cleanups.push(() => {
		signals.emit("SIGTERM");
		return exited;
	});
	return { exited, mark, logged, signals, stderr: () => stderr };
};

const timeline = (dir: string): TimelineEvent[] => {
	const path = join(dir, "keeper-timeline.jsonl");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as TimelineEvent);
};

const portOf = (binding: PortBinding | undefined) => {
	if (!binding || !("port" in binding)) throw new Error("endpoint not bound");
	return binding.port;
};

/** Each event with its generation, in timeline order. */
const steps = (events: readonly TimelineEvent[]) =>
	events.map(({ event, generation }) => `${event}:${generation}`);

/**
 * The fake takes the real server lease at takeover and records leaseBusy if
 * another generation still holds it: a SIGKILLed one too, which records no exit.
 */
const expectOneStoreHolder = (events: readonly TimelineEvent[]) => {
	expect(events.filter((e) => e.event === "leaseBusy")).toEqual([]);
	expect(events.some((e) => e.event === "holds")).toBe(true);
};

/** Requests the port every 10ms until stopped, counting refused connections. */
const pollPort = (port: number) => {
	let answered = 0;
	let refused = 0;
	const timer = setInterval(() => {
		get({ host: "127.0.0.1", port, path: "/", agent: false }, (response) => {
			response.resume();
			answered += 1;
		}).on("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ECONNREFUSED") refused += 1;
		});
	}, 10);
	return {
		stop: () => {
			clearInterval(timer);
			return { answered, refused };
		},
	};
};

const expectNoRefusal = (polled: { answered: number; refused: number }) => {
	expect(polled.refused).toBe(0);
	expect(polled.answered).toBeGreaterThan(0);
};

const keptChildren = (dir: string) =>
	timeline(dir)
		.filter((e) => e.event === "stepDown")
		.every((e) => e.keepChildren);

/** The answer to a GET; /replace and /stop also ask the Keeper for it, and /crash goes unanswered. */
const httpBody = (port: number, path = "/") =>
	new Promise<string>((resolve, reject) => {
		get({ host: "127.0.0.1", port, path, agent: false }, (response) => {
			let body = "";
			response.on("data", (chunk: Buffer) => {
				body += chunk.toString();
			});
			response.on("end", () => resolve(body));
		}).on("error", reject);
	});

const cliAnswer = (socketPath: string) =>
	new Promise<{ text: string; at: number }>((resolve, reject) => {
		let text = "";
		createConnection(socketPath)
			.on("data", (chunk) => {
				text += chunk.toString();
			})
			.on("end", () => resolve({ text, at: Date.now() }))
			.on("error", reject);
	});

describe("Keeper", () => {
	it("passes main, onboarding and CLI connections unread to its one generation", async () => {
		const dir = configDir();
		const socketPath = join(dir, "relay.sock");
		// A crash leaves the socket file behind; nothing answers on it.
		writeFileSync(socketPath, "");
		const keeper = startKeeper(dir, {
			CONDUIT_FAKE_DAEMON_PORT: "0",
			CONDUIT_FAKE_DAEMON_ONBOARDING_PORT: "0",
			CONDUIT_FAKE_DAEMON_WARM_MS: "100",
		});
		// Bound before the daemon starts and held through warm-up, even on first boot.
		await keeper.mark("warming");
		// A CLI of another build is refused from the start, not routed to this one.
		expect(JSON.parse(readFileSync(`${socketPath}.build`, "utf8"))).toEqual({
			buildId: "keeper-build",
			pid: process.pid,
		});
		const early = cliAnswer(socketPath);
		const { at, pid, endpoints } = await keeper.mark("listening");
		const main = portOf(endpoints?.["main"]);
		const onboarding = portOf(endpoints?.["onboarding"]);
		// Setup URLs look for onboarding on the port after main's.
		expect(onboarding).toBe(main + 1);
		const poller = pollPort(main);

		const held = await early;
		expect(held.text).toBe(`${pid}\n`);
		// The build record names the generation's build and the Keeper, not the daemon.
		expect(JSON.parse(readFileSync(`${socketPath}.build`, "utf8"))).toEqual({
			buildId: "fake-1",
			pid: process.pid,
		});
		expect(held.at).toBeGreaterThanOrEqual(at);
		expect(await httpBody(main)).toBe(`${pid} ${main}`);
		expect(await httpBody(onboarding)).toBe(`${pid} ${onboarding}`);

		expect(poller.stop()).toMatchObject({ refused: 0 });
		keeper.signals.emit("SIGTERM");
		expect(await keeper.exited).toBe(75);
		const events = timeline(dir);
		expect(events.map((e) => e.event)).toEqual([
			"warming",
			"holds",
			"listening",
			"stepDown",
			"exit",
		]);
		expect(events[3]).toMatchObject({ keepChildren: true });
		expectOneStoreHolder(events);
		expect(existsSync(socketPath)).toBe(false);
		expect(existsSync(`${socketPath}.build`)).toBe(false);
		expect(keeper.signals.listenerCount("SIGTERM")).toBe(0);
	});

	it("steps the daemon down once on Ctrl-C, keeping its children, and exits 75", async () => {
		const dir = configDir();
		const keeper = startKeeper(dir, { CONDUIT_FAKE_DAEMON_PORT: "0" });
		const { pid } = await keeper.mark("listening");
		// The terminal sends SIGINT to the whole group; the daemon ignores its copy.
		process.kill(pid, "SIGINT");
		await keeper.mark("sigint");
		keeper.signals.emit("SIGINT");

		expect(await keeper.exited).toBe(75);
		const events = timeline(dir);
		expect(events.filter((e) => e.event === "stepDown")).toEqual([
			expect.objectContaining({ keepChildren: true }),
		]);
		expect(events.at(-1)).toMatchObject({ event: "exit", code: 0 });
		expect(keeper.signals.listenerCount("SIGINT")).toBe(0);
	});

	it("steps the daemon down for good on its ask for a Shutdown, and exits 0", async () => {
		const dir = configDir();
		const keeper = startKeeper(dir, {
			CONDUIT_FAKE_DAEMON_PORT: "0",
			CONDUIT_FAKE_DAEMON_ASK: "stop",
		});

		expect(await keeper.exited).toBe(0);
		expect(timeline(dir).filter((e) => e.event === "stepDown")).toEqual([
			expect.objectContaining({ keepChildren: false }),
		]);
	});

	it.each([
		["Ctrl-C", {}, 75],
		["Shutdown", { CONDUIT_FAKE_DAEMON_ASK: "stop" }, 0],
	] as const)("kills a daemon stepping down for a %s on the next Ctrl-C and exits at once", async (_, env, code) => {
		const dir = configDir();
		const lifelinePath = join(dir, "lifeline.sock");
		const lifeline = new Server();
		await once(lifeline.listen(lifelinePath), "listening");
		cleanups.push(() => lifeline.close());
		const held = once(lifeline, "connection");
		const keeper = startKeeper(dir, {
			CONDUIT_FAKE_DAEMON_PORT: "0",
			// Longer than the test's timeout: only the kill ends this step-down.
			CONDUIT_FAKE_DAEMON_STEP_DOWN_MS: "60000",
			CONDUIT_FAKE_DAEMON_LIFELINE: lifelinePath,
			...env,
		});
		const daemon: Socket = (await held)[0];
		await keeper.mark("listening");
		if (!("CONDUIT_FAKE_DAEMON_ASK" in env)) keeper.signals.emit("SIGINT");
		await keeper.mark("stepDown");
		keeper.signals.emit("SIGINT");

		expect(await keeper.exited).toBe(code);
		// The daemon dies without running its own exit.
		await once(daemon.resume(), "close");
		expect(timeline(dir).map((e) => e.event)).not.toContain("exit");
	});

	it("exits 1 as a second Keeper and leaves the first serving", async () => {
		const dir = configDir();
		const socketPath = join(dir, "relay.sock");
		const first = startKeeper(dir, { CONDUIT_FAKE_DAEMON_PORT: "0" });
		const { pid, endpoints } = await first.mark("listening");
		const main = portOf(endpoints?.["main"]);

		const second = startKeeper(dir, { CONDUIT_FAKE_DAEMON_PORT: String(main) });
		expect(await second.exited).toBe(1);
		expect(second.stderr()).toMatch(/already listening/);
		expect((await cliAnswer(socketPath)).text).toBe(`${pid}\n`);
		expect(await httpBody(main)).toBe(`${pid} ${main}`);

		first.signals.emit("SIGTERM");
		expect(await first.exited).toBe(75);
		const events = timeline(dir);
		expect(new Set(events.map((e) => e.pid))).toEqual(new Set([pid]));
		expectOneStoreHolder(events);
	});

	it("exits 1 when the main port is busy", async () => {
		const dir = configDir();
		const blocker = createServer((_, response) => response.end("blocker"));
		await new Promise<void>((resolve) =>
			blocker.listen(0, "127.0.0.1", resolve),
		);
		cleanups.push(() => blocker.close());
		const address = blocker.address();
		if (!address || typeof address === "string") throw new Error("no port");
		const poller = pollPort(address.port);

		const keeper = startKeeper(dir, {
			CONDUIT_FAKE_DAEMON_PORT: String(address.port),
		});
		expect(await keeper.exited).toBe(1);
		const events = timeline(dir);
		expect(events.find((e) => e.event === "listening")?.endpoints).toEqual({
			main: {
				bindError: `port ${address.port} is already in use (127.0.0.1)`,
			},
		});
		expect(events.at(-1)).toMatchObject({ event: "exit" });
		expectOneStoreHolder(events);
		const polled = poller.stop();
		expect(polled.refused).toBe(0);
		expect(polled.answered).toBeGreaterThan(0);
		expect(existsSync(join(dir, "relay.sock"))).toBe(false);
	});

	it("exits 1 when its first generation fails its start after binding, as a failed recovery does", async () => {
		const dir = configDir();
		const keeper = startKeeper(dir, {
			CONDUIT_FAKE_DAEMON_PORT: "0",
			CONDUIT_FAKE_DAEMON_START: "fail",
		});
		expect(await keeper.exited).toBe(1);
		expect(keeper.stderr()).not.toMatch(/starting one in/);
		expect(steps(timeline(dir))).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"exit:1",
		]);
	});

	it("exits 1 without a daemon when the CLI socket can't be bound", async () => {
		const dir = join(configDir(), "locked");
		mkdirSync(dir, { mode: 0o500 });
		cleanups.push(() => chmodSync(dir, 0o700));

		const keeper = startKeeper(dir);
		expect(await keeper.exited).toBe(1);
		expect(keeper.stderr()).toContain(
			`Could not bind ${join(dir, "relay.sock")}`,
		);
		expect(timeline(dir)).toEqual([]);
	});
});

// Each Replace below is asked for by the first generation once it listens. Every
// test checks both invariants: the server lease never found busy, and no request
// to the main port refused while a generation serves.
describe("Replace", () => {
	const replacing = async (env: Record<string, string>) => {
		const dir = configDir();
		const keeper = startKeeper(dir, {
			CONDUIT_FAKE_DAEMON_PORT: "0",
			CONDUIT_FAKE_DAEMON_ASK: "replace,",
			...env,
		});
		const first = await keeper.mark("listening");
		const main = portOf(first.endpoints?.["main"]);
		return { dir, keeper, first, main, poller: pollPort(main) };
	};

	it("keeps the serving generation serving through Warm-up, then hands every endpoint over", async () => {
		const { dir, keeper, first, main, poller } = await replacing({
			CONDUIT_FAKE_DAEMON_WARM_MS: "0,500",
		});
		const socketPath = join(dir, "relay.sock");
		await keeper.mark("warming", 2);
		expect(await httpBody(main)).toBe(`${first.pid} ${main}`);
		expect((await cliAnswer(socketPath)).text).toBe(`${first.pid}\n`);

		const second = await keeper.mark("listening", 2);
		expect(second.endpoints).toEqual({ main: { port: main } });
		expect(await httpBody(main)).toBe(`${second.pid} ${main}`);
		expect((await cliAnswer(socketPath)).text).toBe(`${second.pid}\n`);
		expect(JSON.parse(readFileSync(`${socketPath}.build`, "utf8"))).toEqual({
			buildId: "fake-2",
			pid: process.pid,
		});
		expectNoRefusal(poller.stop());
		keeper.signals.emit("SIGTERM");

		expect(await keeper.exited).toBe(75);
		const events = timeline(dir);
		expect(steps(events)).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"warming:2",
			"stepDown:1",
			"exit:1",
			"holds:2",
			"listening:2",
			"stepDown:2",
			"exit:2",
		]);
		expect(keptChildren(dir)).toBe(true);
		expectOneStoreHolder(events);
	});

	it.each([
		[
			"crashes",
			{ CONDUIT_FAKE_DAEMON_WARM_MS: "0,crash" },
			"exited during Warm-up",
			["exit:2"],
		],
		[
			"hangs",
			{ CONDUIT_FAKE_DAEMON_WARM_MS: "0,60000", CONDUIT_WARM_UP_MS: "300" },
			"did not warm up within 300ms, so it was killed",
			[],
		],
	] as const)("leaves the serving generation serving when the next one %s in Warm-up", async (_, env, logged, candidateExit) => {
		const { dir, keeper, first, main, poller } = await replacing(env);
		await keeper.logged(logged);
		// The serving generation hears it, so its browsers stop waiting on the restart.
		await keeper.mark("replaceFailed");
		expect(await httpBody(main)).toBe(`${first.pid} ${main}`);
		expectNoRefusal(poller.stop());
		keeper.signals.emit("SIGTERM");

		expect(await keeper.exited).toBe(75);
		const events = timeline(dir);
		// The candidate never held the store; a killed one records no exit.
		expect(steps(events)).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"warming:2",
			...candidateExit,
			"replaceFailed:1",
			"stepDown:1",
			"exit:1",
		]);
		expectOneStoreHolder(events);
	});

	it("kills a generation that does not step down in time, and the next one takes over", async () => {
		const { dir, keeper, first, main, poller } = await replacing({
			CONDUIT_FAKE_DAEMON_STEP_DOWN_MS: "60000,0",
			CONDUIT_STEP_DOWN_MS: "300",
		});
		const second = await keeper.mark("listening", 2);
		expect(keeper.stderr()).toContain(
			`Daemon Generation ${first.pid} did not step down within 300ms, so it was killed.`,
		);
		expect(await httpBody(main)).toBe(`${second.pid} ${main}`);
		expectNoRefusal(poller.stop());
		keeper.signals.emit("SIGTERM");

		expect(await keeper.exited).toBe(75);
		const events = timeline(dir);
		expect(steps(events)).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"warming:2",
			"stepDown:1",
			"holds:2",
			"listening:2",
			"stepDown:2",
			"exit:2",
		]);
		expectOneStoreHolder(events);
	});

	it("keeps the old port, with the error, when the next generation's port is busy", async () => {
		const blocker = createServer((_, response) => response.end("blocker"));
		await new Promise<void>((resolve) =>
			blocker.listen(0, "127.0.0.1", resolve),
		);
		cleanups.push(() => blocker.close());
		const address = blocker.address();
		if (!address || typeof address === "string") throw new Error("no port");
		const { dir, keeper, main, poller } = await replacing({
			CONDUIT_FAKE_DAEMON_PORT: `0,${address.port}`,
			CONDUIT_FAKE_DAEMON_ONBOARDING_PORT: `0,${address.port + 1}`,
		});

		const second = await keeper.mark("listening", 2);
		// Onboarding stays on the port after main's, where setup URLs look.
		expect(second.endpoints).toEqual({
			main: {
				port: main,
				bindError: `port ${address.port} is already in use (127.0.0.1)`,
			},
			onboarding: { port: main + 1 },
		});
		expect(await httpBody(main)).toBe(`${second.pid} ${main}`);
		expect(await httpBody(main + 1)).toBe(`${second.pid} ${main + 1}`);
		expect(await httpBody(address.port)).toBe("blocker");
		expectNoRefusal(poller.stop());
		keeper.signals.emit("SIGTERM");

		expect(await keeper.exited).toBe(75);
		expectOneStoreHolder(timeline(dir));
	});

	it("runs the replaces asked for during one Replace as one more", async () => {
		const { dir, keeper, first, main, poller } = await replacing({
			CONDUIT_FAKE_DAEMON_WARM_MS: "0,500,0",
		});
		await keeper.mark("warming", 2);
		const asked = await Promise.all(
			[1, 2, 3].map(() => httpBody(main, "/replace")),
		);
		expect(asked).toEqual(Array(3).fill(`${first.pid} ${main}`));
		const third = await keeper.mark("listening", 3);
		expect(await httpBody(main)).toBe(`${third.pid} ${main}`);
		expectNoRefusal(poller.stop());
		keeper.signals.emit("SIGTERM");

		expect(await keeper.exited).toBe(75);
		const events = timeline(dir);
		// One candidate at a time: the third warms only once the second listens.
		expect(steps(events)).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"warming:2",
			"stepDown:1",
			"exit:1",
			"holds:2",
			"listening:2",
			"warming:3",
			"stepDown:2",
			"exit:2",
			"holds:3",
			"listening:3",
			"stepDown:3",
			"exit:3",
		]);
		expect(keptChildren(dir)).toBe(true);
		expectOneStoreHolder(events);
	});

	it.each([
		[
			"SIGTERM in Warm-up kills the candidate and steps the serving generation down",
			{ CONDUIT_FAKE_DAEMON_WARM_MS: "0,60000" },
			"warming",
			["stepDown:1", "exit:1"],
		],
		[
			"SIGTERM in the serving generation's step-down kills the candidate",
			{ CONDUIT_FAKE_DAEMON_STEP_DOWN_MS: "1000,0" },
			"stepDown",
			["stepDown:1", "exit:1"],
		],
		[
			"SIGTERM in Takeover steps the candidate down once it listens",
			{ CONDUIT_FAKE_DAEMON_SERVE_MS: "0,1000" },
			"holds",
			[
				"stepDown:1",
				"exit:1",
				"holds:2",
				"stepDown:2",
				"listening:2",
				"exit:2",
			],
		],
	] as const)("%s, keeping the children", async (_, env, during, after) => {
		const { dir, keeper, poller } = await replacing(env);
		await keeper.mark(during, during === "stepDown" ? 1 : 2);
		expectNoRefusal(poller.stop());
		keeper.signals.emit("SIGTERM");

		expect(await keeper.exited).toBe(75);
		const events = timeline(dir);
		expect(steps(events)).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"warming:2",
			...after,
		]);
		expect(keptChildren(dir)).toBe(true);
		expectOneStoreHolder(events);
	});

	it("a Shutdown asked in Warm-up kills the candidate and stops for good", async () => {
		const { dir, keeper, first, main, poller } = await replacing({
			CONDUIT_FAKE_DAEMON_WARM_MS: "0,60000",
		});
		await keeper.mark("warming", 2);
		expectNoRefusal(poller.stop());
		expect(await httpBody(main, "/stop")).toBe(`${first.pid} ${main}`);

		expect(await keeper.exited).toBe(0);
		const events = timeline(dir);
		expect(steps(events)).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"warming:2",
			"stepDown:1",
			"exit:1",
		]);
		expect(events.find((e) => e.event === "stepDown")).toMatchObject({
			keepChildren: false,
		});
		expectOneStoreHolder(events);
	});
});

// A generation lost after the main port bound is restarted on the build on
// disk, after a backoff that doubles until a generation serves. Connections
// wait for it, up to the hold cap.
describe("Crash recovery", () => {
	const crashed = async (env: Record<string, string>) => {
		const dir = configDir();
		const keeper = startKeeper(dir, { CONDUIT_FAKE_DAEMON_PORT: "0", ...env });
		const first = await keeper.mark("listening");
		const main = portOf(first.endpoints?.["main"]);
		const poller = pollPort(main);
		await httpBody(main, "/crash").catch(() => undefined);
		return { dir, keeper, main, poller };
	};

	/** How long after the generation before it exited each one started warming. */
	const waited = (events: readonly TimelineEvent[], generation: number) => {
		const at = (event: string, g: number) =>
			events.find((e) => e.event === event && e.generation === g)?.at ?? NaN;
		return at("warming", generation) - at("exit", generation - 1);
	};

	it("restarts a crashed generation after a doubling backoff, holding connections, and starts over once one serves", async () => {
		const { dir, keeper, main, poller } = await crashed({
			// The second and third crash in Warm-up, so each doubles the delay.
			CONDUIT_FAKE_DAEMON_WARM_MS: "0,crash,crash,0",
			CONDUIT_BACKOFF_MS: "100",
		});
		const fourth = await keeper.mark("listening", 4);
		expect(fourth.endpoints).toEqual({ main: { port: main } });
		expect(await httpBody(main)).toBe(`${fourth.pid} ${main}`);
		await httpBody(main, "/crash").catch(() => undefined);
		const fifth = await keeper.mark("listening", 5);
		expect(await httpBody(main)).toBe(`${fifth.pid} ${main}`);
		expectNoRefusal(poller.stop());
		keeper.signals.emit("SIGTERM");

		expect(await keeper.exited).toBe(75);
		expect(keeper.stderr().match(/starting one in \d+ms/g)).toEqual([
			"starting one in 100ms",
			"starting one in 200ms",
			"starting one in 400ms",
			"starting one in 100ms",
		]);
		const events = timeline(dir);
		expect(steps(events)).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"exit:1",
			"warming:2",
			"exit:2",
			"warming:3",
			"exit:3",
			"warming:4",
			"holds:4",
			"listening:4",
			"exit:4",
			"warming:5",
			"holds:5",
			"listening:5",
			"stepDown:5",
			"exit:5",
		]);
		for (const [index, delay] of [100, 200, 400, 100].entries())
			expect(waited(events, index + 2)).toBeGreaterThanOrEqual(delay);
		expectOneStoreHolder(events);
	});

	it("closes connections held past the hold cap, and a stop in the backoff exits at once", async () => {
		const { dir, keeper, main, poller } = await crashed({
			CONDUIT_BACKOFF_MS: "20000",
			CONDUIT_HOLD_MS: "200",
		});
		await keeper.logged("starting one in 20000ms");
		const heldFrom = Date.now();
		await expect(httpBody(main)).rejects.toThrow(/socket hang up|ECONNRESET/);
		expect((await cliAnswer(join(dir, "relay.sock"))).text).toBe("");
		expect(Date.now() - heldFrom).toBeGreaterThanOrEqual(400);
		expect(poller.stop().refused).toBe(0);
		keeper.signals.emit("SIGTERM");

		expect(await keeper.exited).toBe(75);
		expect(steps(timeline(dir))).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"exit:1",
		]);
	});

	it("steps down keeping the children and exits 75 when a Replace finds the Keeper changed on disk", async () => {
		const dir = configDir();
		const own = join(dir, "keeper.js");
		writeFileSync(own, "first build");
		const keeper = startKeeper(dir, { CONDUIT_FAKE_DAEMON_PORT: "0" }, [own]);
		const first = await keeper.mark("listening");
		const main = portOf(first.endpoints?.["main"]);
		// A rebuild that leaves the Keeper as it was replaces the generation.
		writeFileSync(own, "first build");
		await httpBody(main, "/replace");
		const second = await keeper.mark("listening", 2);
		writeFileSync(own, "second build");
		expect(await httpBody(main, "/replace")).toBe(`${second.pid} ${main}`);

		expect(await keeper.exited).toBe(75);
		expect(keeper.stderr()).toContain("The Keeper was updated on disk");
		const events = timeline(dir);
		expect(steps(events)).toEqual([
			"warming:1",
			"holds:1",
			"listening:1",
			"warming:2",
			"stepDown:1",
			"exit:1",
			"holds:2",
			"listening:2",
			"stepDown:2",
			"exit:2",
		]);
		expect(keptChildren(dir)).toBe(true);
		expectOneStoreHolder(events);
	});
});
