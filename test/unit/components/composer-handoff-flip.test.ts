// prepareHandoff measures the composer's controls on both sides of the
// keyboard's flip; composer-handoff.test.ts pins the plan it plays. Ways the
// measuring goes wrong:
//
// 1. It measures after the flip, so nothing moves, or plays before the flip renders.
// 2. An interrupted handoff jumps: its controls are measured after its
//    animations are cancelled, or other animations are cancelled with it.
// 3. A bud is read on the wrong side: opening must read the closed composer
//    before the flip, closing after it.
// 4. Reduced motion still glides.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	prepareHandoff,
	type Rect,
} from "../../../src/lib/frontend/utils/composer-handoff.js";

const OPENING = "cubic-bezier(0.32, 0.72, 0, 1)";
const slot = (x: number, y: number): Rect => ({ x, y, width: 44, height: 44 });

let root: HTMLElement;
const boxes = new Map<Element, Rect>();
const control = (selector: string) =>
	root.querySelector(selector) as HTMLElement & {
		animate: ReturnType<typeof vi.fn>;
	};
const attach = () => control("#attach-btn");
const effort = () => control('[data-testid="variant-badge"]');
const send = () => control("#send");
const at = (element: Element, rect: Rect) => boxes.set(element, rect);
const parked = (element: HTMLElement, hidden: boolean) => {
	element.style.visibility = hidden ? "hidden" : "";
};
const firstFrame = (element: ReturnType<typeof control>) =>
	element.animate.mock.calls[0]?.[0][0];

beforeEach(() => {
	document.body.innerHTML = `<form><button id="attach-btn"></button><span data-testid="variant-badge"></span><button id="send"></button></form>`;
	root = document.querySelector("form") as HTMLElement;
	for (const element of root.querySelectorAll<HTMLElement>("*")) {
		element.getBoundingClientRect = () => boxes.get(element) as DOMRect;
		element.animate = vi.fn();
	}
	at(attach(), slot(396, 591));
	at(effort(), slot(396, 543));
	at(send(), slot(396, 447));
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("prepareHandoff", () => {
	it("measures before the flip, and glides only once the flip has rendered", () => {
		const play = prepareHandoff(root, true);
		at(attach(), slot(8, 700));
		at(send(), slot(340, 700));
		expect(attach().animate).not.toHaveBeenCalled();
		play();
		expect(attach().animate).toHaveBeenCalledWith(
			[{ transform: "translate(388px, -109px)" }, { transform: "none" }],
			expect.objectContaining({ easing: OPENING, id: "duo-handoff" }),
		);
		expect(firstFrame(send())).toEqual({
			transform: "translate(56px, -253px)",
		});
	});

	it("starts an interrupted handoff from where its controls are mid-flight", () => {
		const ours = {
			id: "duo-handoff",
			cancel: vi.fn(() => at(attach(), slot(396, 591))),
		};
		const theirs = { id: "fade", cancel: vi.fn() };
		root.getAnimations = (options) =>
			(options?.subtree ? [ours, theirs] : []) as unknown as Animation[];
		at(attach(), slot(200, 650));
		const play = prepareHandoff(root, true);
		expect(ours.cancel).toHaveBeenCalledOnce();
		expect(theirs.cancel).not.toHaveBeenCalled();
		at(attach(), slot(8, 700));
		play();
		expect(firstFrame(attach())).toEqual({
			transform: "translate(192px, -50px)",
		});
	});

	it("buds a control out of the Model sheet when it was parked there before opening", () => {
		parked(effort(), true);
		const play = prepareHandoff(root, true);
		parked(effort(), false);
		at(effort(), slot(120, 700));
		play();
		expect(firstFrame(effort())).toEqual({
			offset: 0,
			transform: "translate(276px, -157px) scale(0.6)",
			opacity: 0,
		});
		expect(firstFrame(attach())).not.toHaveProperty("opacity");
	});

	it("folds a control back into the Model sheet when it is parked there after closing", () => {
		at(effort(), slot(120, 700));
		const play = prepareHandoff(root, false);
		parked(effort(), true);
		at(effort(), slot(396, 543));
		play();
		expect(firstFrame(effort())).toEqual({
			offset: 0,
			transform: "translate(-276px, 157px)",
			opacity: 1,
			visibility: "visible",
		});
		expect(firstFrame(attach())).not.toHaveProperty("visibility");
	});

	it("crossfades under reduced motion", () => {
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: query === "(prefers-reduced-motion: reduce)",
		}));
		const play = prepareHandoff(root, true);
		at(attach(), slot(8, 700));
		play();
		expect(attach().animate.mock.calls[0]?.[1]).toMatchObject({
			duration: 150,
		});
	});
});
