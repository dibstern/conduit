export type HoldOptions = {
	onHold?: ((event?: PointerEvent) => void) | undefined;
	onPress?: ((event: PointerEvent) => void) | undefined;
	onMove?: ((event: PointerEvent) => void) | undefined;
	onRelease?: ((event: PointerEvent) => void) | undefined;
	onCancel?: (() => void) | undefined;
	/** Follow a held pointer, capturing it and blocking scroll until release. */
	followPointer?: boolean | undefined;
	keyboard?: boolean | undefined;
	ms?: number | undefined;
};

/** A hold opens options without also activating the following tap. */
export function hold(node: HTMLElement, params: HoldOptions) {
	const gesture = new HoldGesture(node, params);
	const restoreSelection = suppressSelection(node);
	const detach = gesture.attach();
	return {
		update(next: HoldOptions) {
			gesture.update(next);
		},
		destroy() {
			gesture.cancel();
			detach();
			restoreSelection();
		},
	};
}

/** Turns off the callout and text selection a long press raises, returning what restores them. */
function suppressSelection(node: HTMLElement): () => void {
	const styles = [
		"-webkit-touch-callout",
		"-webkit-user-select",
		"user-select",
	].map((property) => ({
		property,
		value: node.style.getPropertyValue(property),
		priority: node.style.getPropertyPriority(property),
	}));
	for (const { property } of styles) node.style.setProperty(property, "none");
	return () => {
		for (const { property, value, priority } of styles) {
			if (value) node.style.setProperty(property, value, priority);
			else node.style.removeProperty(property);
		}
	};
}

const isMenuKey = (event: KeyboardEvent) =>
	event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");

class HoldGesture {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private pointerId: number | undefined;
	private startX = 0;
	private startY = 0;
	private pointerType = "";
	private swallowClick = false;
	private held = false;
	private stopFollowingTouch = () => {};

	constructor(
		private readonly node: HTMLElement,
		private options: HoldOptions,
	) {}

	/** Listens for the gesture, returning what stops listening. */
	attach(): () => void {
		const node = this.node;
		const document = node.ownerDocument;
		const view = document.defaultView;
		const pointerdown = (event: PointerEvent) => this.pointerdown(event);
		const resetClick = () => this.resetClick();
		const pointermove = (event: PointerEvent) => this.pointermove(event);
		const pointerend = (event: PointerEvent) => this.pointerend(event);
		const pointercancel = (event: PointerEvent) => this.pointercancel(event);
		const lostpointercapture = (event: PointerEvent) =>
			this.lostpointercapture(event);
		const scroll = () => this.scroll();
		const touchstart = (event: TouchEvent) => this.touchstart(event);
		const click = (event: MouseEvent) => this.click(event);
		const touchend = (event: TouchEvent) => this.touchend(event);
		const contextmenu = (event: MouseEvent) => this.contextmenu(event);
		const keydown = (event: KeyboardEvent) => this.keydown(event);

		node.addEventListener("pointerdown", pointerdown);
		document.addEventListener("pointerdown", resetClick, true);
		document.addEventListener("keydown", resetClick, true);
		document.addEventListener("pointermove", pointermove, true);
		document.addEventListener("pointerup", pointerend, true);
		document.addEventListener("pointercancel", pointercancel, true);
		node.addEventListener("lostpointercapture", lostpointercapture);
		document.addEventListener("scroll", scroll, true);
		view?.addEventListener("blur", scroll);
		document.addEventListener("touchstart", touchstart, {
			capture: true,
			passive: true,
		});
		this.stopFollowingTouch = this.followTouch();
		// Capture runs before Svelte's delegated click handlers.
		document.addEventListener("click", click, true);
		node.addEventListener("touchend", touchend, { passive: false });
		node.addEventListener("contextmenu", contextmenu);
		node.addEventListener("keydown", keydown);

		return () => {
			node.removeEventListener("pointerdown", pointerdown);
			document.removeEventListener("pointerdown", resetClick, true);
			document.removeEventListener("keydown", resetClick, true);
			document.removeEventListener("pointermove", pointermove, true);
			document.removeEventListener("pointerup", pointerend, true);
			document.removeEventListener("pointercancel", pointercancel, true);
			node.removeEventListener("lostpointercapture", lostpointercapture);
			document.removeEventListener("scroll", scroll, true);
			view?.removeEventListener("blur", scroll);
			document.removeEventListener("touchstart", touchstart, true);
			this.stopFollowingTouch();
			document.removeEventListener("click", click, true);
			node.removeEventListener("touchend", touchend);
			node.removeEventListener("contextmenu", contextmenu);
			node.removeEventListener("keydown", keydown);
		};
	}

