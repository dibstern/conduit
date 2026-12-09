// A finger pulls a sheet toward its edge to put it away. Ways it goes wrong
// without a still frame showing it:
//
// 1. A pull past a quarter of the sheet springs back, or a shorter slow one is put away.
// 2. A quick flick, measured on the last movement, does not put the sheet away.
// 3. A pull away from the edge, or inside content that can still scroll toward
//    it, drags the sheet instead of scrolling; or a wrapper that cannot scroll
//    (overflow hidden, or outside the sheet) blocks the drag.
// 4. A top sheet reads the finger the wrong way round.
// 5. The sheet follows the finger past where it is put away, or above its rest.
// 6. Two fingers, a disabled sheet, or a second pull during the put-away glide drags it.
// 7. A cancelled touch, or disabling mid-drag, leaves the sheet hanging part way.
// 8. Destroying the sheet leaves the dialog's scrim variables, a pending
//    dismissal, or a finger still able to move it.

import type { ActionReturn } from "svelte/action";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dragToDismiss } from "../../../src/lib/frontend/actions/drag-to-dismiss.js";

type Options = Parameters<typeof dragToDismiss>[1];

let dialog: HTMLDialogElement;
let sheet: HTMLElement;
let content: HTMLElement;
let ondismiss: ReturnType<typeof vi.fn<() => void>>;
let onprogress: ReturnType<typeof vi.fn<(p: number, s: boolean) => void>>;

/** jsdom lays nothing out, so each measurement is set by hand. */
const lay = (element: HTMLElement, key: string, value: number) =>
	Object.defineProperty(element, key, { configurable: true, value });

const scrolled = (
	element: HTMLElement,
	overflowY: string,
	scrollTop: number,
) => {
	element.style.overflowY = overflowY;
	lay(element, "scrollTop", scrollTop);
};

function attach(options: Partial<Options> = {}) {
	return dragToDismiss(sheet, {
		ondismiss,
		onprogress,
		...options,
	}) as ActionReturn<Options>;
}

/** jsdom has no Touch, so each event carries the fingers' heights and its own clock. */
function touch(type: string, ys: number[], at: number): Event {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperties(event, {
		touches: { value: ys.map((clientY) => ({ clientY })) },
		timeStamp: { value: at },
	});
	content.dispatchEvent(event);
	return event;
}
const start = (y: number, at = 0) => touch("touchstart", [y], at);
const move = (y: number, at: number) => touch("touchmove", [y], at);
const end = () => touch("touchend", [], 0);

/** A pull from 100px, one movement per `[y, at]`, then the finger lifts. */
function pull(...moves: [number, number][]): void {
	start(100);
	for (const [y, at] of moves) move(y, at);
	end();
}

const raised = () => dialog.style.getPropertyValue("--sheet-raised");

