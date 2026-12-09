// A floating layer sits under the live header, inside that header's column.
// Ways it goes wrong:
//
// 1. It measures against the viewport when an ancestor contains fixed boxes, or the reverse.
// 2. It follows a hidden session bar instead of the list's header.
// 3. It rises above its containing block when the header scrolls off.
// 4. It stops following after a resize, a scroll, or the header changing size,
//    or keeps watching a header that is no longer the live one.
// 5. It keeps following once inactive or destroyed, or starts while inactive.

import type { ActionReturn } from "svelte/action";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { belowHeader } from "../../../src/lib/frontend/actions/drag-to-dismiss.js";

type Box = { top?: number; bottom?: number; left?: number; right?: number };

/** jsdom lays nothing out, so each element reports the box it would have on screen. */
function lay(element: Element, box: Box | null): void {
	const { top = 0, bottom = 0, left = 0, right = 0 } = box ?? {};
	const rect = { top, bottom, left, right } as DOMRect;
	element.getBoundingClientRect = () => rect;
	element.getClientRects = () => (box ? [rect] : []) as unknown as DOMRectList;
}

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const place = () =>
	["top", "left", "right"].map((side) =>
		byId("layer").style.getPropertyValue(`--sheet-${side}`),
	);

let observed: Set<Element>;
let resized: () => void;

beforeEach(() => {
	document.body.innerHTML = `
		<div id="sidebar"><div id="sidebar-header"></div></div>
		<div id="app"><header id="session-bar"></header></div>
		<div id="layer"></div>`;
	Object.defineProperty(document.documentElement, "clientWidth", {
		configurable: true,
		value: 1200,
	});
	lay(byId("sidebar"), { left: 0, right: 300 });
	lay(byId("sidebar-header"), { bottom: 48 });
	lay(byId("app"), { left: 300, right: 1000 });
	lay(byId("session-bar"), { bottom: 56 });
	observed = new Set();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: () => void) {
				resized = callback;
			}
			observe(element: Element) {
				observed.add(element);
			}
			disconnect() {
				observed.clear();
			}
		},
	);
});

let actions: ActionReturn<boolean>[] = [];
afterEach(() => {
	for (const action of actions) action.destroy?.();
	actions = [];
});

function follow(active = true): ActionReturn<boolean> {
	const action = belowHeader(byId("layer"), active) as ActionReturn<boolean>;
	actions.push(action);
	return action;
}

describe("a layer below the header", () => {
	it("sits under the session bar, inside its column, in the viewport", () => {
		follow();
		expect(place()).toEqual(["56px", "300px", "200px"]);
		expect([...observed]).toEqual([byId("session-bar")]);
	});

	it("measures in an ancestor that contains fixed boxes", () => {
		Object.defineProperty(byId("layer"), "offsetParent", {
			value: byId("app"),
		});
		lay(byId("app"), { top: 10, left: 300, right: 1000 });
		follow();
		expect(place()).toEqual(["46px", "0px", "0px"]);
	});

	it("never rises above its containing block", () => {
		lay(byId("session-bar"), { bottom: -20 });
		follow();
		expect(place()[0]).toBe("0px");
	});

	it("sits under the list's header while the session bar is hidden", () => {
		lay(byId("session-bar"), null);
		follow();
		expect(place()).toEqual(["48px", "0px", "900px"]);
	});

	it("spans the header itself when it has no column", () => {
		byId("layer").before(byId("session-bar"));
		lay(byId("session-bar"), { bottom: 56, left: 100, right: 1100 });
		follow();
		expect(place()).toEqual(["56px", "100px", "100px"]);
	});

	it("is left where it is while no header is on screen", () => {
		lay(byId("session-bar"), null);
		lay(byId("sidebar-header"), null);
		follow();
		expect(place()).toEqual(["", "", ""]);
		expect(observed.size).toBe(0);
	});

	it.each([
		["the window resizes", () => window.dispatchEvent(new Event("resize"))],
		["anything scrolls", () => byId("app").dispatchEvent(new Event("scroll"))],
		["the header changes size", () => resized()],
	])("follows the header when %s", (_, change) => {
		follow();
		lay(byId("session-bar"), { bottom: 120 });
		change();
		expect(place()[0]).toBe("120px");
	});

	it("moves to the list's header, and watches it instead, when the session bar goes", () => {
		follow();
		lay(byId("session-bar"), null);
		window.dispatchEvent(new Event("resize"));
		expect(place()).toEqual(["48px", "0px", "900px"]);
		expect([...observed]).toEqual([byId("sidebar-header")]);
	});

	it("starts only once active, and stays put once inactive or destroyed", () => {
		const action = follow(false);
		expect(place()[0]).toBe("");
		action.update?.(true);
		expect(place()[0]).toBe("56px");
		action.update?.(false);
		lay(byId("session-bar"), { bottom: 120 });
		window.dispatchEvent(new Event("resize"));
		expect(place()[0]).toBe("56px");
		expect(observed.size).toBe(0);
		action.update?.(true);
		expect(place()[0]).toBe("120px");
		action.destroy?.();
		lay(byId("session-bar"), { bottom: 200 });
		window.dispatchEvent(new Event("resize"));
		expect(place()[0]).toBe("120px");
		expect(observed.size).toBe(0);
	});
});
