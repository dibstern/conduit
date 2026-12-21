// Keeper E2E: the real Keeper process over a scripted fake daemon
// (test/helpers/fake-daemon-process.mjs). Each test waits on the marks the
// daemon sends through the Keeper's relay, reads the daemon's timeline and
// polls the main port: no two generations ever hold the store, and no
// connection is ever refused.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, get } from "node:http";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { PortBinding } from "../../../src/lib/keeper/protocol.js";

interface TimelineEvent {
	readonly at: number;
	readonly pid: number;
	readonly event: string;
	readonly code?: number;
	readonly endpoints?: Record<string, PortBinding>;
}

const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const fixture = fileURLToPath(
	new URL("../../helpers/keeper-fixture.ts", import.meta.url),
);
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const configDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "keeper-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

const startKeeper = (dir: string, env: Record<string, string>) => {
	const child: ChildProcess = spawn(
		process.execPath,
		["--import", tsx, fixture, join(dir, "relay.sock")],
		{
			env: { ...process.env, CONDUIT_CONFIG_DIR: dir, ...env },
			stdio: ["ignore", "ignore", "pipe", "ipc"],
		},
	);
	const marks: TimelineEvent[] = [];
	const waiting: Array<() => void> = [];
	child.on("message", (message: { mark: TimelineEvent }) => {
		marks.push(message.mark);
		for (const wake of waiting.splice(0)) wake();
	});
	/** The daemon's first mark of this event, relayed by the Keeper. */
	const mark = async (event: string): Promise<TimelineEvent> => {
		for (;;) {
			const found = marks.find((m) => m.event === event);
			if (found) return found;
			await new Promise<void>((wake) => waiting.push(wake));
		}
	};
	cleanups.push(() => child.kill("SIGKILL"));
	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const exited = new Promise<number | null>((resolve) =>
		child.once("exit", (code) => resolve(code)),
	);
	return { child, exited, mark, stderr: () => stderr };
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
		const keeper = startKeeper(dir, {
			CONDUIT_FAKE_DAEMON_PORT: "0",
			CONDUIT_FAKE_DAEMON_ONBOARDING_PORT: "0",
			CONDUIT_FAKE_DAEMON_WARM_MS: "300",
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
			pid: keeper.child.pid,
		});
		expect(held.at).toBeGreaterThanOrEqual(at);
		expect(await httpBody(main)).toBe(`${pid} ${main}`);
		expect(await httpBody(onboarding)).toBe(`${pid} ${onboarding}`);
		// SIGINT reaches the whole process group from a terminal; the Keeper ignores its copy.
		keeper.child.kill("SIGINT");
		expect(await httpBody(main)).toBe(`${pid} ${main}`);

		expect(poller.stop()).toMatchObject({ refused: 0 });
		keeper.child.kill("SIGTERM");
		expect(await keeper.exited).toBe(75);
		const events = timeline(dir);
		expect(events.map((e) => e.event)).toEqual([
			"warming",
			"holds",
			"listening",
			"sigterm",
			"exit",
		]);
		expectOneStoreHolder(events);
		expect(existsSync(socketPath)).toBe(false);
		expect(existsSync(`${socketPath}.build`)).toBe(false);
	});

	it("exits 1 as a second Keeper and leaves the first serving", async () => {
		const dir = configDir();
		const socketPath = join(dir, "relay.sock");
		const first = startKeeper(dir, { CONDUIT_FAKE_DAEMON_PORT: "0" });
		const { pid, endpoints } = await first.mark("listening");
		const main = portOf(endpoints?.["main"]);
		const poller = pollPort(main);

		const second = startKeeper(dir, { CONDUIT_FAKE_DAEMON_PORT: String(main) });
		expect(await second.exited).toBe(1);
		expect(second.stderr()).toMatch(/already listening/);
		expect((await cliAnswer(socketPath)).text).toBe(`${pid}\n`);
		expect(await httpBody(main)).toBe(`${pid} ${main}`);

		const polled = poller.stop();
		expect(polled.refused).toBe(0);
		expect(polled.answered).toBeGreaterThan(0);
		first.child.kill("SIGTERM");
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
		expect(keeper.stderr()).toContain(
			`port ${address.port} is already in use (127.0.0.1)`,
		);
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
});
