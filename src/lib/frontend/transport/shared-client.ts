// One RPC client pair for the whole app, carried over exactly two WebSockets:
//
//   control — unary calls plus low-rate subscriptions (the shell)
//   stream  — hot streams: session detail and the project's PTYs (ni8.11)
//
// The split is about BLAST RADIUS. A socket drop fails every in-flight entry on
// that socket, so the sockets are split along the axis where blast radius
// actually differs: a hot stream going down must not also fail the unrelated
// request a user just made. (ni8.7 measured socket-wide head-of-line blocking
// and disproved it — the socket forks each inbound message into its own fiber,
// so a full mailbox blocks only its own stream. Do not reinstate that argument.)
//
// Two is a ceiling, not a starting point: subscriptions added by ni8.9/10/11/14
// join one of these two classes instead of opening a third socket.
//
// Stream buffering is left at the RpcClient default of 16. Do not wrap the
// client to change it — the per-call override stays available to the PTY
// consumer.

import {
	Context,
	Duration,
	Effect,
	Exit,
	Layer,
	Ref,
	Schedule,
	Scope,
	Semaphore,
	Stream,
} from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { pairedProtocol } from "../../contracts/environment.js";
import type { SessionDiffScope } from "../../contracts/session-diff.js";
import type {
	InputDraftKey,
	SessionDetailEnvelope,
	SessionDetailWindowRequest,
} from "../../contracts/ws-rpc.js";
import {
	wsDebugLogMessage,
	wsDebugResetMessageCount,
	wsDebugState,
} from "../stores/ws-debug.svelte.js";
import {
	connectionState,
	markControlSocketOpen,
	pinPageLeft,
	trackControlSocket,
} from "./connection-status.svelte.js";
import {
	makeResumeLedger,
	type ResumeIssue,
	type ResumeLedger,
	type ResumeOptions,
	resumeStream,
} from "./resume.js";
import { decodeSessionDetail } from "./session-detail-wire.js";
import { WsRpcGroup } from "./ws-rpc.js";

export interface WsRpcLocation {
	readonly protocol: string;
	readonly host: string;
}

export const makeWsRpcUrl = (
	location: WsRpcLocation = globalThis.location,
): string => {
	const protocol = location.protocol === "https:" ? "wss:" : "ws:";
	return `${protocol}//${location.host}/rpc`;
};

/** Which of the two sockets a caller's traffic belongs on. */
export type TrafficClass = "control" | "stream";

// The client description, reused by every transport below: an Effect is a
// description, so providing it twice yields two independent clients.
const wsRpcClient = RpcClient.make(WsRpcGroup, { flatten: true });

export type WsRpcClient = Effect.Success<typeof wsRpcClient>;

