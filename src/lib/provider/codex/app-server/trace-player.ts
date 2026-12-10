import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname } from "node:path";
import {
	type Cause,
	Deferred,
	Effect,
	Queue,
	type Scope,
	Semaphore,
	Stream,
} from "effect";
import type {
	AppServerTraceExitRow,
	AppServerTraceHeader,
	AppServerTraceMessageRow,
	AppServerTraceRow,
} from "./trace.js";
import {
	type AppServerExit,
	AppServerExited,
	AppServerIoError,
	type AppServerTransport,
	type AppServerTransportError,
} from "./transport.js";

export interface AppServerTraceMismatch {
	readonly expected: string;
	readonly actual: string;
	readonly at: number;
}

export interface AppServerTraceReport {
	readonly scenario: string;
	readonly consumed: number;
	readonly total: number;
	readonly mismatches: readonly AppServerTraceMismatch[];
	readonly unconsumed: readonly AppServerTraceRow[];
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function id(value: unknown): value is string | number {
	return typeof value === "string" || typeof value === "number";
}

function signal(value: unknown): value is NodeJS.Signals | null {
	return (
		value === null || (typeof value === "string" && value in constants.signals)
	);
}

function header(value: unknown): value is AppServerTraceHeader {
	return (
		object(value) &&
		typeof value["scenario"] === "string" &&
		typeof value["codexVersion"] === "string" &&
		typeof value["recordedAt"] === "string"
	);
}

function timestamped(value: unknown): value is Record<string, unknown> {
	return (
		object(value) &&
		typeof value["at"] === "number" &&
		Number.isFinite(value["at"]) &&
		value["at"] >= 0
	);
}

function row(value: unknown): value is AppServerTraceRow {
	if (!timestamped(value)) return false;
	if (value["dir"] === "out" || value["dir"] === "in")
		return "message" in value;
	return (
		value["dir"] === "exit" &&
		(value["code"] === null || Number.isInteger(value["code"])) &&
		signal(value["signal"])
	);
}

const LIST = "thread/backgroundTerminals/list";

/** Calls whose recorded params must match, so replay cannot drift to another thread or turn. */
const BOUNDARY_KEYS = new Map<unknown, readonly string[]>([
	["thread/fork", ["threadId", "lastTurnId"]],
	["thread/revert", ["threadId", "beforeTurnId"]],
	["thread/backgroundTerminals/terminate", ["threadId", "processId"]],
]);

function describe(message: unknown): string {
	if (!object(message)) return JSON.stringify(message) ?? String(message);
	if (typeof message["method"] === "string") return message["method"];
	if (id(message["id"])) return `response id=${message["id"]}`;
	return JSON.stringify(message);
}

interface Trace {
	readonly metadata: AppServerTraceHeader;
	readonly rows: readonly AppServerTraceRow[];
}

type ListCallRow = AppServerTraceMessageRow & {
	readonly message: Record<string, unknown>;
};

interface Player {
	readonly trace: Trace;
	readonly queue: Queue.Queue<
		{ readonly message: unknown; readonly at: number },
		AppServerTransportError | Cause.Done
	>;
	readonly replies: Queue.Queue<unknown>;
	readonly exited: Deferred.Deferred<AppServerExit>;
	readonly scope: Scope.Scope;
	readonly gate: () => number;
	readonly requestIds: Map<string | number, string | number>;
	readonly serverIds: Map<string | number, string | number>;
	readonly clientMessageIds: Map<string, string>;
	/** Tab and Page Visit ids a conduit tool reply named, recorded to live. */
	readonly browserIds: Map<string, string>;
	readonly mismatches: AppServerTraceMismatch[];
	// The runner re-reads background terminals whenever their state may change, so a list call
	// has no fixed place in a trace. A recorded list (request and reply) marks the set from that
	// point on for its cursor; every list call gets the latest marked reply for its cursor that
	// the gate has reached (a page or Codex's error), an empty page before any, and its reply
	// skips the gated frames.
	readonly listed: {
		readonly at: number;
		readonly cursor: unknown;
		readonly reply: Record<string, unknown>;
	}[];
	cursor: number;
	exitValue: AppServerExit | undefined;
	closed: boolean;
}

const traceError = (cause: unknown) =>
	new AppServerIoError({ operation: "trace.read", cause });

const readTrace = (path: string) =>
	Effect.gen(function* () {
		const [metadata, ...values] = yield* Effect.try({
			try: () =>
				readFileSync(path, "utf8")
					.split("\n")
					.filter((line) => line.trim() !== "")
					.map((line): unknown => JSON.parse(line)),
			catch: traceError,
		});
		if (!header(metadata))
			return yield* Effect.fail(traceError("Invalid app-server trace header"));
		const rows: AppServerTraceRow[] = [];
		for (const [index, value] of values.entries()) {
			if (!row(value))
				return yield* Effect.fail(
					traceError(`Invalid app-server trace row ${index + 2}`),
				);
			if (rows.at(-1)?.dir === "exit")
				return yield* Effect.fail(
					traceError("App-server trace exit must be the final row"),
				);
			rows.push(value);
		}
		return { metadata, rows } satisfies Trace;
	});

// Tests advance a logical timestamp to inspect a turn before more frames
// arrive. Ordinary fixture replay remains immediate.
const gateReader = (gatePath: string | undefined) => () =>
	gatePath ? Number(readFileSync(gatePath, "utf8")) : Number.POSITIVE_INFINITY;

const waitForGate = (player: Player, at: number) =>
	Effect.gen(function* () {
		while (at > player.gate()) yield* Effect.sleep("10 millis");
	});

const listCursor = (message: Record<string, unknown>): unknown => {
	const params = message["params"];
	return (object(params) ? params["cursor"] : undefined) ?? null;
};

const isListCall = (next: AppServerTraceRow | undefined): next is ListCallRow =>
	next?.dir === "out" &&
	object(next.message) &&
	next.message["method"] === LIST;

const recordedListReply = (
	reply: AppServerTraceRow | undefined,
): Record<string, unknown> => {
	const message = reply?.dir === "in" ? reply.message : undefined;
	if (!object(message)) return { result: undefined };
	return "error" in message
		? { error: message["error"] }
		: { result: message["result"] };
};

const finish = (player: Player, value: AppServerExit) =>
	Effect.gen(function* () {
		if (player.exitValue) return;
		player.exitValue = value;
		yield* Deferred.succeed(player.exited, value);
		yield* Queue.fail(player.queue, new AppServerExited(value));
	});

/** Swap a recorded response ID for the live ID of the request it answers. */
const withLiveId = (player: Player, message: unknown): unknown => {
	if (!object(message) || !id(message["id"])) return message;
	if (typeof message["method"] === "string") {
		// Server request IDs use their own namespace from client IDs.
		player.serverIds.set(message["id"], message["id"]);
		return message;
	}
	const live = player.requestIds.get(message["id"]);
	return live === undefined ? message : { ...message, id: live };
};

const recordedUserMessage = (message: unknown) => {
	if (
		!object(message) ||
		(message["method"] !== "item/started" &&
			message["method"] !== "item/completed")
	)
		return undefined;
	const params = message["params"];
	const item = object(params) ? params["item"] : undefined;
	return object(params) &&
		object(item) &&
		item["type"] === "userMessage" &&
		typeof item["clientId"] === "string"
		? { message, params, item, clientId: item["clientId"] }
		: undefined;
};

/** Swap a recorded user-message client ID for the one the client sent. */
const withLiveClientId = (player: Player, message: unknown): unknown => {
	const recorded = recordedUserMessage(message);
	if (!recorded) return message;
	const live = player.clientMessageIds.get(recorded.clientId);
	return live === undefined
		? message
		: {
				...recorded.message,
				params: {
					...recorded.params,
					item: { ...recorded.item, clientId: live },
				},
			};
};

/** The tab and Page Visit ids a conduit tool reply's text names, in order. */
const browserIdsNamed = (message: Record<string, unknown>) => {
	const result = message["result"];
	const items =
		object(result) && Array.isArray(result["contentItems"])
			? result["contentItems"]
			: [];
	return items.flatMap((item) =>
		object(item) && typeof item["text"] === "string"
			? Array.from(
					item["text"].matchAll(/"(?:tabId|visitId)":"([^"\\]+)"/g),
					([, value]) => value ?? "",
				)
			: [],
	);
};

