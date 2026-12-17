// conduit-test-6zn97.32.4: replays a recorded finger trace (the headline E2E check's drag,
// hold, turn and flick, from test-results/browser-scroll/page/metrics.json) through the scroll
// follower against a simulated page that applies wheel steps and returns frames late, the
// way the streamed tab does. Failure modes, written before the follower:
// 1. Drift: steps are re-derived from the finger, so the page ends somewhere the view isn't.
// 2. Reversal lag: the view or the steps keep going the old way after the finger turns.
// 3. Jitter: the view moves when a frame lands, though the finger did not.
// 4. Refused scroll: the page stops (its end, a scroll lock) and the view stays ahead of it.
// 5. Epoch change: a navigation or resize lands mid-swipe and the view keeps the old shift.
// 6. Page ends: no rubber band at the top, no ease back, a glide runs past 0, the bottom
//    never caught.
// 7. Tap during a glide: the press doesn't stop the glide, or the lift clicks.
// 8. Pinch: a second finger or a zoom change keeps the follower drawing ahead.
// 9. Agent takes control: the shift stays.
// 10. Dock: its crop pan stops matching (moves the page before the crop runs out, or past it).
// 11. Glide: a flick stops dead at the lift, or carries further than iOS would.
// 12. Slow page: frames arrive later than the patience, the follower calls it a refusal,
//     stops predicting for the swipe, and drops steps that then land: the page overshoots.
// 13. Refused, then lifted: the lift's speed reads across the refusal's regrab and flings
//     the page back up.
// 14. Refused after the lift: the late frame looks like the page scrolling itself, so the
//     slow page is never learned and every glide on it is cut short.
// 15. Refused mid-drag: the finger's motion since the last refresh, never sent, is written
//     off with the refused steps, so the steps fall short of the pan by a refresh's worth.
// 16. Refused twice before a late frame: the second write-off replaces the first, so the
//     view falls back behind the page when the frame lands.
// conduit-test-6zn97.32.5: frames now say where the page ends. Failure modes, written before
// the follower learns it:
// 17. Known end: steps still go past it and only a refusal stops them, so the view runs
//     past the end and eases back: a bounce at the bottom.
// 18. Bottom rubber band: a drag past the end tracks the finger 1:1 instead of stretching,
//     or steps the page past the end.
// 19. Lift past the bottom: the view stays stretched, or eases back somewhere other than
//     the end.
// 20. Glide into the bottom: it runs past the end and snaps back, or stays busy after.
// 21. The page grows (content loads in): the old end stays and the page can't scroll on.
// 22. No end known yet: the bottom must still be caught as a refusal, as before.
// 23. Dock at the end: the crop can't pan the frame's hidden part once the page is at its
//     end, or the steps it sends there are wasted.
// 24. Two clocks: a frame is seen at the main thread's now, but a refresh runs on its
//     frame's start, which a busy phone leaves well behind. An ease a late frame starts
//     looks to that refresh as if it has not begun, and runs past its start.
// conduit-test-6zn97.32.7: the end now comes in frames, so the follower waits longer before
// calling a page's silence a refusal. Failure modes, written before the change:
// 25. A loaded machine's first answer to a drag outlasts the patience: the follower refuses,
//     the view drops back to the old frame for half a second, then jumps to the finger.
// 26. A page that blocks scrolling (scroll lock, overflow hidden mid-drag) never eases back,
//     or only after the swipe is over.
// 27. Two refusals in a row on a slow page outlast the ceiling, so the late frame doesn't
//     teach the follower the page is slow, and every glide on it is cut short.
import { describe, expect, it } from "vitest";
import {
	keepTile,
	ScrollFollower,
	type Tile,
} from "../../../src/lib/frontend/stores/scroll-follower.js";
import touches from "../../fixtures/browser/scroll-touches.json" with {
	type: "json",
};

type Touch = { at: number; y: number; type: "down" | "move" | "up" };
const trace = touches as Touch[];