beforeEach(() => {
	vi.useFakeTimers();
	document.body.innerHTML = `<dialog><div id="sheet"><div id="content"></div></div></dialog>`;
	dialog = document.querySelector("dialog") as HTMLDialogElement;
	sheet = document.getElementById("sheet") as HTMLElement;
	content = document.getElementById("content") as HTMLElement;
	lay(sheet, "offsetHeight", 400);
	ondismiss = vi.fn<() => void>();
	onprogress = vi.fn<(p: number, s: boolean) => void>();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("a bottom sheet pulled down", () => {
	it("follows the finger, lifting the scrim off as it goes", () => {
		attach();
		start(100);
		const event = move(150, 100);
		expect(event.defaultPrevented).toBe(true);
		expect(sheet.style.transform).toBe("translateY(50px)");
		expect(sheet.style.transition).toBe(
			"transform 0ms cubic-bezier(0.32, 0.72, 0, 1)",
		);
		expect(raised()).toBe("0.875");
		expect(onprogress).toHaveBeenLastCalledWith(0.125, false);
	});

	it("is put away once its glide ends when released past a quarter of its height", () => {
		attach();
		pull([210, 1000]);
		expect(sheet.style.transform).toBe("translateY(400px)");
		expect(raised()).toBe("0");
		expect(onprogress).toHaveBeenLastCalledWith(1, true);
		vi.advanceTimersByTime(219);
		expect(ondismiss).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(ondismiss).toHaveBeenCalledOnce();
	});

	it.each([
		["short of a quarter", 190],
		["at exactly a quarter", 200],
	])("springs back when released slowly %s", (_, y) => {
		attach();
		pull([y, 1000]);
		expect(sheet.style.transform).toBe("");
		expect(raised()).toBe("1");
		expect(onprogress).toHaveBeenLastCalledWith(0, true);
		vi.runAllTimers();
		expect(ondismiss).not.toHaveBeenCalled();
	});

	it("is put away by a quick flick, however short", () => {
		attach();
		pull([110, 10]);
		vi.runAllTimers();
		expect(ondismiss).toHaveBeenCalledOnce();
	});

	it("springs back from a flick at exactly the flick speed", () => {
		attach();
		pull([110, 20]);
		vi.runAllTimers();
		expect(ondismiss).not.toHaveBeenCalled();
	});

	it.each([
		["slow then quick", true, 1000],
		["quick then slow", false, 10],
	])("judges the flick by the finger's last movement: %s", (_, dismissed, at) => {
		attach();
		pull([150, at], [160, 1010]);
		vi.runAllTimers();
		expect(ondismiss).toHaveBeenCalledTimes(dismissed ? 1 : 0);
	});

	it("keeps the last speed when two movements share a timestamp", () => {
		attach();
		pull([150, 1000], [160, 1000]);
		vi.runAllTimers();
		expect(ondismiss).not.toHaveBeenCalled();
	});

	it("never follows past where it is put away, nor above its rest", () => {
		attach();
		start(100);
		move(900, 100);
		expect(sheet.style.transform).toBe("translateY(400px)");
		expect(onprogress).toHaveBeenLastCalledWith(1, false);
		move(40, 200);
		expect(sheet.style.transform).toBe("");
	});

	it("is put away into whatever it collapses into", () => {
		attach({ dismissOffset: () => 200 });
		start(100);
		move(160, 1000);
		expect(onprogress).toHaveBeenLastCalledWith(0.3, false);
		end();
		expect(sheet.style.transform).toBe("translateY(200px)");
		vi.runAllTimers();
		expect(ondismiss).toHaveBeenCalledOnce();
	});
});

describe("a pull that scrolls instead", () => {
	it("goes away from the edge, and stays a scroll for the rest of the touch", () => {
		attach();
		start(100);
		expect(move(50, 100).defaultPrevented).toBe(false);
		expect(move(300, 200).defaultPrevented).toBe(false);
		end();
		expect(sheet.style.transform).toBe("");
		expect(onprogress).not.toHaveBeenCalled();
	});

	it("waits for a first movement that goes somewhere", () => {
		attach();
		start(100);
		expect(move(100, 100).defaultPrevented).toBe(false);
		expect(move(150, 200).defaultPrevented).toBe(true);
	});

	it("starts inside content scrolled away from the edge", () => {
		scrolled(content, "auto", 10);
		attach();
		start(100);
		expect(move(150, 100).defaultPrevented).toBe(false);
		expect(sheet.style.transform).toBe("");
	});

	it.each([
		["scrolled to the edge", "auto", 0],
		["that cannot scroll", "hidden", 10],
	])("drags content %s", (_, overflowY, scrollTop) => {
		scrolled(content, overflowY, scrollTop);
		attach();
		start(100);
		expect(move(150, 100).defaultPrevented).toBe(true);
	});

	it("ignores a scrolled container outside the sheet", () => {
		scrolled(dialog, "auto", 10);
		attach();
		start(100);
		expect(move(150, 100).defaultPrevented).toBe(true);
	});
});

describe("a top sheet pulled up", () => {
	const scroller = (scrollTop: number) => {
		scrolled(content, "auto", scrollTop);
		lay(content, "clientHeight", 100);
		lay(content, "scrollHeight", 300);
	};

	it("follows the finger up and is put away above", () => {
		attach({ edge: "top" });
		start(500);
		move(390, 1000);
		expect(sheet.style.transform).toBe("translateY(-110px)");
		end();
		expect(sheet.style.transform).toBe("translateY(-400px)");
		vi.runAllTimers();
		expect(ondismiss).toHaveBeenCalledOnce();
	});

	it("scrolls when pulled down", () => {
		attach({ edge: "top" });
		start(100);
		expect(move(150, 100).defaultPrevented).toBe(false);
	});

	it("scrolls content that can still scroll toward its bottom", () => {
		scroller(198);
		attach({ edge: "top" });
		start(500);
		expect(move(450, 100).defaultPrevented).toBe(false);
	});

	it("drags content within a pixel of its bottom", () => {
		scroller(199);
		attach({ edge: "top" });
		start(500);
		expect(move(450, 100).defaultPrevented).toBe(true);
	});
});

describe("a touch the sheet ignores", () => {
	it("uses two fingers", () => {
		attach();
		touch("touchstart", [100, 200], 0);
		expect(touch("touchmove", [150, 250], 100).defaultPrevented).toBe(false);
	});

	it("lands while dismissing is locked", () => {
		attach({ enabled: false });
		start(100);
		expect(move(150, 100).defaultPrevented).toBe(false);
	});

	it("starts during the put-away glide", () => {
		attach();
		pull([300, 1000]);
		start(100);
		expect(move(150, 100).defaultPrevented).toBe(false);
		expect(sheet.style.transform).toBe("translateY(400px)");
	});

	it("lifts without having dragged", () => {
		attach();
		start(100);
		end();
		expect(onprogress).not.toHaveBeenCalled();
	});
});

describe("a drag interrupted", () => {
	it("springs back when the touch is cancelled", () => {
		attach();
		start(100);
		move(300, 1000);
		touch("touchcancel", [], 0);
		expect(sheet.style.transform).toBe("");
		expect(move(350, 1100).defaultPrevented).toBe(false);
		vi.runAllTimers();
		expect(ondismiss).not.toHaveBeenCalled();
	});

	it("leaves the sheet alone when a touch that never dragged is cancelled", () => {
		attach();
		start(100);
		touch("touchcancel", [], 0);
		expect(onprogress).not.toHaveBeenCalled();
	});

	it("springs back and stops following when dismissing is locked mid-drag", () => {
		const action = attach();
		start(100);
		move(300, 1000);
		action.update?.({ ondismiss, onprogress, enabled: false });
		expect(sheet.style.transform).toBe("");
		expect(move(350, 1100).defaultPrevented).toBe(false);
	});

	it("keeps the put-away sheet up when dismissing is locked during the glide", () => {
		const action = attach();
		pull([300, 1000]);
		action.update?.({ ondismiss, onprogress, enabled: false });
		expect(sheet.style.transform).toBe("");
		vi.runAllTimers();
		expect(ondismiss).not.toHaveBeenCalled();
		action.update?.({ ondismiss, onprogress });
		pull([300, 1000]);
		vi.runAllTimers();
		expect(ondismiss).toHaveBeenCalledOnce();
	});

	it("keeps dragging through an update that leaves it unlocked", () => {
		const action = attach();
		const next = vi.fn<() => void>();
		start(100);
		move(200, 1000);
		action.update?.({ ondismiss: next, onprogress, enabled: true });
		expect(sheet.style.transform).toBe("translateY(100px)");
		move(300, 2000);
		end();
		vi.runAllTimers();
		expect(next).toHaveBeenCalledOnce();
		expect(ondismiss).not.toHaveBeenCalled();
	});

	it("calls off a pending put-away and clears the scrim once destroyed", () => {
		const action = attach();
		pull([300, 1000]);
		action.destroy?.();
		expect(raised()).toBe("");
		expect(dialog.style.getPropertyValue("--sheet-transition")).toBe("");
		vi.runAllTimers();
		expect(ondismiss).not.toHaveBeenCalled();
	});

	it.each([
		["at rest", () => {}],
		["mid-drag", () => [start(100), move(150, 100)]],
	])("ignores every finger once destroyed %s", (_, arrange) => {
		const action = attach();
		arrange();
		action.destroy?.();
		const transform = sheet.style.transform;
		const calls = onprogress.mock.calls.length;
		touch("touchcancel", [], 0);
		start(100);
		expect(move(300, 1000).defaultPrevented).toBe(false);
		end();
		vi.runAllTimers();
		expect(sheet.style.transform).toBe(transform);
		expect(raised()).toBe("");
		expect(onprogress).toHaveBeenCalledTimes(calls);
		expect(ondismiss).not.toHaveBeenCalled();
	});
});
