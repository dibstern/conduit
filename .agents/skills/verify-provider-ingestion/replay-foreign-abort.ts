// Replays the model's ForeignDrop path against the real SSEStream (sse-stream.ts).
// Connection 1 sends a frame, then its iterator throws an AbortError that the
// stale watchdog did not raise. Connection 2 sends a frame and stays open.
//
// The model says: during the backoff isConnected() still answers true
// (HealthHonest), and connection 2 never notifies "connected", so sse-wiring
// never calls onReconnect and nothing backfills the gap (GapRecovered).
//
// Exit 0: the finding still reproduces (the baseline at the sync commit).
// Exit 1: the harness broke (no second connection, or an unexpected error).
// Exit 2: the finding no longer reproduces. Good news if a fix landed; flip
//         AbortClearsConnected in check.sh's anchor and update the skill.
import { Effect } from "effect";
import { SSEStream } from "../../../src/lib/provider/opencode/sse-stream.js";

const foreignAbort = () =>
	Object.assign(new Error("foreign abort"), { name: "AbortError" });

let subscribes = 0;
let backoffConnected: boolean | undefined;
const notified: Array<string> = [];

const stream = new SSEStream({
	baseDelay: 50,
	maxDelay: 50,
	api: {
		event: {
			subscribe: async (options) => {
				subscribes++;
				const first = subscribes === 1;
				return {
					stream: (async function* () {
						yield { type: "server.connected", properties: {} };
						if (first) throw foreignAbort();
						await new Promise<void>((resolve) =>
							options?.signal?.addEventListener("abort", () => resolve()),
						);
					})(),
				};
			},
		},
	},
});
stream.on("connected", () => notified.push("connected"));
stream.on("disconnected", () => notified.push("disconnected"));
stream.on("reconnecting", () => {
	notified.push("reconnecting");
	backoffConnected = stream.isConnected();
});

const waitFor = async (ok: () => boolean, ms: number) => {
	const until = Date.now() + ms;
	while (!ok() && Date.now() < until)
		await new Promise((r) => setTimeout(r, 10));
	return ok();
};

await Effect.runPromise(stream.connectEffect());
const reconnected = await waitFor(() => subscribes >= 2, 2000);
await new Promise((r) => setTimeout(r, 100));
const connectedCount = notified.filter((n) => n === "connected").length;
await Effect.runPromise(stream.disconnectEffect());
await Effect.runPromise(stream.drainEffect());

console.log(
	JSON.stringify({ subscribes, notified, backoffConnected, connectedCount }),
);
if (!reconnected) {
	console.log("harness: no second connection");
	process.exit(1);
}
const reproduces = backoffConnected === true && connectedCount === 1;
console.log(
	reproduces
		? "finding reproduces: isConnected() was true during backoff and the second connection never notified 'connected'"
		: "finding no longer reproduces",
);
process.exit(reproduces ? 0 : 2);