/** Swap recorded tab and Page Visit ids for the live ones a tool reply named, wherever they appear. */
const withLiveBrowserIds = (player: Player, message: unknown): unknown =>
	player.browserIds.size === 0
		? message
		: JSON.parse(
				[...player.browserIds].reduce(
					(text, [recorded, live]) => text.replaceAll(recorded, live),
					JSON.stringify(message),
				),
			);

// The exit waits for the gate like any frame, so a test can keep the app-server up
// past its last frame (lane 3245: it exits only after the runner has listed).
const emitExit = (player: Player, exit: AppServerTraceExitRow) =>
	waitForGate(player, exit.at).pipe(
		Effect.andThen(
			finish(player, { code: exit.code, signal: exit.signal, stderrTail: "" }),
		),
		Effect.forkIn(player.scope),
	);

/** Replays recorded frames up to the next one the client must send. */
const emitFollowing = (player: Player) =>
	Effect.gen(function* () {
		const { rows } = player.trace;
		while (player.cursor < rows.length) {
			const next = rows[player.cursor];
			if (isListCall(next)) {
				player.listed.push({
					at: next.at,
					cursor: listCursor(next.message),
					reply: recordedListReply(rows[player.cursor + 1]),
				});
				player.cursor += 2;
				continue;
			}
			if (!next || next.dir === "out") return;
			player.cursor += 1;
			if (next.dir === "exit") {
				yield* emitExit(player, next);
				return;
			}
			const message = withLiveBrowserIds(
				player,
				withLiveClientId(player, withLiveId(player, next.message)),
			);
			yield* Queue.offer(player.queue, { message, at: next.at });
		}
	});