// Subscriptions are handed out already resuming, and already on the right
// socket, because both are transport decisions a consumer should not be able to
// get wrong. A consumer that reached for `sockets.stream("SubscribeSessionDetail", ...)`
// would get a stream that dies on the first drop; there is no reason to leave
// that door open, so ni8.9/10/11/14 add a member here rather than a call site.
// A function declaration, not an arrow: declaration emit then names `sockets`'
// type instead of spelling out both RPC clients, which overran TS7056's limit.
function makeSubscriptions(
	projectSlug: string,
	sockets: { readonly control: WsRpcClient; readonly stream: WsRpcClient },
	opened: ResumeOptions<never>["opened"],
) {
	const resume = <A extends object>(
		issue: ResumeIssue<A>,
		options: ResumeOptions<A> = {},
	) => resumeStream(issue, { ...options, opened });
	const from = (resumeFromSequence: number | undefined) =>
		resumeFromSequence === undefined ? {} : { resumeFromSequence };
	return {
		/** Cached snapshots, including an automatic recap finishing after the turn. */
		recaps: (options: {
			readonly sessionId: string;
			readonly turnId: string;
		}) => resume(() => sockets.control("SubscribeRecaps", options)),
		/** A live Session Diff scope's revisions; each (re)subscribe opens with the current one. */
		sessionDiff: (options: {
			readonly sessionId: string;
			readonly scope: SessionDiffScope;
		}) => resume(() => sockets.control("SubscribeSessionDiff", options)),
		/** The session list. Low-rate, so it rides the control socket. */
		shell: (
			options: {
				readonly resumeFromSequence?: number;
				readonly onTransportDrop?: () => void;
			} = {},
		) =>
			resume(
				(resumeFromSequence, resumeBase, resumePoint) =>
					sockets.control("SubscribeShell", {
						...from(resumeFromSequence),
						...(resumeBase === undefined ? {} : { resumeBase }),
						...(resumePoint === undefined ? {} : { resumePoint }),
					}),
				{
					ledger: makeResumeLedger(),
					...(options.resumeFromSequence === undefined
						? {}
						: { from: options.resumeFromSequence }),
					...(options.onTransportDrop === undefined
						? {}
						: { onTransportDrop: options.onTransportDrop }),
				},
			),
		/** Every project's pending permissions and questions, on the control socket. */
		approvals: (options: { readonly onTransportDrop?: () => void } = {}) =>
			resume(
				(resumeFromSequence) =>
					sockets.control("SubscribeApprovals", from(resumeFromSequence)),
				options,
			),
		sessionPromptIndex: (options: { readonly sessionId: string }) =>
			resume(() => sockets.stream("SubscribeSessionPromptIndex", options)),
		/** One session's transcript. Hot, so it rides the stream socket. */
		sessionDetail: (options: {
			readonly sessionId: string;
			readonly window?: SessionDetailWindowRequest;
			readonly resumeFromSequence?: number;
			/** What the view resumed from has applied; the caller keeps it with
			 *  the view, so a resume from its high-water mark is checked too. */
			readonly ledger?: ResumeLedger;
			/** A snapshot saved by an earlier page load, delivered first. */
			readonly saved?: SessionDetailEnvelope | undefined;
			/** Called after starting the detail RPC, before its first envelope. */
			readonly onSubscribe?: () => void;
		}) =>
			resume(
				(resumeFromSequence, resumeBase, resumePoint) =>
					Stream.unwrap(
						Effect.map(
							sockets.stream(
								"SubscribeSessionDetail",
								{
									sessionId: options.sessionId,
									...(options.window ? { window: options.window } : {}),
									...(options.window
										? {}
										: {
												...(resumeFromSequence === undefined
													? {}
													: { resumeFromSequence }),
												...(resumeBase === undefined ? {} : { resumeBase }),
												...(resumePoint === undefined ? {} : { resumePoint }),
											}),
								},
								{ asQueue: true },
							),
							(queue) => {
								options.onSubscribe?.();
								return Stream.fromQueue(queue);
							},
						),
					).pipe(decodeSessionDetail),
				{
					from: options.window ? undefined : options.resumeFromSequence,
					...(options.window
						? {}
						: { ledger: options.ledger ?? makeResumeLedger() }),
					saved: options.window ? undefined : options.saved,
				},
			),
		/** One session's todo list. Low-rate, so it rides the control socket. */
		todos: (options: { readonly sessionId: string }) =>
			resume((resumeFromSequence) =>
				sockets.control("SubscribeSessionTodos", {
					sessionId: options.sessionId,
					...from(resumeFromSequence),
				}),
			),
		/** The Task Runs of the runtime root one session runs in. */
		rootTasks: (options: { readonly sessionId: string }) =>
			resume(() => sockets.control("SubscribeRootTasks", options)),
		/** The family (root and descendants) of one session. Session-row metadata
		 *  at shell rate, not a hot stream, so it rides the control socket. */
		family: (options: { readonly sessionId: string }) =>
			resume((resumeFromSequence) =>
				sockets.control("SubscribeSessionFamily", {
					sessionId: options.sessionId,
					...from(resumeFromSequence),
				}),
			),
		/**
		 * The project's terminals. Hot, so it rides the stream socket. PTYs carry no
		 * sequence, so every re-issue is a cold snapshot with each scrollback ring.
		 */
		ptys: () => resume(() => sockets.stream("SubscribePtys", { projectSlug })),
		/** Default model, visibility, default approval mode, Claude overrides.
		 *  Not in the read model, so a re-issue re-snapshots instead of resuming. */
		projectSettings: () =>
			resume(() =>
				sockets.control("SubscribeProjectSettings", { projectSlug }),
			),
		/** This draft's OpenCode inventory also retains its borrowed instance. */
		draftModels: (instanceId: string) =>
			resume(() =>
				sockets.control("SubscribeDraftModels", { projectSlug, instanceId }),
			),
		/** Every project's done/error/ask alerts. Live-only: a re-issue never
		 *  replays one, so a reconnect cannot re-fire a ding. */
		alerts: () => resume(() => sockets.control("SubscribeAlerts", {})),
		/** Stored composer text followed by live draft changes. */
		inputDraft: (options: { readonly key: InputDraftKey }) =>
			resume(() =>
				sockets.control("SubscribeInputDraft", {
					key: options.key,
				}),
			),
		/** All unsent new-session drafts, replaced in full on each frame. */
		drafts: () => resume(() => sockets.control("SubscribeDrafts", {})),
		/**
		 * The daemon's instance list and usage. Both ride the control socket.
		 */
		instances: () => resume(() => sockets.control("SubscribeInstances", {})),
		usage: () => resume(() => sockets.control("SubscribeUsage", {})),
		/** The daemon's protocol, build and restart state, plus a revision that
		 *  moves when the cross-project session lists go stale. */
		serverStatus: (options: { readonly onTransportDrop?: () => void } = {}) =>
			resume(() => sockets.control("SubscribeServerStatus", {}), options),
		/** Public daemon settings, current value followed by changes. */
		daemonSettings: () =>
			resume(() => sockets.control("SubscribeDaemonSettings", {})),
		/** The bundled browser's install status. */
		pageTools: () => resume(() => sockets.control("SubscribePageTools", {})),
		/** Every project's Browser Tabs, the whole list on each change. */
		browserTabs: () =>
			resume(() => sockets.control("SubscribeBrowserTabs", {})),
	};
}

