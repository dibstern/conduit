// hold through its interface: the action, the pointer, touch, keyboard and
// click events a browser sends, and the callbacks it fires. Failure modes,
// written before the code:
//  1. A long press leaves the native callout or text selection on, or destroy
//     loses the node's own selection styles.
//  2. A secondary button, a second finger or a non-primary pointer starts a hold.
//  3. A press with no onHold starts a hold.
//  4. The hold fires early, late, or after the press already ended.
//  5. A finger that slides more than 8px before the hold still holds; one that
//     wobbles within 8px is cancelled.
//  6. After the hold, a slide is lost instead of reported, or a lift is
//     reported as a cancel.
//  7. The browser's click after a hold (or a cancelled press) activates the
//     control; or a click the release itself makes is swallowed; or a later
//     deliberate press or key loses its click.
//  8. Pointer events from another pointer move, end or cancel the press.
//  9. Scrolling, window blur or a second finger leave a press running.
// 10. A lost capture bubbling from a child cancels the press.
// 11. A held followPointer press lets the page scroll, or blocks scroll before
//     the hold or without followPointer.
// 12. A touch long press opens the browser's context menu; a mouse's is blocked.
// 13. ContextMenu and Shift+F10 do not open the hold, open it on repeat, or open
//     it when keyboard is off or there is no onHold.
// 14. After a hold, the emulated mousedown is not cancelled, or the next click
//     is still swallowed after it was.
// 15. update keeps a press running under stale options, or keeps the old
//     followPointer.
// 16. destroy leaves listeners or pointer capture behind.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hold } from "../../../src/lib/frontend/actions/hold.js";

type HoldOptions = Parameters<typeof hold>[1];
type HoldAction = ReturnType<typeof hold>;

let node: HTMLElement;
let child: HTMLElement;
let mounted: HoldAction[] = [];

const pointer = (type: string, init: PointerEventInit = {}) =>
	new PointerEvent(type, {
		bubbles: true,
		cancelable: true,
		pointerId: 1,
		isPrimary: true,
		button: 0,
		pointerType: "touch",
		clientX: 10,
		clientY: 10,
		...init,
	});

function send<E extends Event>(target: EventTarget, event: E): E {
	target.dispatchEvent(event);
	return event;
}

const click = (target: EventTarget = node) =>
	send(target, new MouseEvent("click", { bubbles: true, cancelable: true }));

function touch(type: string, touches = 1): TouchEvent {
	const event = new TouchEvent(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "touches", { value: { length: touches } });
	return event;
}

const key = (init: KeyboardEventInit) =>
	new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });

function mount(options: HoldOptions): HoldAction {
	const action = hold(node, options);
	mounted.push(action);
	return action;
}

function callbacks() {
	return {
		onHold: vi.fn(),
		onPress: vi.fn(),
		onMove: vi.fn(),
		onRelease: vi.fn(),
		onCancel: vi.fn(),
	};
}

/** Presses and holds past the default delay. */
function pressAndHold(init: PointerEventInit = {}) {
	send(node, pointer("pointerdown", init));
	vi.advanceTimersByTime(450);
}

beforeEach(() => {
	vi.useFakeTimers();
	node = document.createElement("button");
	child = document.createElement("span");
	node.append(child);
	document.body.append(node);
});

afterEach(() => {
	for (const action of mounted) action.destroy();
	mounted = [];
	node.remove();
	vi.useRealTimers();
});