const REFRESH_MS = 1000 / 60;
const UP_MS = 70; // a wheel step reaches the page
const DOWN_MS = 60; // a frame reaches the phone
const FRAME_MS = 40;
const PATIENCE_MS = 1000; // the follower's starting patience
const HEIGHT = 800;
const GLIDE = 1 / -Math.log(0.998); // iOS: px a 1px/ms glide carries
const DRAG = trace.slice(0, trace.findIndex((t) => t.type === "up") + 1);
const FLICK = trace.slice(DRAG.length);
const DRAG_START = DRAG[0] as Touch;
const FLICK_START = FLICK[0] as Touch;

interface Page {
	scroll: number;
	/** Where the page ends; frames say so when `knows` is set. */
	end: number;
	epoch: number;
	zoom: number;
}
interface Refresh {
	at: number;
	view: number;
	step: number;
	real: number;
	page: number;
}
interface Run {
	follower: ScrollFollower;
	page: Page;
	refreshes: Refresh[];
	pressed: boolean[];
}

/**
 * Runs the follower over `touches` for `until` ms at 1ms resolution. The page applies steps
 * UP_MS after they're sent, clamped to [0, end], and shows itself every FRAME_MS in a frame
 * seen DOWN_MS later. `at` hooks change the page or call the follower at a time.
 */
function replay(
	touches: readonly Touch[],
	options: {
		until: number;
		start?: number;
		end?: number;
		predict?: boolean;
		slack?: number;
		/** Frames say where the page ends. */
		knows?: boolean;
		/** Ms between frames: a busy phone or link sees them hundreds of ms apart. */
		every?: number;
		/** Ms a refresh's time trails the frames': it runs on its frame's start. */
		lag?: number;
		at?: Record<number, (run: Run) => void>;
	},
): Run {
	const {
		start = 1000,
		end = Number.POSITIVE_INFINITY,
		slack = 0,
		every = FRAME_MS,
		lag = 0,
	} = options;
	const follower = new ScrollFollower({ predict: options.predict ?? true });
	const page: Page = { scroll: start, end, epoch: 0, zoom: 1 };
	const run: Run = { follower, page, refreshes: [], pressed: [] };
	const wheels: { at: number; delta: number }[] = [];
	const frames: { at: number; frame: Page }[] = [];
	let real = start;
	const show = (at: number, frame: Page) => {
		real = frame.scroll;
		follower.seen(
			at,
			{
				scrollY: frame.scroll,
				epoch: frame.epoch,
				zoom: frame.zoom,
				height: HEIGHT,
				...(options.knows ? { maxScrollY: frame.end } : {}),
			},
			slack,
		);
	};
	show(0, page);
	let refreshAt = 0;
	for (let at = 0; at <= options.until; at++) {
		for (const wheel of wheels.filter((w) => w.at === at))
			page.scroll = Math.min(page.end, Math.max(0, page.scroll + wheel.delta));
		options.at?.[at]?.(run);
		if (at % every === 0) frames.push({ at: at + DOWN_MS, frame: { ...page } });
		for (const due of frames.filter((f) => f.at === at)) show(at, due.frame);
		for (const touch of touches.filter((t) => t.at > at - 1 && t.at <= at)) {
			if (touch.type === "down") run.pressed.push(follower.press(at, touch.y));
			if (touch.type === "move") follower.move(at, touch.y);
			if (touch.type === "up") follower.lift(at);
		}
		if (at < refreshAt) continue;
		refreshAt += REFRESH_MS;
		const { view, step } = follower.tick(at - lag);
		if (step !== 0) wheels.push({ at: at + UP_MS, delta: step });
		run.refreshes.push({ at, view, step, real, page: page.scroll });
	}
	return run;
}

const lastBefore = (run: Run, at: number) =>
	run.refreshes.filter((r) => r.at <= at).at(-1) as Refresh;
const firstAfter = (run: Run, at: number) =>
	run.refreshes.find((r) => r.at >= at) as Refresh;
const between = (run: Run, from: number, to: number) =>
	run.refreshes.filter((r) => r.at >= from && r.at < to);
const fingerAt = (touches: readonly Touch[], at: number) =>
	(touches.filter((t) => t.at <= at).at(-1) as Touch).y;
const steps = (refreshes: readonly Refresh[]) =>
	refreshes.reduce((sum, r) => sum + r.step, 0);
const shifted = (touches: readonly Touch[], by: number) =>
	touches.map((t) => ({ ...t, at: t.at + by }));
