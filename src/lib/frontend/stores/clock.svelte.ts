// The browser's clock, corrected to the server's (ADR-0018). The offset is the
// only correction: nothing else stores the server's time.
import { untrack } from "svelte";
import { createSubscriber } from "svelte/reactivity";
import { getIsConnected } from "../transport/connection-status.svelte.js";
import { rpc } from "../transport/ws-rpc-client.js";

let offset = $state(0);

/**
 * Halve the round trip to the daemon's clock. A failed call, or a daemon too old
 * to know GetServerTime, keeps the last offset (0 until one is measured).
 */
async function measureOffset(): Promise<void> {
	const sent = Date.now();
	try {
		const { now } = await rpc("GetServerTime", {});
		offset = now - (sent + Date.now()) / 2;
	} catch {}
}

// Measure on every control socket open, and whenever the page is shown again:
// a phone corrects its wall clock on wake while the socket can stay open.
$effect.root(() => {
	$effect(() => {
		if (getIsConnected()) untrack(measureOffset);
	});
});
if (typeof document !== "undefined")
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible" && getIsConnected())
			void measureOffset();
	});

/** The tick only tells readers to recompute; every read takes the time fresh. */
const subscribe = createSubscriber((update) => {
	const timer = setInterval(update, 1000);
	return () => clearInterval(timer);
});

export const clock = {
	get now(): number {
		subscribe();
		return Date.now() + offset;
	},
};

/** The server's time once, untracked: for event handlers and default props. */
export function serverNow(): number {
	return Date.now() + untrack(() => offset);
}

/**
 * The server's time, rerun when the correction changes but not on the tick: for
 * a snapshot that keeps its own timer.
 */
export function correctedNow(): number {
	return Date.now() + offset;
}