describe("hold", () => {
	it("turns off native selection until destroyed, then restores the node's own styles (1)", () => {
		node.style.setProperty("user-select", "text", "important");
		const action = hold(node, {});
		expect(node.style.getPropertyValue("user-select")).toBe("none");
		expect(node.style.getPropertyValue("-webkit-user-select")).toBe("none");

		action.destroy();
		expect(node.style.getPropertyValue("user-select")).toBe("text");
		expect(node.style.getPropertyPriority("user-select")).toBe("important");
		expect(node.style.getPropertyValue("-webkit-user-select")).toBe("");
	});

	it("presses, then holds after the delay with the pressing event (4)", () => {
		const on = callbacks();
		mount(on);
		const down = send(node, pointer("pointerdown"));
		expect(on.onPress).toHaveBeenCalledWith(down);

		vi.advanceTimersByTime(449);
		expect(on.onHold).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(on.onHold).toHaveBeenCalledWith(down);
	});

	it("honours a custom delay (4)", () => {
		const on = callbacks();
		mount({ ...on, ms: 100 });
		send(node, pointer("pointerdown"));
		vi.advanceTimersByTime(100);
		expect(on.onHold).toHaveBeenCalledOnce();
	});

	it.each([
		{ name: "a secondary button", init: { button: 2 } },
		{ name: "a non-primary pointer", init: { isPrimary: false } },
	])("ignores $name (2)", ({ init }) => {
		const on = callbacks();
		mount(on);
		send(node, pointer("pointerdown", init));
		vi.advanceTimersByTime(450);
		expect(on.onPress).not.toHaveBeenCalled();
		expect(on.onHold).not.toHaveBeenCalled();
	});

	it("ignores a second pointer while one is pressed (2, 8)", () => {
		const on = callbacks();
		mount(on);
		send(node, pointer("pointerdown"));
		send(node, pointer("pointerdown", { pointerId: 2 }));
		send(document, pointer("pointerup", { pointerId: 2 }));
		send(document, pointer("pointermove", { pointerId: 2, clientX: 99 }));
		send(document, pointer("pointercancel", { pointerId: 2 }));
		expect(on.onPress).toHaveBeenCalledOnce();
		expect(on.onCancel).not.toHaveBeenCalled();
		vi.advanceTimersByTime(450);
		expect(on.onHold).toHaveBeenCalledOnce();
	});

	it("does not press without onHold (3)", () => {
		const onPress = vi.fn();
		const onCancel = vi.fn();
		mount({ onPress, onCancel });
		send(node, pointer("pointerdown"));
		send(document, pointer("pointerup"));
		expect(onPress).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("cancels a press that lifts before the hold, which then never fires (4)", () => {
		const on = callbacks();
		mount(on);
		send(node, pointer("pointerdown"));
		const up = send(document, pointer("pointerup"));
		vi.advanceTimersByTime(450);
		expect(on.onCancel).toHaveBeenCalledOnce();
		expect(on.onHold).not.toHaveBeenCalled();
		expect(up.defaultPrevented).toBe(false);
		expect(click().defaultPrevented).toBe(false);
	});

	it("cancels a press that slides more than 8px, not one within 8px (5)", () => {
		const on = callbacks();
		mount(on);
		send(node, pointer("pointerdown"));
		send(document, pointer("pointermove", { clientX: 18 }));
		expect(on.onCancel).not.toHaveBeenCalled();
		send(document, pointer("pointermove", { clientX: 16, clientY: 16 }));
		expect(on.onCancel).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(450);
		expect(on.onHold).not.toHaveBeenCalled();
		expect(on.onMove).not.toHaveBeenCalled();
	});

	it("reports moves and the release after the hold, then swallows the browser's click once (6, 7)", () => {
		const on = callbacks();
		mount(on);
		pressAndHold();
		const move = send(document, pointer("pointermove", { clientX: 80 }));
		expect(on.onMove).toHaveBeenCalledWith(move);
		expect(on.onCancel).not.toHaveBeenCalled();

		const up = send(document, pointer("pointerup", { clientX: 80 }));
		expect(on.onRelease).toHaveBeenCalledWith(up);
		expect(up.defaultPrevented).toBe(false);
		expect(on.onCancel).not.toHaveBeenCalled();

		const after = vi.fn();
		node.addEventListener("click", after);
		expect(click().defaultPrevented).toBe(true);
		expect(after).not.toHaveBeenCalled();
		expect(click().defaultPrevented).toBe(false);
		expect(after).toHaveBeenCalledOnce();
	});

	it("lets a click the release makes through (7)", () => {
		const clicked = vi.fn();
		const other = document.createElement("button");
		other.addEventListener("click", clicked);
		document.body.append(other);
		mount({ onHold: vi.fn(), onRelease: () => click(other) });
		pressAndHold();
		send(document, pointer("pointerup"));
		expect(clicked).toHaveBeenCalledOnce();
		other.remove();
	});

	it("keeps the click of a fresh press or key after a hold (7)", () => {
		mount({ onHold: vi.fn() });
		pressAndHold();
		send(document, pointer("pointerup"));
		send(document, pointer("pointerdown", { pointerId: 5 }));
		expect(click().defaultPrevented).toBe(false);

		pressAndHold();
		send(document, pointer("pointerup"));
		send(document, key({ key: "Enter" }));
		expect(click().defaultPrevented).toBe(false);
	});

	it("captures the pointer and stops the release from propagating with followPointer (11, 16)", () => {
		const capture = new Set<number>();
		node.setPointerCapture = vi.fn((id: number) => capture.add(id));
		node.hasPointerCapture = (id: number) => capture.has(id);
		node.releasePointerCapture = vi.fn((id: number) => capture.delete(id));
		const on = callbacks();
		mount({ ...on, followPointer: true });
		pressAndHold({ pointerId: 7 });
		expect(node.setPointerCapture).toHaveBeenCalledWith(7);

		const outer = vi.fn();
		document.body.addEventListener("pointerup", outer);
		const up = send(node, pointer("pointerup", { pointerId: 7 }));
		document.body.removeEventListener("pointerup", outer);
		expect(up.defaultPrevented).toBe(true);
		expect(outer).not.toHaveBeenCalled();
		expect(node.releasePointerCapture).toHaveBeenCalledWith(7);
		expect(on.onRelease).toHaveBeenCalledWith(up);
	});

	it("still holds when pointer capture throws or is unavailable (11)", () => {
		node.setPointerCapture = () => {
			throw new Error("pointer ended");
		};
		const on = callbacks();
		mount({ ...on, followPointer: true });
		pressAndHold();
		expect(on.onHold).toHaveBeenCalledOnce();
	});

	it("cancels on pointercancel and swallows the click that follows (7, 8)", () => {
		const on = callbacks();
		mount(on);
		send(node, pointer("pointerdown"));
		send(document, pointer("pointercancel"));
		expect(on.onCancel).toHaveBeenCalledOnce();
		expect(click().defaultPrevented).toBe(true);
		send(document, pointer("pointercancel"));
		expect(on.onCancel).toHaveBeenCalledOnce();
	});

	it("cancels when the node loses capture, but not when a child does (10)", () => {
		const on = callbacks();
		mount(on);
		send(node, pointer("pointerdown"));
		send(child, pointer("lostpointercapture"));
		expect(on.onCancel).not.toHaveBeenCalled();
		send(node, pointer("lostpointercapture"));
		expect(on.onCancel).toHaveBeenCalledOnce();
	});

	it.each([
		{ name: "a scroll", end: () => send(document, new Event("scroll")) },
		{
			name: "window blur",
			end: () => send(document.defaultView ?? window, new Event("blur")),
		},
		{
			name: "a second finger",
			end: () => send(document, touch("touchstart", 2)),
		},
	])("cancels a press on $name and swallows its click (9)", ({ end }) => {
		const on = callbacks();
		mount(on);
		send(node, pointer("pointerdown"));
		end();
		expect(on.onCancel).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(450);
		expect(on.onHold).not.toHaveBeenCalled();
		expect(click().defaultPrevented).toBe(true);
	});

	it("ignores scrolls and single touches with no press (9)", () => {
		const on = callbacks();
		mount(on);
		send(document, new Event("scroll"));
		send(document, touch("touchstart"));
		send(node, pointer("pointerdown"));
		send(document, touch("touchstart"));
		expect(on.onCancel).not.toHaveBeenCalled();
		expect(click().defaultPrevented).toBe(false);
	});

	it("blocks scroll only once a followPointer press has held (11)", () => {
		mount({ onHold: vi.fn(), followPointer: true });
		send(node, pointer("pointerdown"));
		expect(send(node, touch("touchmove")).defaultPrevented).toBe(false);
		vi.advanceTimersByTime(450);
		const outer = vi.fn();
		document.body.addEventListener("touchmove", outer);
		expect(send(node, touch("touchmove")).defaultPrevented).toBe(true);
		document.body.removeEventListener("touchmove", outer);
		expect(outer).not.toHaveBeenCalled();
	});

	it("never blocks scroll without followPointer (11)", () => {
		mount({ onHold: vi.fn() });
		pressAndHold();
		expect(send(node, touch("touchmove")).defaultPrevented).toBe(false);
	});

	it("blocks a touch's context menu but not a mouse's (12)", () => {
		mount({ onHold: vi.fn() });
		const menu = (init?: PointerEventInit) =>
			send(
				node,
				init
					? pointer("contextmenu", init)
					: new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
			);
		expect(menu({ pointerType: "touch" }).defaultPrevented).toBe(true);
		expect(menu({ pointerType: "mouse" }).defaultPrevented).toBe(false);
		// A bare MouseEvent falls back to the last press's pointer type.
		send(node, pointer("pointerdown", { pointerType: "touch" }));
		expect(menu().defaultPrevented).toBe(true);
		send(document, pointer("pointerup"));
		send(node, pointer("pointerdown", { pointerType: "mouse" }));
		expect(menu().defaultPrevented).toBe(false);
		expect(menu({ pointerType: "" }).defaultPrevented).toBe(false);
	});

	it.each([
		{ name: "ContextMenu", init: { key: "ContextMenu" } },
		{ name: "Shift+F10", init: { key: "F10", shiftKey: true } },
	])("opens the hold from $name, cancelling any press (13)", ({ init }) => {
		const on = callbacks();
		mount(on);
		send(node, pointer("pointerdown"));
		const event = send(node, key(init));
		expect(event.defaultPrevented).toBe(true);
		expect(on.onCancel).toHaveBeenCalledOnce();
		expect(on.onHold).toHaveBeenCalledWith();
		vi.advanceTimersByTime(450);
		expect(on.onHold).toHaveBeenCalledOnce();
	});

	it("does not reopen on key repeat (13)", () => {
		const on = callbacks();
		mount(on);
		const event = send(node, key({ key: "ContextMenu", repeat: true }));
		expect(event.defaultPrevented).toBe(true);
		expect(on.onHold).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "F10 alone", options: {}, init: { key: "F10" } },
		{ name: "another key", options: {}, init: { key: "Enter" } },
		{
			name: "keyboard off",
			options: { keyboard: false },
			init: { key: "ContextMenu" },
		},
	])("ignores $name (13)", ({ options, init }) => {
		const onHold = vi.fn();
		mount({ onHold, ...options });
		expect(send(node, key(init)).defaultPrevented).toBe(false);
		expect(onHold).not.toHaveBeenCalled();
	});

	it("ignores the keyboard without onHold (13)", () => {
		mount({});
		expect(send(node, key({ key: "ContextMenu" })).defaultPrevented).toBe(
			false,
		);
	});

	it("clears a swallowed click on a key press (7)", () => {
		mount({ onHold: vi.fn() });
		pressAndHold();
		send(document, pointer("pointerup"));
		send(node, key({ key: "Enter" }));
		expect(click().defaultPrevented).toBe(false);
	});

	it("cancels the emulated mousedown after a hold and stops swallowing (14)", () => {
		mount({ onHold: vi.fn() });
		pressAndHold();
		send(document, pointer("pointerup"));
		const end = send(node, touch("touchend"));
		expect(end.defaultPrevented).toBe(true);
		expect(click().defaultPrevented).toBe(false);
		expect(send(node, touch("touchend")).defaultPrevented).toBe(false);
	});

	it("leaves an uncancelable touchend alone (14)", () => {
		mount({ onHold: vi.fn() });
		pressAndHold();
		send(document, pointer("pointerup"));
		const end = new TouchEvent("touchend", { bubbles: true });
		send(node, end);
		expect(click().defaultPrevented).toBe(true);
	});

	it("update cancels the press and uses the new options (15)", () => {
		const first = callbacks();
		const action = mount(first);
		send(node, pointer("pointerdown"));
		const second = callbacks();
		action.update({ ...second, followPointer: true });
		expect(first.onCancel).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(450);
		expect(first.onHold).not.toHaveBeenCalled();

		pressAndHold();
		expect(second.onHold).toHaveBeenCalledOnce();
		expect(send(node, touch("touchmove")).defaultPrevented).toBe(true);

		action.update({ onHold: vi.fn() });
		pressAndHold();
		expect(send(node, touch("touchmove")).defaultPrevented).toBe(false);
	});

	it("destroy cancels the press and stops listening (16)", () => {
		const on = callbacks();
		const action = hold(node, { ...on, followPointer: true });
		send(node, pointer("pointerdown"));
		action.destroy();
		expect(on.onCancel).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(450);
		send(node, pointer("pointerdown"));
		send(node, key({ key: "ContextMenu" }));
		expect(on.onPress).toHaveBeenCalledOnce();
		expect(on.onHold).not.toHaveBeenCalled();
		expect(send(node, pointer("contextmenu")).defaultPrevented).toBe(false);
		expect(send(node, touch("touchmove")).defaultPrevented).toBe(false);
		expect(send(node, touch("touchend")).defaultPrevented).toBe(false);
		expect(click().defaultPrevented).toBe(false);
	});
});