const answerList = (player: Player, message: Record<string, unknown>) => {
	const reached = player.gate();
	const page = listCursor(message);
	return Queue.offer(player.replies, {
		id: message["id"],
		...(player.listed
			.filter(({ at, cursor }) => at <= reached && cursor === page)
			.at(-1)?.reply ?? { result: { data: [], nextCursor: null } }),
	});
};

const sameFrame = (
	player: Player,
	expected: Record<string, unknown>,
	actual: Record<string, unknown>,
) =>
	typeof expected["method"] === "string"
		? expected["method"] === actual["method"]
		: typeof actual["method"] !== "string" &&
			id(expected["id"]) &&
			actual["id"] === (player.serverIds.get(expected["id"]) ?? expected["id"]);

const sameBoundary = (
	expected: Record<string, unknown>,
	actual: Record<string, unknown>,
) => {
	const expectedParams = expected["params"];
	const actualParams = actual["params"];
	return (BOUNDARY_KEYS.get(expected["method"]) ?? []).every(
		(key) =>
			object(expectedParams) &&
			object(actualParams) &&
			expectedParams[key] === actualParams[key],
	);
};

const rejectMismatch = (player: Player, message: unknown) => {
	const expected = player.trace.rows[player.cursor];
	const expectedName =
		expected?.dir === "out"
			? describe(expected.message)
			: (expected?.dir ?? "end of trace");
	const actualName = describe(message);
	player.mismatches.push({
		expected: expectedName,
		actual: actualName,
		at: player.cursor,
	});
	return Queue.offer(player.queue, {
		at: 0,
		message: {
			jsonrpc: "2.0",
			id: object(message) && id(message["id"]) ? message["id"] : null,
			error: {
				code: -32099,
				message: `Trace expected ${expectedName}; received ${actualName}`,
			},
		},
	});
};

const rememberClientMessageId = (
	player: Player,
	expected: Record<string, unknown>,
	actual: Record<string, unknown>,
) => {
	if (actual["method"] !== "turn/start" && actual["method"] !== "turn/steer")
		return;
	const expectedParams = expected["params"];
	const liveParams = actual["params"];
	if (
		object(expectedParams) &&
		object(liveParams) &&
		typeof expectedParams["clientUserMessageId"] === "string" &&
		typeof liveParams["clientUserMessageId"] === "string"
	)
		player.clientMessageIds.set(
			expectedParams["clientUserMessageId"],
			liveParams["clientUserMessageId"],
		);
};

