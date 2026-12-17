import type { BrowserFrameHeader } from "../../contracts/browser.js";

/** iOS's normal deceleration: a glide keeps this share of its speed each ms. */
const GLIDE_DECAY = 0.998;
/** Px/ms below which a glide has stopped, and a lift doesn't start one. */
const GLIDE_REST = 0.02;
/** A lift's speed is read from the finger's last this-many ms. */
const LIFT_SPEED_MS = 100;
/**
 * The page not following its steps for this long means it refused them, until a slow page
 * shows it needs longer. Frames say where the page ends, so this only has to catch a scroll
 * lock, and can outwait a loaded machine's frames, which come hundreds of ms apart.
 */
const REFUSED_MS = 1000;
/** Over two patiences and a frame: two refusals before a late frame still teach it. */
const PATIENCE_MAX = 3000;
const EASE_MS = 200;
/** iOS's rubber-band stiffness. */
const BAND = 0.55;
const TILES = 10;

type Sample = { readonly at: number; readonly target: number };
type Gesture =
	| { readonly kind: "idle" }
	| {
			readonly kind: "drag";
			y: number;
			scroll: number;
			lastY: number;
			samples: readonly Sample[];
	  }
	| {
			readonly kind: "glide";
			readonly at: number;
			readonly from: number;
			readonly speed: number;
	  };

const IDLE: Gesture = { kind: "idle" };

const clamp = (value: number, min: number, max: number) =>
	Math.min(max, Math.max(min, value));

/** iOS's rubber band: how far the view goes for a target pulled `over` past an end. */
const stretch = (over: number, height: number) =>
	(1 - 1 / ((over * BAND) / height + 1)) * height;

/** Where the view sits for a target, stretched past either end. */
const band = (target: number, end: number, height: number) =>
	target < 0
		? -stretch(-target, height)
		: target > end
			? end + stretch(target - end, height)
			: target;

/**
 * Moves the streamed page with the finger at once, ahead of the frames that show it, and
 * scrolls the real page to match. Each refresh, `tick` says which page scroll to draw
 * (`view`) and how far to wheel the page (`step`). The view follows the finger's target;
 * steps close the gap between the target and what was already asked, so they never drift.
 *
 * `slack` is how far the view can move down a frame without scrolling the page: 0 for the
 * full view, the hidden part of the frame for the dock. With `predict` off (the dock) the
 * view never leaves the frame being drawn. With it on, the view runs ahead and frames
 * already seen fill the gap, until the page stops following: then the view eases back to
 * the frame and stays with it for the rest of the swipe.
 *
 * Every value is in page pixels, and every time is on the performance.now clock that
 * pointer events and animation frames share.
 */
export class ScrollFollower {
	readonly #predict: boolean;
	#following = false;
	#target = 0;
	#asked = 0;
	#real = 0;
	#slack = 0;
	#height = 0;
	/** How far the page scrolls, once a frame says. */
	#end = Number.POSITIVE_INFINITY;
	#layout = "";
	#movedAt = 0;
	/** The way the last step went. */
	#heading = 0;
	#patience = REFUSED_MS;
	/** What refusals wrote off, until a frame shows whether the page was only slow. */
	#refused: { readonly since: number; readonly by: number } | undefined;
	#gesture: Gesture = IDLE;
	#ease = { by: 0, at: 0 };

	constructor({ predict }: { predict: boolean }) {
		this.#predict = predict;
	}