/** Every stream subscription the frontend has, resume already applied. */
export type WsRpcSubscriptions = ReturnType<typeof makeSubscriptions>;

export interface WsRpcSockets {
	/** Unary calls and low-rate subscriptions. The 49 helpers move here in S-6. */
	readonly control: WsRpcClient;
	/** Hot streams: session detail and the project's PTYs. */
	readonly stream: WsRpcClient;
	/** Subscriptions over the pair, each resuming from its own high-water mark. */
	readonly subscriptions: WsRpcSubscriptions;
}

/**
 * An event that counts its occurrences. `wait(after)` resolves once one has
 * happened since `version` read `after`, so one between reading and waiting
 * is not missed.
 */
const makeSignal = () => {
	const signal = new EventTarget();
	let version = 0;
	return {
		signal,
		get version() {
			return version;
		},
		raise: () => {
			version++;
			signal.dispatchEvent(new Event("raise"));
		},
		wait: (after: number) =>
			Effect.callback<void>((resume) => {
				const cleanup = Effect.sync(() =>
					signal.removeEventListener("raise", onRaise),
				);
				// Resume after the dispatch, not in it: Node also calls listeners
				// added mid-dispatch, so two waiters that wait again would never
				// let it end.
				const onRaise = () => queueMicrotask(() => resume(cleanup));
				signal.addEventListener("raise", onRaise);
				if (version !== after) onRaise();
				return cleanup;
			}),
	};
};

/**
 * Opens one client over one transport, for the lifetime of the ambient scope.
 * Two adapters satisfy this: the live WebSocket one below, and the in-memory
 * one the unit tests supply.
 */
export type WsRpcConnect = (options: {
	readonly url: string;
	readonly trafficClass: TrafficClass;
	readonly wake?: {
		readonly version: number;
		readonly wait: (after: number) => Effect.Effect<void>;
		readonly signal: EventTarget;
	};
	/** Called each time the socket opens, once it can take requests. */
	readonly onOpen?: () => void;
}) => Effect.Effect<WsRpcClient, never, Scope.Scope>;

// Both classes dial the same endpoint; the traffic class picks the socket, not
// the destination. Each call builds its own layers, so each yields its own
// WebSocket.
//
// `Layer.build`, not `Effect.provide`: the protocol owns the WebSocket — its
// writer and the fiber reading it are acquired in the layer's scope — and
// `Effect.provide` would give that layer a scope of its own that closes the
// moment the client is constructed, leaving a client whose socket is already
// gone. Building into the ambient scope ties the socket to the pair instead.
//
// Every close redials 100ms later, whatever closed it, so a daemon restart
// costs 100ms, not a second. Each dial that fails before opening waits half
// again as long, capped at one second, not the library's five: every unary read
// waits for the control socket (session-list.svelte.ts re-runs them on
// `synchronized`), so a five-second cap meant five seconds of stale panels. One
// local daemon can absorb the extra dials. The protocol never restarts its
// retry schedule, so the socket's open resets the count instead.
const redialDelay = (failedDials: number) =>
	Duration.millis(Math.min(100 * 1.5 ** failedDials, 1_000));