/** The flick, as a swipe down the screen: the page glides toward its top. */
const flickDown = (at: number) =>
	FLICK.map((t) => ({ ...t, at: t.at - FLICK_START.at + at, y: 1011.6 - t.y }));

describe("the scroll follower replaying the recorded drag and flick", () => {
	it("draws the page exactly under the finger on every refresh of the drag, frames or not (2, 3, 25)", () => {
		// 600ms apart: a loaded machine's moving frames, twice the old patience.
		for (const every of [FRAME_MS, 600]) {
			const run = replay(DRAG, { until: 2905, every });
			const y0 = DRAG_START.y;
			for (const refresh of between(run, (DRAG[1] as Touch).at, 2905))
				expect({ every, view: refresh.view }).toEqual({
					every,
					view: 1000 + y0 - fingerAt(DRAG, refresh.at),
				});
		}
	});

	it("turns the view and the steps on the first refresh after the finger turns (2)", () => {
		const run = replay(DRAG, { until: 2905 });
		const turn = DRAG.find(
			(t, i) => i > 0 && t.y > (DRAG[i - 1] as Touch).y,
		) as Touch;
		const before = lastBefore(run, turn.at - 1);
		const after = firstAfter(run, turn.at);
		expect(after.at - turn.at).toBeLessThan(REFRESH_MS);
		expect(after.view).toBeLessThan(before.view);
		expect(after.step).toBeLessThan(0);
	});

	it("sends one step per refresh that adds up to where the view went: no drift (1)", () => {
		const run = replay(trace, { until: 9000 });
		const settled = run.refreshes.at(-1) as Refresh;
		expect(steps(run.refreshes)).toBe(settled.page - 1000);
		expect(Math.abs(settled.view - settled.page)).toBeLessThan(1);
		expect(settled.real).toBe(settled.page);
		expect(run.follower.busy).toBe(false);
	});

	it("glides on after the flick the way iOS does, stepping the page each refresh (11)", () => {
		const run = replay(trace, { until: 9000 });
		const lift = (FLICK.at(-1) as Touch).at;
		const atLift =
			1000 +
			DRAG_START.y -
			(DRAG.at(-1) as Touch).y +
			FLICK_START.y -
			(FLICK.at(-1) as Touch).y;
		const speed = 112 / (4546 - 4491); // the flick's last two samples, px/ms
		const carry = (run.refreshes.at(-1) as Refresh).view - atLift;
		expect(carry).toBeGreaterThan(0.95 * speed * GLIDE);
		expect(carry).toBeLessThan(1.05 * speed * GLIDE);
		expect(between(run, lift + 20, lift + 500).every((r) => r.step > 0)).toBe(
			true,
		);
	});

	it("eases the view back to the page when it stops following, and keeps stepping (4, 26)", () => {
		const end = 1050;
		const run = replay(DRAG, { until: 4000, end });
		// The finger asks past 1050 at 211ms; the drag goes on to 1300, holds, turns back.
		const lastMoved = 211 + UP_MS + FRAME_MS + DOWN_MS;
		const eased = between(
			run,
			lastMoved + PATIENCE_MS + 200 + REFRESH_MS,
			1814,
		);
		expect(eased.length).toBeGreaterThan(0);
		for (const refresh of eased) expect(refresh.view).toBe(end);
		const back = lastBefore(run, 2224);
		expect(back.page).toBeLessThan(end - 100);
		const settled = run.refreshes.at(-1) as Refresh;
		expect(Math.abs(settled.view - settled.page)).toBeLessThan(1);
	});

	it("takes a late frame as a slow page, not a refusal: back under the finger, no overshoot (1, 12)", () => {
		// Frames 1200ms apart, as on a busy phone: the first wait outlasts the patience.
		const run = replay(DRAG, { until: 6000, every: 1200 });
		const y0 = DRAG_START.y;
		const late = 1200 + DOWN_MS; // the first frame showing the drag
		for (const refresh of between(run, late + 200 + REFRESH_MS, 2905))
			expect(refresh.view).toBe(1000 + y0 - fingerAt(DRAG, refresh.at));
		const settled = run.refreshes.at(-1) as Refresh;
		expect(
			Math.abs(settled.page - (1000 + y0 - (DRAG.at(-1) as Touch).y)),
		).toBeLessThan(1);
		expect(Math.abs(settled.view - settled.page)).toBeLessThan(1);
	});

	it("eases between the finger and the page when refreshes run on an older clock than frames (12, 24)", () => {
		const run = replay(DRAG, { until: 4000, every: 1200, lag: 50 });
		const y0 = DRAG_START.y;
		for (const { at, view, real } of between(
			run,
			DRAG_START.at,
			(DRAG.at(-1) as Touch).at,
		)) {
			const finger = 1000 + y0 - fingerAt(DRAG, at);
			expect({
				at,
				outside:
					view < Math.min(finger, real) - 1 ||
					view > Math.max(finger, real) + 1,
			}).toEqual({ at, outside: false });
		}
	});

	it("lifts a push past the page's bottom without flinging it back up (4, 13)", () => {
		// The finger keeps pushing at 1px/ms; one of the lifts lands just after the refusal.
		for (let lift = 1400; lift <= 1800; lift += 10) {
			const push: Touch[] = [{ at: 0, y: 900, type: "down" }];
			for (let at = 8; at < lift; at += 8)
				push.push({ at, y: 900 - at, type: "move" });
			push.push({ at: lift, y: 900 - lift, type: "up" });
			const run = replay(push, { start: 0, end: 400, until: lift + 1500 });
			const pages = between(run, lift, lift + 1500).map((r) => r.page);
			expect({ lift, lowest: Math.min(...pages) }).toEqual({
				lift,
				lowest: 400,
			});
		}
	});

	it("sends every step the finger asks for, though the page refuses them (15)", () => {
		const push: Touch[] = [{ at: 0, y: 900, type: "down" }];
		for (let at = 8; at <= 1600; at += 8)
			push.push({ at, y: 900 - at, type: "move" });
		push.push({ at: 1750, y: -700, type: "up" });
		const run = replay(push, { start: 0, end: 0, until: 2500 });
		expect(steps(run.refreshes)).toBe(1600);
	});

	it("takes a late frame after a glide's refusals as a slow page, and glides in full next time (12, 14, 27)", () => {
		// Frames 2200ms apart: two refusals come before the first frame showing the glide.
		const glide = shifted(FLICK, -FLICK_START.at);
		const quick = replay(glide, { until: 3000 });
		const carry = (quick.refreshes.at(-1) as Refresh).page - 1000;
		const again = 3000;
		const run = replay([...glide, ...shifted(glide, again)], {
			until: again + 3000,
			every: 2200,
		});
		const before = lastBefore(run, again).page;
		const after = (run.refreshes.at(-1) as Refresh).page;
		expect(after - before).toBeGreaterThan(0.95 * carry);
	});

	it("adds up the refusals before a late frame, so the view stays with the page when it lands (12, 16)", () => {
		// Frames 2200ms apart: a second refusal comes before the first frame showing the glide.
		const glide = shifted(FLICK, -FLICK_START.at);
		const run = replay(glide, { until: 4000, every: 2200 });
		const landed = 2200 + DOWN_MS;
		for (const { at, view, real } of between(
			run,
			landed + 200 + REFRESH_MS,
			4000,
		))
			expect({ at, behind: view < real - 1 }).toEqual({ at, behind: false });
	});

	it("drops the shift the moment a frame from a new layout lands (5)", () => {
		const run = replay(DRAG, {
			until: 4000,
			at: {
				700: ({ page }) => {
					page.scroll = 0;
					page.epoch = 1;
				},
			},
		});
		const landed = 700 + DOWN_MS + FRAME_MS - (700 % FRAME_MS);
		for (const refresh of between(run, landed, 4000))
			expect(refresh.view).toBe(refresh.real);
	});

	it("follows a page that scrolls by itself while the finger is off it", () => {
		const run = replay([], {
			until: 600,
			at: {
				100: ({ page }) => {
					page.scroll = 2400;
				},
			},
		});
		for (const refresh of run.refreshes)
			expect(refresh.view).toBe(refresh.real);
		expect(steps(run.refreshes)).toBe(0);
	});

	it("rubber-bands past the top while dragging, then eases back to 0 (6)", () => {
		const pull = DRAG.slice(0, 26).map((t) => ({ ...t, y: 1027 - t.y }));
		const run = replay([...pull, { at: 1300, y: 663.5, type: "up" }], {
			start: 0,
			until: 2000,
		});
		const pulled = lastBefore(run, 1299);
		expect(pulled.view).toBeLessThan(-50);
		expect(pulled.view).toBeGreaterThan(-300);
		expect(run.refreshes.every((r) => r.step === 0 && r.page === 0)).toBe(true);
		const after = between(run, 1300, 2000).map((r) => r.view);
		expect(
			after.every((v, i) => i === 0 || v >= (after[i - 1] as number)),
		).toBe(true);
		expect(after.at(-1)).toBe(0);
	});

	it("stops a glide toward the top at 0 (6)", () => {
		const run = replay(flickDown(0), { start: 500, until: 3000 });
		expect(run.refreshes.every((r) => r.view >= 0)).toBe(true);
		expect((run.refreshes.at(-1) as Refresh).view).toBe(0);
		expect((run.refreshes.at(-1) as Refresh).page).toBe(0);
	});

	it("catches the page's bottom as a refused scroll and stops the glide there, when no end is known (4, 6, 22)", () => {
		const run = replay(shifted(FLICK, -FLICK_START.at), {
			start: 0,
			end: 400,
			until: 3000,
		});
		const settled = run.refreshes.at(-1) as Refresh;
		expect(settled.view).toBe(400);
		expect(run.follower.busy).toBe(false);
	});

	it("stops a glide on a press, and that press is caught so its lift clicks nothing (7)", () => {
		const glide = shifted(FLICK, -FLICK_START.at);
		const press = 120 + 300;
		const run = replay(
			[
				...glide,
				{ at: press, y: 500, type: "down" },
				{ at: press + 100, y: 500, type: "up" },
				{ at: 2500, y: 500, type: "down" },
				{ at: 2600, y: 500, type: "up" },
			],
			{ until: 3000 },
		);
		expect(run.pressed).toEqual([false, true, false]);
		const held = between(run, press + 1, press + 100).map((r) => r.view);
		expect(new Set(held).size).toBe(1);
	});

	it("stops following on a second finger, and stands aside on a zoomed frame (8)", () => {
		const run = replay(DRAG, {
			until: 1600,
			at: {
				500: ({ follower }) => follower.cancel(500),
				900: ({ page }) => {
					page.zoom = 2;
				},
			},
		});
		expect(steps(between(run, 501, 1600))).toBe(0);
		const eased = between(run, 500 + 200 + DOWN_MS + 2 * FRAME_MS, 1600);
		for (const refresh of eased) expect(refresh.view).toBe(refresh.real);
	});

	it("drops the shift when the agent takes control (9)", () => {
		const run = replay(trace, {
			until: 5200,
			at: { 4700: ({ follower }) => follower.reset() },
		});
		for (const refresh of between(run, 4700, 5200))
			expect(refresh.view).toBe(refresh.real);
		expect(steps(between(run, 4700, 5200))).toBe(0);
	});
});