	/** Whether refreshes still have something to do. */
	get busy(): boolean {
		return (
			this.#gesture.kind !== "idle" ||
			this.#ease.by !== 0 ||
			Math.abs(this.#asked - this.#real) >= 1
		);
	}

	/** A finger lands. True when it stopped a glide: its lift then clicks nothing. */
	press(at: number, y: number): boolean {
		const caught = this.#gesture.kind === "glide";
		if (!this.#following) this.#target = this.#base();
		this.#following = this.#predict;
		this.#gesture = {
			kind: "drag",
			y,
			scroll: this.#target,
			lastY: y,
			samples: [{ at, target: this.#target }],
		};
		return caught;
	}

	move(at: number, y: number): void {
		const drag = this.#gesture;
		if (drag.kind !== "drag") return;
		const target = drag.scroll + drag.y - y;
		drag.lastY = y;
		// Only a view drawn ahead can show the rubber band; otherwise pin the ends.
		this.#target = this.#following ? target : clamp(target, 0, this.#last());
		if (this.#target !== target) this.#regrab();
		drag.samples = [
			...drag.samples.filter((sample) => sample.at >= at - LIFT_SPEED_MS),
			{ at, target: this.#target },
		];
	}

	lift(at: number): void {
		const drag = this.#gesture;
		if (drag.kind !== "drag") return;
		this.#gesture = IDLE;
		const rest = clamp(this.#target, 0, this.#last());
		if (rest !== this.#target) {
			this.#settle(at, () => {
				this.#target = rest;
			});
			return;
		}
		const first = drag.samples.find(
			(sample) => sample.at >= at - LIFT_SPEED_MS,
		);
		const speed =
			first && at > first.at
				? (this.#target - first.target) / (at - first.at)
				: 0;
		if (Math.abs(speed) > GLIDE_REST)
			this.#gesture = { kind: "glide", at, from: this.#target, speed };
	}

	/** A second finger, or the press was cancelled: stop following and ease to the page. */
	cancel(at: number): void {
		this.#gesture = IDLE;
		this.#settle(at, () => {
			this.#following = false;
			this.#hold();
		});
	}

	/** The agent took control: draw the frame as it is. */
	reset(): void {
		this.#gesture = IDLE;
		this.#restart(this.#real);
	}

	/** A frame is now drawn. A new layout or zoom drops the shift at once. */
	seen(
		at: number,
		frame: Pick<
			BrowserFrameHeader,
			"scrollY" | "maxScrollY" | "height" | "epoch" | "zoom"
		>,
		slack = 0,
	): void {
		this.#slack = slack;
		this.#height = frame.height;
		this.#end = frame.maxScrollY ?? Number.POSITIVE_INFINITY;
		const layout = `${frame.epoch}@${frame.zoom}`;
		if (layout !== this.#layout) {
			this.#layout = layout;
			this.#restart(frame.scrollY);
			return;
		}
		if (frame.scrollY === this.#real) return;
		// Nothing asked and no finger: the page scrolled itself, so show it there.
		const unasked =
			this.#gesture.kind === "idle" && Math.abs(this.#asked - this.#real) < 1;
		const moved = frame.scrollY - this.#real;
		this.#real = frame.scrollY;
		this.#movedAt = at;
		if (!this.#unrefuse(at, moved) && unasked) this.#restart(frame.scrollY);
	}

	tick(at: number): { view: number; step: number } {
		this.#glide(at);
		this.#watch(at);
		const wanted = clamp(
			clamp(this.#asked, this.#target - this.#slack, this.#target),
			0,
			this.#end,
		);
		const step = Math.round(wanted - this.#asked);
		this.#asked += step;
		if (step !== 0) this.#heading = Math.sign(step);
		if (at - this.#ease.at >= EASE_MS) this.#ease = { by: 0, at };
		return { view: this.view(at), step };
	}

	#glide(at: number): void {
		const glide = this.#gesture;
		if (glide.kind !== "glide") return;
		const decay = GLIDE_DECAY ** (at - glide.at);
		const last = this.#last();
		this.#target = clamp(
			glide.from + (glide.speed * (1 - decay)) / -Math.log(GLIDE_DECAY),
			0,
			last,
		);
		if (
			this.#target === 0 ||
			this.#target === last ||
			Math.abs(glide.speed) * decay < GLIDE_REST
		)
			this.#gesture = IDLE;
	}

	/** The page has refused when frames stop following its steps: its end, or a lock. */
	#watch(at: number): void {
		if (Math.abs(this.#asked - this.#real) < 1) this.#movedAt = at;
		else if (at - this.#movedAt > this.#patience) this.#refuse(at);
	}

	#refuse(at: number): void {
		const lag = this.#asked - this.#real;
		if (this.#gesture.kind === "glide") this.#gesture = IDLE;
		// Write off only the steps the page didn't follow: the finger's moves since the last
		// refresh were never sent, so they still go.
		this.#settle(at, () => {
			this.#asked = this.#real;
			this.#target -= lag;
			this.#following = false;
			this.#regrab();
		});
		// Only a page left behind its steps can turn out to have been slow; one carried past
		// them (steps from an old layout, or the page's own scroll) has moved for good. The
		// next moving frame answers for every refusal before it, so they add up.
		const prior = this.#refused;
		this.#refused =
			Math.sign(lag) === this.#heading
				? { since: prior?.since ?? this.#movedAt, by: (prior?.by ?? 0) + lag }
				: undefined;
		this.#movedAt = at;
	}

	/**
	 * The first move after a refusal, the way its steps went, says the page was only slow:
	 * wait twice as long from now on, and take back what the refusal wrote off. True when it did.
	 */
	#unrefuse(at: number, moved: number): boolean {
		const refused = this.#refused;
		this.#refused = undefined;
		const waited = at - (refused?.since ?? at);
		if (
			!refused ||
			Math.sign(moved) !== Math.sign(refused.by) ||
			waited > PATIENCE_MAX
		)
			return false;
		this.#patience = Math.min(PATIENCE_MAX, 2 * waited);
		this.#settle(at, () => {
			this.#asked += refused.by;
			this.#target += refused.by;
			this.#following = this.#predict;
			this.#regrab();
		});
		return true;
	}

	/** Changes the target without moving the view; the difference eases away. */
	#settle(at: number, change: () => void): void {
		const view = this.view(at);
		change();
		this.#ease = { by: view - this.#base(), at };
	}

	#restart(scroll: number): void {
		this.#real = this.#asked = this.#target = scroll;
		this.#following = false;
		this.#ease = { by: 0, at: 0 };
		this.#refused = undefined;
		if (this.#gesture.kind === "glide") this.#gesture = IDLE;
		this.#regrab();
	}

	/** Keeps the target where the page was asked to be, so no more steps go. */
	#hold(): void {
		this.#target = clamp(this.#target, this.#asked, this.#asked + this.#slack);
	}

	/** The finger now holds the page at the target. The lift's speed starts over from here. */
	#regrab(): void {
		const drag = this.#gesture;
		if (drag.kind !== "drag") return;
		drag.y = drag.lastY;
		drag.scroll = this.#target;
		drag.samples = [];
	}

	/** The furthest the view goes: the page's end, and the dock's crop below it. */
	#last(): number {
		return this.#end + this.#slack;
	}

	#base(): number {
		return this.#following
			? band(this.#target, this.#last(), this.#height)
			: clamp(this.#target, this.#real, this.#real + this.#slack);
	}

	/** The page scroll to draw now: `tick` sends the steps toward it at the next refresh. */
	view(at: number): number {
		// A refresh's time is its frame's start, which can be older than an ease a frame began.
		const left = 1 - Math.min(1, Math.max(0, (at - this.#ease.at) / EASE_MS));
		return this.#base() + this.#ease.by * left ** 3;
	}
}

/** A frame kept to fill the strips the current one leaves when the view runs ahead. */
export type Tile<T> = Pick<
	BrowserFrameHeader,
	"scrollY" | "width" | "height" | "tier" | "epoch"
> & { readonly picture: T };

/**
 * The tiles to draw, oldest first, once `tile` is drawn: a sharp still or a new layout
 * starts afresh, and moving frames pile up to a cap. The caller closes the ones dropped.
 */
export const keepTile = <T>(
	tiles: readonly Tile<T>[],
	tile: Tile<T>,
): Tile<T>[] =>
	tile.tier === "sharp" || tiles.at(-1)?.epoch !== tile.epoch
		? [tile]
		: [...tiles, tile].slice(-TILES);