// A redial may reach a daemon from another build, whose RPC wire this tab may
// not decode. Every redial after a socket has opened first asks the server's
// build over plain HTTP (registered by server-status, which owns the reload);
// the check resolves only when this tab may dial. The first dial skips it: the
// daemon that served this page is the one it dials.
let redialBuildCheck: () => Promise<void> = async () => {};
export const setRedialBuildCheck = (check: () => Promise<void>) => {
	redialBuildCheck = check;
};

// Keepalives and per-chunk stream acks would flood the debug panel's ring buffer.
const UNLOGGED_RPC_FRAMES = new Set(["Ping", "Pong", "Ack"]);

/** Their replies carry invitations and enrollment grants, so the debug panel never shows them. */
const PRIVATE_RPCS = new Set<string | undefined>([
	"ManageEnvironment",
	"ManageWorkerPool",
]);

function debugFrames(data: unknown, tracking: boolean) {
	if (typeof data !== "string") return [];
	if (
		!wsDebugState.verboseMessages &&
		!tracking &&
		![...PRIVATE_RPCS].some((name) => name && data.includes(name))
	)
		return [];
	return parseDebugFrames(data);
}

function parseDebugFrames(data: string) {
	let parsed: unknown;
	try {
		parsed = JSON.parse(data);
	} catch {
		return [];
	}
	return [parsed].flat() as {
		_tag?: string;
		id?: string | number;
		requestId?: string | number;
		tag?: string;
	}[];
}

/**
 * Feed this socket's RPC frames, both directions, to the debug panel while
 * verbose is on. Replies carry only a request id, so the socket remembers each
 * request's RPC name to label them.
 */
function logRpcFrames(socket: WebSocket, trafficClass: TrafficClass): void {
	const rpcNames = new Map<string, string>();
	const log = (arrow: "→" | "←", data: unknown) => {
		const frames = debugFrames(data, rpcNames.size > 0);
		for (const frame of frames) {
			const tag = frame._tag ?? "?";
			if (UNLOGGED_RPC_FRAMES.has(tag)) continue;
			const rawId = frame.id ?? frame.requestId;
			const id = rawId === undefined ? undefined : String(rawId);
			if (tag === "Request" && id && frame.tag) rpcNames.set(id, frame.tag);
			const name = id === undefined ? undefined : rpcNames.get(id);
			if (tag === "Exit" && id !== undefined) rpcNames.delete(id);
			if (!wsDebugState.verboseMessages || PRIVATE_RPCS.has(name)) continue;
			const rpc = id === undefined ? "" : ` ${name ?? `#${id}`}`;
			wsDebugLogMessage(
				connectionState.status,
				`${trafficClass} ${arrow} ${tag}${rpc}`,
				frame,
			);
		}
	};
	const send = socket.send.bind(socket);
	socket.send = (data) => {
		send(data);
		log("→", data);
	};
	socket.addEventListener("message", (event) => log("←", event.data));
	if (trafficClass === "control") {
		socket.addEventListener("open", wsDebugResetMessageCount);
	}
}

/** A socket opened: the control socket marks the transport open, then the caller hears. */
const socketOpened = (
	trafficClass: TrafficClass,
	markOpen: () => void,
	onOpen?: () => void,
) => {
	if (trafficClass === "control") markOpen();
	onOpen?.();
};

export interface PairedDial {
	readonly url: string;
	readonly ticket: (
		signal: AbortSignal,
		traffic: TrafficClass,
	) => Promise<string>;
	readonly track: (socket: WebSocket, traffic: TrafficClass) => void;
	readonly connected: () => void;
}

