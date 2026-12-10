import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	backgroundInert,
	exemptFromBackgroundInert,
	registerOpenSurface,
} from "../../../src/lib/frontend/components/ui/actions/use-background-inert.svelte.js";

// The action driven straight from the DOM, without a Svelte host.
const handles: { destroy(): void }[] = [];
const track = <T extends { destroy(): void }>(handle: T): T => {
	handles.push(handle);
	return handle;
};
const byId = (id: string) => {
	const element = document.getElementById(id);
	if (!element) throw new Error(`#${id} is missing`);
	return element;
};
const hidden = (id: string) =>
	byId(id).hasAttribute("inert") &&
	byId(id).getAttribute("aria-hidden") === "true";
const hiddenIds = () =>
	Array.from(document.body.querySelectorAll("[id]"))
		.map((element) => element.id)
		.filter(hidden);

beforeEach(() => {
	document.body.innerHTML = `
		<div id="a"><p id="a1"></p><p id="a2"></p></div>
		<div id="b">
			<span id="b1"></span>
			<section id="modal"><button id="inside"></button><i id="inside2"></i></section>
		</div>`;
});

afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.destroy();
	document.body.innerHTML = "";
});

describe("backgroundInert driven directly", () => {
	it("hides each sibling on the path to body, and nothing on the path itself", () => {
		const boundary = track(backgroundInert(byId("modal")));
		expect(hiddenIds()).toEqual(["a", "b1"]);
		boundary.destroy();
		expect(hiddenIds()).toEqual([]);
		expect(byId("a").hasAttribute("aria-hidden")).toBe(false);
	});

	it("waits for update when created disabled, and ignores repeated toggles", () => {
		const boundary = track(backgroundInert(byId("modal"), false));
		expect(hiddenIds()).toEqual([]);
		boundary.update();
		boundary.update(true);
		expect(hiddenIds()).toEqual(["a", "b1"]);
		boundary.update(false);
		expect(hiddenIds()).toEqual([]);
		boundary.update(false);
		boundary.destroy();
		expect(hiddenIds()).toEqual([]);
	});

	it("restores prior inert, aria-hidden and inert-property values", () => {
		byId("a").setAttribute("aria-hidden", "false");
		byId("b1").setAttribute("inert", "custom");
		byId("b1").inert = false;
		const boundary = track(backgroundInert(byId("modal")));
		expect(byId("b1").getAttribute("inert")).toBe("");
		expect(byId("b1").inert).toBe(true);
		expect(byId("a").getAttribute("aria-hidden")).toBe("true");
		boundary.destroy();
		expect(byId("a").getAttribute("aria-hidden")).toBe("false");
		expect(byId("a").hasAttribute("inert")).toBe(false);
		expect(byId("b1").getAttribute("inert")).toBe("custom");
		expect(byId("b1").hasAttribute("aria-hidden")).toBe(false);
		expect(byId("b1").inert).toBe(false);
	});

	it("keeps every live boundary visible and resyncs when one closes", () => {
		const modal = track(backgroundInert(byId("modal")));
		const other = track(backgroundInert(byId("a1")));
		// a holds a live boundary and b holds the modal, so neither hides.
		expect(hiddenIds()).toEqual(["a2", "b1"]);
		other.destroy();
		expect(hiddenIds()).toEqual(["a", "b1"]);
		modal.destroy();
		expect(hiddenIds()).toEqual([]);
	});

	it("exempts an overlay registered after the boundary, until it is destroyed", () => {
		track(backgroundInert(byId("modal")));
		const overlay = track(exemptFromBackgroundInert(byId("a1")));
		expect(hiddenIds()).toEqual(["a2", "b1"]);
		overlay.destroy();
		expect(hiddenIds()).toEqual(["a", "b1"]);
	});

	it("does not exempt an overlay registered before the boundary", () => {
		track(exemptFromBackgroundInert(byId("a1")));
		track(backgroundInert(byId("modal")));
		expect(hiddenIds()).toEqual(["a", "b1"]);
	});

	it("leaves the boundary's own content live around an inline overlay", () => {
		track(backgroundInert(byId("modal")));
		track(exemptFromBackgroundInert(byId("inside")));
		expect(hiddenIds()).toEqual(["a", "b1"]);
	});

	it("leaves the page alone when an overlay closes with no boundary open", () => {
		byId("a").setAttribute("inert", "");
		const overlay = exemptFromBackgroundInert(byId("a1"));
		overlay.destroy();
		expect(byId("a").getAttribute("inert")).toBe("");
	});

	it("closes surfaces that opened before the boundary activated, not after or unregistered", () => {
		const before = vi.fn();
		const gone = vi.fn();
		const beforeActivation = vi.fn();
		const after = vi.fn();
		const unregisterBefore = registerOpenSurface(before);
		registerOpenSurface(gone)();
		const boundary = track(backgroundInert(byId("modal"), false));
		const unregisterEarly = registerOpenSurface(beforeActivation);
		boundary.update(true);
		const unregisterAfter = registerOpenSurface(after);
		boundary.update(true);
		expect(before).toHaveBeenCalledOnce();
		expect(beforeActivation).toHaveBeenCalledOnce();
		expect(gone).not.toHaveBeenCalled();
		expect(after).not.toHaveBeenCalled();
		unregisterBefore();
		unregisterEarly();
		unregisterAfter();
	});

	it("hides content added to the page while open, and stops once closed", async () => {
		const boundary = track(backgroundInert(byId("modal")));
		const late = document.createElement("div");
		late.id = "late";
		document.body.append(late);
		await Promise.resolve();
		expect(hidden("late")).toBe(true);
		boundary.destroy();
		expect(hidden("late")).toBe(false);
		const later = document.createElement("div");
		later.id = "later";
		document.body.append(later);
		await Promise.resolve();
		expect(byId("later").hasAttribute("inert")).toBe(false);
	});
});
