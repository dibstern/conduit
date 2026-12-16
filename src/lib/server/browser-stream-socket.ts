// The tab stream socket: one viewer of one Browser Tab per connection. The
// upgrade router authenticates it exactly as it does the RPC socket.

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
	Data,
	Effect,
	Equal,
	FiberSet,
	Match,
	Option,
	Queue,
	Schema,
	Stream,
} from "effect";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import {
	BrowserStreamAttach,
	type BrowserStreamDown,
	BrowserStreamUp,
} from "../contracts/browser.js";
import {
	BrowserTabs,
	type BrowserTabsShape,
	type BrowserTabViewer,
} from "../domain/daemon/Services/browser-tabs.js";

// Pasted text is the largest thing a viewer sends.
const MAX_UP_BYTES = 1024 * 1024;
// Input waiting while the daemon applies earlier input; past this it is
// dropped, and a dropped copy is answered empty so the viewer never waits on it.
const MAX_WAITING_INPUT = 256;
const NOTHING_COPIED = JSON.stringify({ _tag: "copied", text: "" });

type ViewerInput = Exclude<BrowserStreamUp, { _tag: "shown" }>;

const answerDropped = (ws: WebSocket, message: BrowserStreamUp) => {
	if (message._tag === "copy") ws.send(NOTHING_COPIED);
};

const decodeAttach = Schema.decodeUnknownEffect(BrowserStreamAttach);
const decodeUp = Schema.decodeUnknownOption(
	Schema.fromJsonString(BrowserStreamUp),
);

class StreamRefused extends Data.TaggedError("StreamRefused")<{
	readonly code: number;
	readonly reason: string;
}> {}

/**
 * Waits until the message has gone to the socket, so a viewer that stops
 * reading holds at most one message here; the viewer's slots skip the rest.
 */
const send = (ws: WebSocket, message: BrowserStreamDown) =>
	Effect.callback<void, Error>((resume) =>
		ws.send(JSON.stringify(message), (error) =>
			// ws reports success as null or undefined.
			resume(error instanceof Error ? Effect.fail(error) : Effect.void),
		),
	);

const closed = (ws: WebSocket) =>
	Effect.callback<void>((resume) => {
		if (ws.readyState === ws.CLOSED) resume(Effect.void);
		else ws.once("close", () => resume(Effect.void));
	});

const attachQuery = (url: string) =>
	decodeAttach(
		Object.fromEntries(new URL(url, "http://localhost").searchParams),
	).pipe(
		Effect.mapError(
			() => new StreamRefused({ code: 4400, reason: "bad attach query" }),
		),
	);

/**
 * Wheels that waited back to back for the page, as one at the latest point.
 * The page takes a wheel in about 50ms and a phone's pan sends one every 16ms,
 * so a pan sent step by step would keep scrolling for seconds after it lifts.
 */
export const mergeWheels = (waiting: ReadonlyArray<ViewerInput>) =>
	waiting.reduce<ReadonlyArray<ViewerInput>>((merged, message) => {
		const last = merged.at(-1);
		return last?._tag === "wheel" &&
			message._tag === "wheel" &&
			Equal.equals(last.modifiers, message.modifiers)
			? [
					...merged.slice(0, -1),
					{
						...message,
						deltaX: last.deltaX + message.deltaX,
						deltaY: last.deltaY + message.deltaY,
					},
				]
			: [...merged, message];
	}, []);

/** Hands what a viewer sent to its tab; each copy gets its own answer, in order, not a slot a newer one replaces. */
const receive = (
	ws: WebSocket,
	watching: BrowserTabViewer,
	message: ViewerInput,
) =>
	message._tag === "copy"
		? Effect.flatMap(watching.copy, (text) =>
				send(ws, { _tag: "copied", text }),
			)
		: watching.send(message);

const serve = (
	tabs: Option.Option<BrowserTabsShape>,
	ws: WebSocket,
	url: string,
) =>
	Effect.gen(function* () {
		// Listening before attaching keeps what the viewer sends on open.
		const inbox = yield* Queue.dropping<ViewerInput>(MAX_WAITING_INPUT);
		// Word that a frame showed waits apart from input, which a busy page holds
		// up, so the next frame never waits on it.
		const shown = yield* Queue.sliding<void>(1);
		const queue = Match.type<BrowserStreamUp>().pipe(
			Match.tag("shown", () => Queue.offerUnsafe(shown, undefined)),
			Match.orElse((message) => {
				if (!Queue.offerUnsafe(inbox, message)) answerDropped(ws, message);
			}),
		);
		ws.on("message", (data: RawData) =>
			Option.map(decodeUp(data.toString()), queue),
		);
		ws.resume();
		const { tabId, viewer } = yield* attachQuery(url);
		const service = yield* Effect.fromOption(
			tabs,
			() =>
				new StreamRefused({
					code: 1011,
					reason: "browser tabs are unavailable",
				}),
		);
		const watching = yield* service
			.attach(tabId, viewer)
			.pipe(
				Effect.mapError(
					(error) => new StreamRefused({ code: 4404, reason: error.message }),
				),
			);
		yield* Effect.forkScoped(
			Stream.runForEach(Stream.fromQueue(shown), () => watching.shown),
		);
		// A send a stalled viewer never takes must not outlive the tab.
		yield* Effect.raceFirst(
			Effect.raceFirst(closed(ws), watching.gone),
			Effect.raceFirst(
				Stream.runForEach(watching.down, (message) => send(ws, message)),
				Stream.runForEachArray(Stream.fromQueue(inbox), (waiting) =>
					Effect.forEach(
						mergeWheels(waiting),
						(message) => receive(ws, watching, message),
						{ discard: true },
					),
				),
			).pipe(Effect.ignore),
		);
		// The tab closed.
		return yield* new StreamRefused({ code: 4404, reason: "the tab is gone" });
	}).pipe(
		Effect.scoped,
		Effect.catch((refused) =>
			Effect.sync(() => ws.close(refused.code, refused.reason)),
		),
	);

/** Accepts stream sockets until the scope closes, then drops them all. */
export const makeBrowserStreamSocket = Effect.gen(function* () {
	const tabs = yield* Effect.serviceOption(BrowserTabs);
	const run = yield* FiberSet.makeRuntime<never>();
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_UP_BYTES });
	yield* Effect.addFinalizer(() =>
		Effect.sync(() => {
			for (const ws of wss.clients) ws.terminate();
			wss.close();
		}),
	);
	return (req: IncomingMessage, socket: Duplex, head: Buffer) =>
		wss.handleUpgrade(req, socket, head, (ws) => {
			// Held until serve listens, so nothing the viewer sends is lost.
			ws.pause();
			run(serve(tabs, ws, req.url ?? ""));
		});
});
