// How labelling an external OpenCode by its loopback listener could fail (conduit-test-819ve.23):
// 1. a remote URL is read against this machine's process table, or a loopback one is not;
// 2. a managed or self-identified endpoint is relabelled, or labels change with nobody recording;
// 3. two listeners share a label, or one listener gets two;
// 4. a URL label that was left comes back, so a later unknown process inherits a retired label;
// 5. an unchanged listener is written again on every reconnect;
// 6. a connect delivers frames from a process that replaced the one read before subscribing, or
//    relabels only after its first frame, or leaves the upstream open on failure.
// How noticing a gone external OpenCode could fail (conduit-test-819ve.24):
// 7. a running listener, or one nobody observes, is reported gone, or a gone one is not; or it is
//    reported under another label than the one its work was recorded under.
import { ConfigProvider, Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { ObservedOpenCodeProcess } from "../../../src/lib/contracts/managed-opencode.js";
import {
	confirmListener,
	goneLabel,
	type Listener,
	loopbackPort,
	observedPort,
	processLabel,
	relabelOnConnect,
} from "../../../src/lib/domain/daemon/Layers/opencode-observed-process.js";
import {
	makeSubprocess,
	Subprocess,
} from "../../../src/lib/domain/daemon/Services/subprocess.js";
import { openCodePromptProcessId } from "../../../src/lib/provider/opencode-process-identity.js";

const url = "http://127.0.0.1:4096";
const listener = { pid: 41, startedAt: 1_000 };
const replacement = { pid: 42, startedAt: 2_000 };

describe("loopbackPort", () => {
	it.each([
		["http://127.0.0.1:4096", 4096],
		["http://localhost:4100", 4100],
		["http://[::1]:4200", 4200],
		["http://127.0.0.1", 80],
		["https://localhost", 443],
	])("reads %s as port %d", (address, port) => {
		expect(loopbackPort(address)).toBe(port);
	});

	it.each([
		"http://10.0.0.2:4096",
		"https://example.com",
		"not a url",
	])("has no port for %s", (address) => {
		expect(loopbackPort(address)).toBeUndefined();
	});
});

describe("observedPort", () => {
	it("observes only an external endpoint without its own identity", () => {
		expect(observedPort({ url }, true)).toBe(4096);
		expect(observedPort({ url }, false)).toBeUndefined();
		expect(observedPort(undefined, true)).toBeUndefined();
		expect(observedPort({ url, managed: true }, true)).toBeUndefined();
		expect(
			observedPort({ url, processIdentity: "token" }, true),
		).toBeUndefined();
	});
});

describe("processLabel", () => {
	const label = (observed?: ObservedOpenCodeProcess, observing = true) =>
		processLabel("external", { url, observed }, observing);

	it("names the listener, so a new one gets a new label", () => {
		expect(label({ listener, epoch: 1 })).toBe(
			openCodePromptProcessId("external", "listener:41:1000"),
		);
		expect(label({ listener: replacement, epoch: 1 })).not.toBe(
			label({ listener, epoch: 1 }),
		);
		expect(label({ listener, epoch: 3 })).toBe(label({ listener, epoch: 1 }));
	});

	it("never returns to a URL label it left", () => {
		expect(label()).toBe(openCodePromptProcessId("external", url));
		expect(label({ epoch: 0 })).toBe(label());
		expect(label({ epoch: 1 })).toBe(
			openCodePromptProcessId("external", `${url}#1`),
		);
	});

	it("keeps the URL or the endpoint's identity when nothing is observed", () => {
		expect(label({ listener, epoch: 1 }, false)).toBe(
			openCodePromptProcessId("external", url),
		);
		expect(
			processLabel(
				"alias",
				{ url, instanceId: "managed", processIdentity: "token" },
				true,
			),
		).toBe(openCodePromptProcessId("managed", "token"));
	});
});

describe("goneLabel", () => {
	/** ps's lstart column for a local time: "Thu Jan 01 10:00:01 1970". */
	const lstart = (ms: number) => {
		const [day, month, date, year, time] = new Date(ms).toString().split(" ");
		return `${day} ${month} ${date} ${time} ${year}`;
	};
	// ps, as the port watcher runs it: the listener's row while it runs, nothing once it is gone.
	const gone = (
		endpoint: Parameters<typeof goneLabel>[1],
		observing = true,
		running = listener,
	) => {
		const asked: string[] = [];
		const label = Effect.runSync(
			goneLabel("external", endpoint, observing).pipe(
				Effect.provideService(Subprocess, {
					...makeSubprocess(),
					run: (_, args) =>
						Effect.sync(() => {
							asked.push(args.join(" "));
							return {
								stdout: args.includes(String(running.pid))
									? `${running.pid} 1 ${running.pid} S ${lstart(running.startedAt)} opencode serve\n`
									: "",
								stderr: "",
								exitCode: args.includes(String(running.pid)) ? 0 : 1,
							};
						}),
				}),
				Effect.provide(
					ConfigProvider.layer(
						ConfigProvider.fromUnknown({
							CONDUIT_PORT_WATCH_PROC_ROOT: "lsof",
						}),
					),
				),
			),
		);
		return { label, asked: asked.length };
	};

	it("names a gone listener by the label its work was recorded under", () => {
		const endpoint = { url, observed: { listener, epoch: 1 } };
		expect(gone(endpoint, true, replacement)).toEqual({
			label: processLabel("external", endpoint, true),
			asked: 1,
		});
	});

	it("reports nothing while the listener runs", () => {
		expect(gone({ url, observed: { listener, epoch: 1 } })).toEqual({
			label: undefined,
			asked: 1,
		});
	});

	it("asks nothing of an endpoint it does not observe or with no listener", () => {
		const observed = { listener, epoch: 1 };
		for (const [endpoint, observing] of [
			[undefined, true],
			[{ url, observed }, false],
			[{ url, observed, managed: true }, true],
			[{ url, observed: { epoch: 1 } }, true],
		] as const)
			expect(gone(endpoint, observing, replacement)).toEqual({
				label: undefined,
				asked: 0,
			});
	});
});

describe("relabelOnConnect", () => {
	const relabel = (
		observed: ObservedOpenCodeProcess | undefined,
		found: Listener,
		stream: { endpoint?: boolean; record?: boolean; current?: boolean } = {},
	) => {
		const recorded: ObservedOpenCodeProcess[] = [];
		let label: string | undefined;
		Effect.runSync(
			relabelOnConnect(found, {
				instanceId: "external",
				endpoint: stream.endpoint === false ? undefined : { url, observed },
				record:
					stream.record === false
						? undefined
						: (_, next) =>
								Effect.sync(() => {
									recorded.push(next);
								}),
				isCurrent: () => stream.current !== false,
				setLabel: (next) => {
					label = next;
				},
			}),
		);
		return { label, recorded };
	};

	it("records a first listener under a new epoch and labels by it", () => {
		expect(relabel(undefined, listener)).toEqual({
			label: openCodePromptProcessId("external", "listener:41:1000"),
			recorded: [{ listener, epoch: 1 }],
		});
	});

	it("records a replacement listener without a new epoch", () => {
		expect(relabel({ listener, epoch: 1 }, replacement).recorded).toEqual([
			{ listener: replacement, epoch: 1 },
		]);
	});

	it("writes nothing when the listener is unchanged", () => {
		expect(relabel({ listener, epoch: 1 }, { ...listener })).toEqual({
			label: openCodePromptProcessId("external", "listener:41:1000"),
			recorded: [],
		});
	});

	it("records a lost listener under the epoch it left with", () => {
		expect(relabel({ listener, epoch: 2 }, undefined)).toEqual({
			label: openCodePromptProcessId("external", `${url}#2`),
			recorded: [{ epoch: 2 }],
		});
		expect(relabel({ epoch: 2 }, undefined).recorded).toEqual([]);
	});

	it("labels nothing for a replaced stream, or without an endpoint or somewhere to record", () => {
		const nothing = { label: undefined, recorded: [] };
		expect(relabel(undefined, listener, { current: false })).toEqual(nothing);
		expect(relabel(undefined, listener, { endpoint: false })).toEqual(nothing);
		expect(relabel(undefined, listener, { record: false })).toEqual(nothing);
	});
});

describe("confirmListener", () => {
	const connect = async (reads: Listener[], frames: unknown[]) => {
		const log: string[] = [];
		async function* upstream() {
			try {
				for (const frame of frames) yield frame;
			} finally {
				log.push("closed");
			}
		}
		const { stream } = await confirmListener(
			async () => reads.shift(),
			async () => ({ stream: upstream() }),
			async (found) => {
				log.push(`relabel ${found?.pid}`);
			},
		);
		const delivered: unknown[] = [];
		const outcome = await (async () => {
			for await (const frame of stream) {
				log.push(`frame ${String(frame)}`);
				delivered.push(frame);
			}
		})().then(
			() => "done",
			(error: unknown) => (error as Error).message,
		);
		return { delivered, log, outcome };
	};

	it("relabels before the first frame when the listener held", async () => {
		expect(await connect([listener, { ...listener }], ["a", "b"])).toEqual({
			delivered: ["a", "b"],
			log: ["relabel 41", "frame a", "frame b", "closed"],
			outcome: "done",
		});
	});

	it("fails the connect and closes upstream when the listener changed", async () => {
		expect(await connect([listener, replacement], ["a"])).toEqual({
			delivered: [],
			log: ["closed"],
			outcome: "The OpenCode listener changed while connecting",
		});
	});

	it("delivers nothing and relabels nothing from an empty stream", async () => {
		expect(await connect([listener], [])).toEqual({
			delivered: [],
			log: ["closed"],
			outcome: "done",
		});
	});
});
