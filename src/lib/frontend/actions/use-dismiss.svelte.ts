/**
 * Outside-click / Escape dismissal for surfaces that are NOT built on a Bits
 * primitive. Two consumers remain: InstanceModelPicker and Sidebar.
 * PermissionModeSelector moved onto ui/Menu when its menu became shared.
 *
 * Deliberately here rather than in `components/ui/actions/`, where it used to
 * live. Every consumer is a feature component, so importing it tripped
 * ADR-0003's `private-recipe-import` rule three times over -- and that rule is
 * right: a feature has no business reaching into the design system's internals.
 * What was wrong was the location. This is behaviour, not a style recipe, so it
 * is not part of the design system at all.
 *
 * `use-background-inert` stays in `components/ui/actions/`: its only consumers
 * are the overlay primitives themselves (Modal, Menu, Popover, Tooltip).
 */
export interface DismissOptions {
	/** Fired on a dismiss gesture (outside-click or Escape). */
	onDismiss: () => void;
	/** Escape-to-dismiss. Default true. */
	escape?: boolean;
	/** Outside-click dismiss. Default true. */
	outsideClick?: boolean;
	/** Dismiss on the outside press itself: iOS fires no click for a tap on
	 * plain content such as the transcript. Default false. */
	outsidePress?: boolean;
	/** Extra nodes counted as "inside" (portaled menu, trigger button). */
	ignore?: Array<HTMLElement | (() => HTMLElement | null) | null>;
	/** The dismissing click goes no further, so a tap outside only closes the
	 * surface instead of also activating what it landed on. Default false. */
	consumeClick?: boolean;
	/** When false the action is inert. Default true. */
	enabled?: boolean;
}

/** One mounted surface: what it counts as inside, and the gestures that dismiss it. */
class Dismisser {
	private pointerDownTarget: EventTarget | null = null;

	constructor(
		private readonly node: HTMLElement,
		public options: DismissOptions,
	) {
		activeDismissers.push(this);
	}

	isEnabled(): boolean {
		return this.options.enabled !== false;
	}

	pointerdown(event: PointerEvent): void {
		this.pointerDownTarget = event.target;
		if (this.options.outsidePress && this.clickDismisses(event, false))
			this.options.onDismiss();
	}

	click(event: MouseEvent): void {
		const startedInside = this.beganInside();
		this.pointerDownTarget = null;
		if (!this.clickDismisses(event, startedInside)) return;
		if (this.options.consumeClick) {
			event.preventDefault();
			event.stopImmediatePropagation();
		}
		this.options.onDismiss();
	}

	keydown(event: KeyboardEvent): void {
		if (topmostEnabled()?.node === this.node && this.escapes(event))
			this.options.onDismiss();
	}

	/**
	 * The test is "did this interaction BEGIN inside?", not "did it begin
	 * outside?" — the difference is the case where no pointerdown was recorded
	 * at all, and getting it backwards silently breaks the keyboard.
	 *
	 * A click has no preceding pointerdown when it comes from keyboard
	 * activation (Enter/Space on a focused control) or from a programmatic
	 * `.click()`. Requiring a recorded outside pointerdown would make those
	 * clicks stop dismissing, so tabbing out of an open dropdown and pressing
	 * Enter would leave it hanging open over the action just taken. Only an
	 * interaction we positively saw start inside is suppressed; anything else
	 * dismisses as before.
	 */
	private beganInside(): boolean {
		return (
			this.pointerDownTarget instanceof Node &&
			this.node.contains(this.pointerDownTarget)
		);
	}

	private clickDismisses(event: MouseEvent, startedInside: boolean): boolean {
		return (
			this.isEnabled() &&
			this.options.outsideClick !== false &&
			!startedInside &&
			this.isOutside(event.target)
		);
	}

	private escapes(event: KeyboardEvent): boolean {
		return (
			this.isEnabled() &&
			this.options.escape !== false &&
			event.key === "Escape" &&
			!event.isComposing
		);
	}

	private isOutside(target: EventTarget | null): boolean {
		if (!(target instanceof Node) || this.node.contains(target)) return false;
		return !this.options.ignore?.some((candidate) =>
			resolve(candidate)?.contains(target),
		);
	}
}

function resolve(
	candidate: NonNullable<DismissOptions["ignore"]>[number],
): HTMLElement | null {
	return typeof candidate === "function" ? candidate() : candidate;
}

/** Stack of dismissers in mount order; only the topmost enabled entry handles
 * Escape so stacked surfaces dismiss one per keypress. */
const activeDismissers: Dismisser[] = [];

const topmostEnabled = (): Dismisser | undefined =>
	[...activeDismissers].reverse().find((entry) => entry.isEnabled());

export function dismiss(
	node: HTMLElement,
	options: DismissOptions,
): {
	update(options: DismissOptions): void;
	destroy(): void;
} {
	const dismisser = new Dismisser(node, options);
	const handlePointerdown = (event: PointerEvent) =>
		dismisser.pointerdown(event);
	const handleClick = (event: MouseEvent) => dismisser.click(event);
	const handleKeydown = (event: KeyboardEvent) => dismisser.keydown(event);

	document.addEventListener("pointerdown", handlePointerdown, true);
	document.addEventListener("click", handleClick, true);
	document.addEventListener("keydown", handleKeydown);

	return {
		update(nextOptions: DismissOptions) {
			dismisser.options = nextOptions;
		},
		destroy() {
			const stackIndex = activeDismissers.lastIndexOf(dismisser);
			if (stackIndex !== -1) activeDismissers.splice(stackIndex, 1);
			document.removeEventListener("pointerdown", handlePointerdown, true);
			document.removeEventListener("click", handleClick, true);
			document.removeEventListener("keydown", handleKeydown);
		},
	};
}