describe("the scroll follower at the end the frames give", () => {
	/** The finger pushes the page down at 1px/ms for `by` px, holds, and lifts at `lift`. */
	const push = (by: number, lift: number): Touch[] => [
		{ at: 0, y: 900, type: "down" },
		...Array.from({ length: Math.ceil(lift / 8) - 1 }, (_, i) => ({
			at: 8 * (i + 1),
			y: 900 - Math.min(by, 8 * (i + 1)),
			type: "move" as const,
		})),
		{ at: lift, y: 900 - by, type: "up" },
	];

	it("glides into the bottom and stops there, never drawing past it (17, 20)", () => {
		const run = replay(shifted(FLICK, -FLICK_START.at), {
			start: 0,
			end: 400,
			knows: true,
			until: 3000,
		});
		expect(Math.max(...run.refreshes.map((r) => r.view))).toBe(400);
		expect(steps(run.refreshes)).toBe(400);
		expect((run.refreshes.at(-1) as Refresh).page).toBe(400);
		expect(run.follower.busy).toBe(false);
	});

	it("stretches a drag past the bottom, steps only to it, and eases back on the lift (17, 18, 19)", () => {
		const run = replay(push(600, 700), {
			start: 0,
			end: 400,
			knows: true,
			until: 1500,
		});
		// 200px past the end stretches iOS's band to about 97px.
		const pulled = lastBefore(run, 699).view;
		expect(pulled).toBeGreaterThan(450);
		expect(pulled).toBeLessThan(500);
		expect(run.refreshes.every((r) => r.page <= 400)).toBe(true);
		expect(steps(run.refreshes)).toBe(400);
		const after = between(run, 700, 1500).map((r) => r.view);
		expect(
			after.every((v, i) => i === 0 || v <= (after[i - 1] as number)),
		).toBe(true);
		expect(after.at(-1)).toBe(400);
		expect(run.follower.busy).toBe(false);
	});

	it("scrolls on once the page grows past the end it had (21)", () => {
		const run = replay([...push(300, 400), ...shifted(push(300, 400), 2000)], {
			start: 0,
			end: 200,
			knows: true,
			until: 3500,
			at: {
				1000: ({ page }) => {
					page.end = 2000;
				},
			},
		});
		expect(lastBefore(run, 1999).page).toBe(200);
		expect((run.refreshes.at(-1) as Refresh).page).toBe(500);
	});
});