	update(next: HoldOptions): void {
		this.cancel();
		this.stopFollowingTouch();
		this.options = next;
		this.stopFollowingTouch = this.followTouch();
	}

	cancel(): void {
		if (this.pointerId === undefined) return;
		this.clear();
		this.options.onCancel?.();
	}

	// Touches keep targeting the element they started on, so a trigger-scoped
	// listener sees the whole slide without making page scroll wait on it. It only
	// prevents scroll after the hold has fired, and stops the sheet's drag below.
	private followTouch(): () => void {
		if (!this.options.followPointer) return () => {};
		const touchmove = (event: TouchEvent) => this.touchmove(event);
		this.node.addEventListener("touchmove", touchmove, { passive: false });
		return () => this.node.removeEventListener("touchmove", touchmove);
	}

	private clear(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		const captured = this.pointerId;
		this.pointerId = undefined;
		this.held = false;
		if (captured !== undefined && this.node.hasPointerCapture?.(captured))
			this.node.releasePointerCapture(captured);
	}

	private pointerdown(event: PointerEvent): void {
		if (event.button !== 0 || !event.isPrimary || this.pointerId !== undefined)
			return;
		this.swallowClick = false;
		this.pointerType = event.pointerType;
		if (!this.options.onHold) return;
		this.pointerId = event.pointerId;
		this.startX = event.clientX;
		this.startY = event.clientY;
		this.options.onPress?.(event);
		this.timer = setTimeout(() => this.fire(event), this.options.ms ?? 450);
	}

	private fire(event: PointerEvent): void {
		this.timer = undefined;
		this.held = true;
		this.swallowClick = true;
		if (this.options.followPointer) this.capture(event.pointerId);
		this.options.onHold?.(event);
	}

	private capture(pointerId: number): void {
		// Document listeners still track the pointer if capture is unavailable.
		try {
			this.node.setPointerCapture?.(pointerId);
		} catch {
			/* pointer ended */
		}
	}

	private pointermove(event: PointerEvent): void {
		if (event.pointerId !== this.pointerId) return;
		if (this.held) {
			this.options.onMove?.(event);
		} else if (
			Math.hypot(event.clientX - this.startX, event.clientY - this.startY) > 8
		) {
			this.cancel();
		}
	}

	private pointerend(event: PointerEvent): void {
		if (event.pointerId !== this.pointerId) return;
		const wasHeld = this.held;
		if (wasHeld && this.options.followPointer) {
			event.preventDefault();
			event.stopPropagation();
		}
		this.clear();
		if (wasHeld) this.release(event);
		else this.options.onCancel?.();
	}

	private release(event: PointerEvent): void {
		// The callback may click the picked library item. Only swallow the
		// browser's subsequent compatibility click, not that selection.
		this.swallowClick = false;
		this.options.onRelease?.(event);
		this.swallowClick = true;
	}

	private pointercancel(event: PointerEvent): void {
		if (event.pointerId !== this.pointerId) return;
		this.swallowClick = true;
		this.cancel();
	}

	// Bubbles from a child that held the touch's implicit capture before ours.
	private lostpointercapture(event: PointerEvent): void {
		if (event.target === this.node) this.pointercancel(event);
	}

	private scroll(): void {
		if (this.pointerId === undefined) return;
		this.swallowClick = true;
		this.cancel();
	}

	private touchmove(event: TouchEvent): void {
		if (!this.held || !this.options.followPointer) return;
		event.preventDefault();
		event.stopPropagation();
	}

	private touchstart(event: TouchEvent): void {
		if (event.touches.length > 1) this.scroll();
	}

	private click(event: MouseEvent): void {
		if (!this.swallowClick) return;
		this.swallowClick = false;
		event.preventDefault();
		event.stopImmediatePropagation();
	}

	private contextmenu(event: MouseEvent): void {
		const type =
			event instanceof PointerEvent && event.pointerType
				? event.pointerType
				: this.pointerType;
		if (type === "touch") event.preventDefault();
	}

	private keydown(event: KeyboardEvent): void {
		// A fresh keyboard activation must not inherit a pointer's unused click.
		this.swallowClick = false;
		if (
			!this.options.onHold ||
			this.options.keyboard === false ||
			!isMenuKey(event)
		)
			return;
		event.preventDefault();
		if (event.repeat) return;
		this.cancel();
		this.options.onHold();
	}

	private resetClick(): void {
		this.swallowClick = false;
	}

	// After a hold, also cancel the emulated mousedown: its default focus would
	// pull focus back from whatever onHold opened. No click follows, so stop swallowing.
	private touchend(event: TouchEvent): void {
		if (!this.swallowClick || !event.cancelable) return;
		event.preventDefault();
		this.swallowClick = false;
	}
}
