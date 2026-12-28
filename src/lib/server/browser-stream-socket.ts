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
	BROWSER_STREAM_FORMAT,
	BROWSER_STREAM_STALE,
	BrowserStreamAttach,
	type BrowserStreamDown,
	BrowserStreamUp,
	encodeBrowserPicture,
	isBrowserPicture,
} from "../contracts/browser.js";
import { BROWSER_STREAM_MAX_BUFFERED_BYTES } from "../contracts/page-constants.js";
import {
	BrowserTabs,
	type BrowserTabsShape,
	type BrowserTabViewer,
} from "../domain/daemon/Services/browser-tabs.js";
import type { PairedAccess } from "./environment-access.js";

// Pasted text is the largest thing a viewer sends.
const MAX_UP_BYTES = 1024 * 1024;
// Input waiting while the daemon applies earlier input; past this it is dropped.
const MAX_WAITING_INPUT = 256;
// A hung page holds up a copy, or the input before it. Past this, or once
// dropped, a copy is answered empty so the viewer never waits on it.
const COPY_WAIT_MS = 3_000;

type ViewerInput = Exclude<
	BrowserStreamUp,
	{ _tag: "ack" | "drawn" | "keyframe" }
>;

const decodeAttach = Schema.decodeUnknownEffect(BrowserStreamAttach);
const decodeUp = Schema.decodeUnknownOption(
	Schema.fromJsonString(BrowserStreamUp),
);

class StreamRefused extends Data.TaggedError("StreamRefused")<{
	readonly code: number;
	readonly reason: string;
}> {}

/**
 * Sends pictures as bytes and the rest as JSON. The viewer's acks pace frames,
 * so the socket never waits; a viewer that stops acking still gets a frame a
 * second, and is cut off once those pile up.
 */
export const send = (
	ws: Pick<WebSocket, "send" | "bufferedAmount">,
	message: BrowserStreamDown,
) =>
	Effect.suspend(() => {
		ws.send(
			isBrowserPicture(message)
				? encodeBrowserPicture(message)
				: JSON.stringify(message),
		);
		return ws.bufferedAmount > BROWSER_STREAM_MAX_BUFFERED_BYTES
			? Effect.fail(
					new StreamRefused({ code: 1013, reason: "the viewer fell behind" }),
				)
			: Effect.void;
	});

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
		// A page older or newer than the daemon would misread its frames.
		Effect.filterOrFail(
			({ format }) => format === BROWSER_STREAM_FORMAT,
			() =>
				new StreamRefused({
					code: BROWSER_STREAM_STALE,
					reason: "reload conduit",
				}),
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

/** Answers each expected copy once: with its text, or empty after its wait. */
const makeCopyAnswers = (ws: WebSocket) =>
	Effect.gen(function* () {
		const run = yield* FiberSet.makeRuntime<never>();
		const unanswered = new Set<ViewerInput>();
		const answer = (copy: ViewerInput, text: string) =>
			Effect.suspend(() =>
				unanswered.delete(copy)
					? send(ws, { _tag: "copied", text })
					: Effect.void,
			);
		const expect = (copy: ViewerInput, waitMs: number) => {
			unanswered.add(copy);
			run(Effect.delay(answer(copy, ""), waitMs));
		};
		return { answer, expect };
	});

/** Hands what a viewer sent to its tab; each copy gets its own answer, in order, not a slot a newer one replaces. */
const receive = (
	watching: BrowserTabViewer,
	answer: (
		copy: ViewerInput,
		text: string,
	) => Effect.Effect<void, StreamRefused>,
	message: ViewerInput,
) =>
	Match.value(message).pipe(
		Match.tag("copy", (copy) =>
			Effect.flatMap(watching.copy, (text) => answer(copy, text)),
		),
		Match.tag("wantStats", ({ on }) =>
			Effect.sync(() => watching.wantStats(on)),
		),
		Match.tag("decodes", ({ codecs }) =>
			Effect.sync(() => watching.decodes(codecs)),
		),
		Match.orElse(watching.send),
	);

const serve = (
	tabs: Option.Option<BrowserTabsShape>,
	ws: WebSocket,
	url: string,
) =>
	Effect.gen(function* () {
		// Listening before attaching keeps what the viewer sends on open.
		const inbox = yield* Queue.dropping<ViewerInput>(MAX_WAITING_INPUT);
		// Acks skip the input queue, which a busy page holds up, so the next
		// frame never waits on one, as do drawn reports so their timing holds
		// and keyframe asks so a lost picture comes back at once.
		// They count only once the tab is attached.
		let acked = (_seq: number) => {};
		let drew = (_seq: number, _heldMs: number) => {};
		let keyframed = () => {};
		// A wheel moves the page from when it comes, not from when that queue lets it through.
		let scrolled = () => {};
		const copies = yield* makeCopyAnswers(ws);
		const offer = (message: ViewerInput) => Queue.offerUnsafe(inbox, message);
		const queue = Match.type<BrowserStreamUp>().pipe(
			Match.tag("ack", ({ seq }) => acked(seq)),
			Match.tag("drawn", ({ seq, heldMs }) => drew(seq, heldMs)),
			Match.tag("keyframe", () => keyframed()),
			Match.tag("wheel", (wheel) => {
				scrolled();
				offer(wheel);
			}),
			Match.tag("copy", (copy) =>
				copies.expect(copy, offer(copy) ? COPY_WAIT_MS : 0),
			),
			Match.orElse(offer),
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
		acked = watching.ack;
		drew = watching.drawn;
		keyframed = watching.keyframe;
		scrolled = watching.scrolled;
		yield* Effect.raceFirst(
			Effect.raceFirst(closed(ws), watching.gone),
			Effect.raceFirst(
				Stream.runForEach(watching.down, (message) => send(ws, message)),
				Stream.runForEachArray(Stream.fromQueue(inbox), (waiting) =>
					Effect.forEach(
						mergeWheels(waiting),
						(message) => receive(watching, copies.answer, message),
						{ discard: true },
					),
				).pipe(Effect.ignore),
			),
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
	return (
		req: IncomingMessage,
		socket: Duplex,
		head: Buffer,
		grant?: PairedAccess,
	) =>
		wss.handleUpgrade(req, socket, head, (ws) => {
			if (grant) {
				if (!grant.register(() => ws.terminate())) {
					ws.terminate();
					return;
				}
				ws.once("close", grant.release);
			}
			// Held until serve listens, so nothing the viewer sends is lost.
			ws.pause();
			run(serve(tabs, ws, req.url ?? ""));
		});
});