describe("the scroll follower panning the dock", () => {
	const SLACK = 200;
	const pan = (by: number): Touch[] => [
		{ at: 0, y: 600, type: "down" },
		...Array.from({ length: 10 }, (_, i) => ({
			at: 50 * (i + 1),
			y: 600 - (by * (i + 1)) / 10,
			type: "move" as const,
		})),
		{ at: 600, y: 600 - by, type: "up" },
	];

	it("moves its crop down the frame first, without scrolling the page (10)", () => {
		const run = replay(pan(120), {
			start: 0,
			predict: false,
			slack: SLACK,
			until: 2000,
		});
		expect(steps(run.refreshes)).toBe(0);
		expect((run.refreshes.at(-1) as Refresh).view).toBe(120);
	});

	it("pans its crop to the frame's bottom on a page at its end, sending no steps (23)", () => {
		const run = replay(pan(300), {
			start: 0,
			end: 0,
			knows: true,
			predict: false,
			slack: SLACK,
			until: 2000,
		});
		expect(steps(run.refreshes)).toBe(0);
		expect((run.refreshes.at(-1) as Refresh).view).toBe(SLACK);
	});

	it("scrolls the page only by what the crop can't cover, and never draws past the frame (10)", () => {
		const run = replay(pan(300), {
			start: 0,
			predict: false,
			slack: SLACK,
			until: 600,
		});
		expect(steps(run.refreshes)).toBe(100);
		for (const refresh of run.refreshes) {
			expect(refresh.view - refresh.real).toBeGreaterThanOrEqual(0);
			expect(refresh.view - refresh.real).toBeLessThanOrEqual(SLACK);
		}
	});
});

describe("the tile cache", () => {
	const tile = (
		top: number,
		tier: "moving" | "sharp",
		epoch = 0,
	): Tile<string> => ({
		picture: `${tier}@${top}`,
		scrollY: top,
		width: 400,
		height: HEIGHT,
		tier,
		epoch,
	});

	it("keeps the moving frames it has seen, newest last, up to a cap", () => {
		let tiles: Tile<string>[] = [tile(0, "sharp")];
		for (let top = 50; top <= 1000; top += 50)
			tiles = keepTile(tiles, tile(top, "moving"));
		expect(tiles.length).toBeLessThanOrEqual(12);
		expect(tiles.at(-1)?.scrollY).toBe(1000);
		expect(tiles.map((t) => t.scrollY)).toEqual(
			[...tiles.map((t) => t.scrollY)].sort((a, b) => a - b),
		);
	});

	it("starts afresh on a sharp still or a new layout", () => {
		const moving = [tile(0, "moving"), tile(50, "moving")];
		expect(keepTile(moving, tile(60, "sharp"))).toEqual([tile(60, "sharp")]);
		expect(keepTile(moving, tile(0, "moving", 1))).toEqual([
			tile(0, "moving", 1),
		]);
	});
});