// Resolve admission inside reader acquisition so even RPC's own redials get
// fresh tickets. Never put tickets in URLs, logs, or a shared mutable slot.
function pairedSocket(
	dial: PairedDial,
	traffic: TrafficClass,
	onCreate: (ws: WebSocket) => void,
) {
	const acquire = Effect.tryPromise({
		try: (signal) => dial.ticket(signal, traffic),
		catch: () =>
			new Socket.SocketError({
				reason: new Socket.SocketOpenError({
					kind: "Unknown",
					cause: "Pairing unavailable",
				}),
			}),
	}).pipe(
		Effect.map((ticket) => {
			const socket = new WebSocket(dial.url, [pairedProtocol, ticket]);
			onCreate(socket);
			dial.track(socket, traffic);
			return socket;
		}),
	);
	return Socket.fromWebSocket(
		Effect.acquireRelease(acquire, (ws) => Effect.sync(() => ws.close(1000)), {
			interruptible: true,
		}),
	);
}

function transportLayer(
	dial: PairedDial | undefined,
	url: string,
	trafficClass: TrafficClass,
	onCreate: (socket: WebSocket) => void,
	opened: () => boolean,
) {
	// Opening a socket is uninterruptible, and this wait can last as long as the
	// PIN page. No socket exists yet, so closing the client may cut it short.
	const checkedUrl = Effect.interruptible(
		Effect.promise(async () => {
			await pinPageLeft();
			if (opened()) await redialBuildCheck();
			return url;
		}),
	);
	return dial
		? Layer.effect(Socket.Socket, pairedSocket(dial, trafficClass, onCreate))
		: Layer.effect(Socket.Socket, Socket.makeWebSocket(checkedUrl)).pipe(
				Layer.provide(
					Layer.succeed(Socket.WebSocketConstructor, (url) => {
						const socket = new globalThis.WebSocket(url);
						onCreate(socket);
						logRpcFrames(socket, trafficClass);
						if (trafficClass === "control") trackControlSocket(socket);
						return socket;
					}),
				),
			);
}

const connectWebSocket =
	(dial?: PairedDial): WsRpcConnect =>
	({ url, trafficClass, wake, onOpen }) => {
		let wakeVersion = wake?.version ?? 0;
		let currentSocket: WebSocket | undefined;
		let opened = false;
		let failedDials = 0;
		const onCreate = (socket: WebSocket) => {
			currentSocket = socket;
			wakeVersion = wake?.version ?? 0;
			socket.addEventListener("open", () => {
				opened = true;
				failedDials = 0;
			});
		};
		const onWake = () => {
			// Ignore healthy wakes, but keep a wake during CLOSING: tab visibility
			// may close a stale socket before its asynchronous close event arrives.
			if (currentSocket?.readyState === 1) wakeVersion = wake?.version ?? 0;
		};
		const retrySchedule = Schedule.forever.pipe(
			Schedule.modifyDelay(() =>
				Effect.suspend(() => {
					const delay = redialDelay(failedDials++);
					if (wake === undefined) return Effect.succeed(delay);
					if (wake.version !== wakeVersion) {
						wakeVersion = wake.version;
						return Effect.succeed(Duration.zero);
					}
					// The schedule driver sleeps after this callback. Race the wait here
					// and return zero so an event can interrupt a delay already in flight.
					return Effect.race(Effect.sleep(delay), wake.wait(wakeVersion)).pipe(
						Effect.tap(() =>
							Effect.sync(() => {
								wakeVersion = wake.version;
							}),
						),
						Effect.as(Duration.zero),
					);
				}),
			),
		);
		return Effect.andThen(
			wake === undefined
				? Effect.void
				: Effect.acquireRelease(
						Effect.sync(() => wake.signal.addEventListener("raise", onWake)),
						() =>
							Effect.sync(() =>
								wake.signal.removeEventListener("raise", onWake),
							),
					),
			Layer.build(
				RpcClient.layerProtocolSocket({ retryPolicy: retrySchedule }).pipe(
					Layer.provide(
						transportLayer(dial, url, trafficClass, onCreate, () => opened),
					),
					// The protocol clears its stored error before onConnect. A caller
					// reacting to `connected` can therefore issue requests immediately.
					Layer.provide(
						Layer.succeed(RpcClient.ConnectionHooks, {
							onConnect: Effect.sync(() =>
								socketOpened(
									trafficClass,
									dial?.connected ?? markControlSocketOpen,
									onOpen,
								),
							),
							onDisconnect: Effect.void,
						}),
					),
					Layer.provide(RpcSerialization.layerJson),
				),
			).pipe(
				Effect.flatMap((protocol) => Effect.provide(wsRpcClient, protocol)),
			),
		);
	};