/** Takes the matched frame, remembers its live IDs, and replays what follows. */
const accept = (
	player: Player,
	expected: Record<string, unknown>,
	actual: Record<string, unknown>,
) => {
	if (
		typeof actual["method"] === "string" &&
		id(expected["id"]) &&
		id(actual["id"])
	)
		player.requestIds.set(expected["id"], actual["id"]);
	rememberClientMessageId(player, expected, actual);
	// conduit's browser tools mint tab and Page Visit ids, so the replay learns the live ones.
	const live = browserIdsNamed(actual);
	browserIdsNamed(expected).forEach((recorded, index) => {
		const value = live[index];
		if (value !== undefined && value !== recorded)
			player.browserIds.set(recorded, value);
	});
	player.cursor += 1;
	return emitFollowing(player);
};

const replaySend = (player: Player, message: unknown) =>
	Effect.gen(function* () {
		if (player.exitValue) return yield* new AppServerExited(player.exitValue);
		if (object(message) && message["method"] === LIST) {
			yield* answerList(player, message);
			return;
		}
		const expected = player.trace.rows[player.cursor];
		const expectedMessage =
			expected?.dir === "out" ? expected.message : undefined;
		if (
			object(expectedMessage) &&
			object(message) &&
			sameFrame(player, expectedMessage, message) &&
			sameBoundary(expectedMessage, message)
		)
			return yield* accept(player, expectedMessage, message);
		yield* rejectMismatch(player, message);
	});

const writeReport = (player: Player, reportPath: string | undefined) => {
	if (!reportPath) return;
	const report: AppServerTraceReport = {
		scenario: player.trace.metadata.scenario,
		consumed: player.cursor,
		total: player.trace.rows.length,
		mismatches: player.mismatches,
		unconsumed: player.trace.rows.slice(player.cursor, player.cursor + 5),
	};
	try {
		mkdirSync(dirname(reportPath), { recursive: true, mode: 0o700 });
		appendFileSync(reportPath, `${JSON.stringify(report)}\n`, {
			mode: 0o600,
		});
	} catch {
		// A replay report is diagnostic and cannot change close's outcome.
	}
};

const closePlayer = (
	player: Player,
	options: { readonly reportPath?: string },
) =>
	Effect.gen(function* () {
		if (player.closed) return;
		player.closed = true;
		yield* emitFollowing(player);
		yield* finish(player, { code: 0, signal: null, stderrTail: "" });
		yield* Effect.sync(() =>
			writeReport(
				player,
				options.reportPath ??
					process.env["CONDUIT_CODEX_APP_SERVER_TRACE_REPORT"],
			),
		);
	});

export function createTraceAppServerTransport(
	path: string,
	options: { readonly reportPath?: string } = {},
): Effect.Effect<AppServerTransport, AppServerIoError, Scope.Scope> {
	return Effect.gen(function* () {
		const player: Player = {
			trace: yield* readTrace(path),
			queue: yield* Queue.unbounded<
				{ readonly message: unknown; readonly at: number },
				AppServerTransportError | Cause.Done
			>(),
			replies: yield* Queue.unbounded<unknown>(),
			exited: yield* Deferred.make<AppServerExit>(),
			scope: yield* Effect.scope,
			gate: gateReader(process.env["CONDUIT_CODEX_APP_SERVER_TRACE_GATE"]),
			requestIds: new Map(),
			serverIds: new Map(),
			clientMessageIds: new Map(),
			browserIds: new Map(),
			mismatches: [],
			listed: [],
			cursor: 0,
			exitValue: undefined,
			closed: false,
		};
		const outbound = yield* Semaphore.make(1);
		const close = outbound.withPermits(1)(closePlayer(player, options));
		yield* Effect.addFinalizer(() => close);
		yield* emitFollowing(player);
		return {
			send: (message) => outbound.withPermits(1)(replaySend(player, message)),
			messages: Stream.merge(
				Stream.fromQueue(player.queue).pipe(
					Stream.mapEffect((frame) =>
						waitForGate(player, frame.at).pipe(Effect.as(frame.message)),
					),
				),
				Stream.fromQueue(player.replies),
				{ haltStrategy: "left" },
			),
			exit: Deferred.await(player.exited),
			close,
		};
	});
}
