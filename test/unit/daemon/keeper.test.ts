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

const startKeeper = (dir: string, env: Record<string, string> = {}) => {
	const marks: TimelineEvent[] = [];
	const waiting: Array<() => void> = [];
	const signals = new EventEmitter();
	let stderr = "";
	const exited = runKeeper({
		socketPath: join(dir, "relay.sock"),
		daemon: {
			modulePath: fakeDaemon,
			args: [],
			env: { ...process.env, CONDUIT_CONFIG_DIR: dir, ...env },
		},
		stderr: {
			write: (text) => {
				stderr += text;
			},
		},
		relay: (message) => {
			marks.push((message as { mark: TimelineEvent }).mark);
			for (const wake of waiting.splice(0)) wake();
		},
		signals,
	});
	/** The daemon's first mark of this event, relayed by the Keeper. */
	const mark = async (event: string): Promise<TimelineEvent> => {
		for (;;) {
			const found = marks.find((m) => m.event === event);
			if (found) return found;
			await new Promise<void>((wake) => waiting.push(wake));
		}
	};
	// A failed test still stops its daemon before the directory goes.
	cleanups.push(() => {
		signals.emit("SIGTERM");
		return exited;
	});
	return { exited, mark, signals, stderr: () => stderr };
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

const expectOneStoreHolder = (events: readonly TimelineEvent[]) => {
	const holding = new Set<number>();
	let most = 0;
	for (const { event, pid } of events) {
		if (event === "holds") holding.add(pid);
		if (event === "exit") holding.delete(pid);
		most = Math.max(most, holding.size);
	}
	expect(most).toBe(1);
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

const httpBody = (port: number) =>
	new Promise<string>((resolve, reject) => {
		get({ host: "127.0.0.1", port, path: "/", agent: false }, (response) => {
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
			buildId: "fake",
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

	it.each([
		["Shutdown", { CONDUIT_FAKE_DAEMON_ASK: "stop" }, false, 0],
		["restart", { CONDUIT_FAKE_DAEMON_ASK: "replace" }, true, 75],
	] as const)("steps the daemon down on its ask for a %s", async (_, env, keepChildren, code) => {
		const dir = configDir();
		const keeper = startKeeper(dir, { CONDUIT_FAKE_DAEMON_PORT: "0", ...env });

		expect(await keeper.exited).toBe(code);
		expect(timeline(dir).filter((e) => e.event === "stepDown")).toEqual([
			expect.objectContaining({ keepChildren }),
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