export class WsRpcClients extends Context.Service<
	WsRpcClients,
	{
		/** Skip both sockets' current redial wait without closing healthy sockets. */
		readonly wake: Effect.Effect<void>;
		/**
		 * The app's one socket pair, opened on first use and kept for the
		 * runtime's lifetime, with subscriptions bound to `projectSlug`. The
		 * server routes by payload, not by connection, so every project shares
		 * the pair. Showing another project's session must not reopen it: closing
		 * the pair fails every in-flight call and flips `connected`, which re-runs
		 * the effects that issued those calls (a reconnect ping-pong).
		 *
		 * Opening cannot fail in a way a caller could act on, so there is no
		 * error channel: `WsRpcConnect` is typed `never` because the WebSocket
		 * layer defers the connection, so the only way to not get a pair back is
		 * a defect — a bug, or a browser refusing to construct the socket at all.
		 * A failed attempt leaves the cache empty, so the recovery a caller would
		 * have written by hand (retry) is just calling this again.
		 */
		readonly forProject: (
			projectSlug: string,
		) => Effect.Effect<WsRpcSockets, never, never>;
	}
>()("WsRpcClients") {}

type SocketPair = Pick<WsRpcSockets, "control" | "stream">;

const make = (connect: WsRpcConnect) =>
	Effect.gen(function* () {
		// The layer's scope — i.e. the app-lifetime runtime. Disposing the runtime
		// closes the pair opened below.
		const appScope = yield* Effect.scope;
		const wake = makeSignal();
		// Raised by either socket opening, so a subscription re-issues then.
		const opened = makeSignal();
		const onVisible = () => {
			if (globalThis.document?.visibilityState === "visible") wake.raise();
		};
		globalThis.document?.addEventListener("visibilitychange", onVisible);
		globalThis.window?.addEventListener("online", wake.raise);
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				globalThis.document?.removeEventListener("visibilitychange", onVisible);
				globalThis.window?.removeEventListener("online", wake.raise);
			}),
		);
		const current = yield* Ref.make<SocketPair | undefined>(undefined);
		// Serialises get-or-open, so two concurrent callers cannot race four
		// sockets open.
		const lock = yield* Semaphore.make(1);

		const pair = lock.withPermits(1)(
			Effect.uninterruptibleMask((restore) =>
				Effect.gen(function* () {
					const existing = yield* Ref.get(current);
					if (existing) return existing;
					// Only acquisition is interruptible; a failed or interrupted open
					// closes its own scope, so a half-open pair is never published.
					const scope = yield* Scope.fork(appScope, "sequential");
					const url = makeWsRpcUrl();
					const [control, stream] = yield* restore(
						Effect.all([
							connect({
								url,
								trafficClass: "control",
								wake,
								onOpen: opened.raise,
							}),
							connect({
								url,
								trafficClass: "stream",
								wake,
								onOpen: opened.raise,
							}),
						]).pipe(Scope.provide(scope)),
					).pipe(
						Effect.onExit((exit) =>
							Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void,
						),
					);
					const next = { control, stream };
					yield* Ref.set(current, next);
					return next;
				}),
			),
		);

		return {
			wake: Effect.sync(wake.raise),
			forProject: (projectSlug: string) =>
				Effect.map(pair, (sockets) => ({
					...sockets,
					subscriptions: makeSubscriptions(projectSlug, sockets, opened),
				})),
		};
	});

/** The shared client over a caller-supplied transport. Test seam. */
export const makeWsRpcClientsLayer = (
	connect: WsRpcConnect,
): Layer.Layer<WsRpcClients> => Layer.effect(WsRpcClients, make(connect));

/** The shared client over real WebSockets. Mounted by the transport runtime. */
export const WsRpcClientsLayer = makeWsRpcClientsLayer(connectWebSocket());

/** Each caller owns one paired installation in its connection scope. */
export const pairedClients = (
	dial: PairedDial,
): Effect.Effect<WsRpcClients["Service"], never, Scope.Scope> =>
	make(connectWebSocket(dial));
