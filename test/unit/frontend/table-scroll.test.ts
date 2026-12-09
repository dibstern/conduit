// @vitest-environment jsdom
// Pins the table scroll shadows: which edge shows a shadow, when they update,
// and that destroy stops every listener and observer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTableScrollShadows } from "../../../src/lib/frontend/utils/table-scroll.js";

const TABLE = `<div class="table-scroll-container">
	<div class="table-scroll"></div>
	<div class="table-shadow table-shadow-left"></div>
	<div class="table-shadow table-shadow-right"></div>
</div>`;

const observers: {
	callback: () => void;
	observed: Element[];
	disconnected: boolean;
}[] = [];

class FakeResizeObserver {
	readonly entry: (typeof observers)[number];
	constructor(callback: () => void) {
		this.entry = { callback, observed: [], disconnected: false };
		observers.push(this.entry);
	}
	observe(target: Element) {
		this.entry.observed.push(target);
	}
	disconnect() {
		this.entry.disconnected = true;
	}
}

const root = (html: string) => {
	const element = document.createElement("div");
	element.innerHTML = html;
	return element;
};

const parts = (container: HTMLElement) => {
	const get = (selector: string) =>
		container.querySelector<HTMLElement>(selector) as HTMLElement;
	return {
		scroll: get(".table-scroll"),
		left: get(".table-shadow-left"),
		right: get(".table-shadow-right"),
	};
};

const layout = (
	scroll: HTMLElement,
	scrollLeft: number,
	clientWidth: number,
	scrollWidth: number,
) => {
	scroll.scrollLeft = scrollLeft;
	Object.defineProperty(scroll, "clientWidth", {
		value: clientWidth,
		configurable: true,
	});
	Object.defineProperty(scroll, "scrollWidth", {
		value: scrollWidth,
		configurable: true,
	});
};

const shadows = (container: HTMLElement) => {
	const { left, right } = parts(container);
	return {
		left: left.classList.contains("visible"),
		right: right.classList.contains("visible"),
	};
};

let frames: FrameRequestCallback[] = [];

beforeEach(() => {
	frames = [];
	observers.length = 0;
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
		frames.push(callback),
	);
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("initTableScrollShadows", () => {
	it("shows a shadow on each edge with hidden content, after the first frame", () => {
		const container = root(TABLE);
		const { scroll } = parts(container);
		layout(scroll, 0, 100, 300);
		initTableScrollShadows(container);
		expect(shadows(container)).toEqual({ left: false, right: false });

		for (const frame of frames) frame(0);
		expect(shadows(container)).toEqual({ left: false, right: true });

		layout(scroll, 100, 100, 300);
		scroll.dispatchEvent(new Event("scroll"));
		expect(shadows(container)).toEqual({ left: true, right: true });

		layout(scroll, 200, 100, 300);
		scroll.dispatchEvent(new Event("scroll"));
		expect(shadows(container)).toEqual({ left: true, right: false });
	});

	it("shows no shadow when the table fits", () => {
		const container = root(TABLE);
		layout(parts(container).scroll, 1, 100, 101);
		initTableScrollShadows(container);
		for (const frame of frames) frame(0);
		expect(shadows(container)).toEqual({ left: false, right: false });
	});

	it("re-checks the shadows when the table resizes", () => {
		const container = root(TABLE);
		const { scroll } = parts(container);
		initTableScrollShadows(container);
		expect(observers.map(({ observed }) => observed)).toEqual([[scroll]]);

		layout(scroll, 0, 100, 300);
		observers[0]?.callback();
		expect(shadows(container)).toEqual({ left: false, right: true });
	});

	it("still tracks scrolling where ResizeObserver is missing", () => {
		vi.stubGlobal("ResizeObserver", undefined);
		const container = root(TABLE);
		const { scroll } = parts(container);
		const { destroy } = initTableScrollShadows(container);

		layout(scroll, 50, 100, 300);
		scroll.dispatchEvent(new Event("scroll"));
		expect(shadows(container)).toEqual({ left: true, right: true });
		expect(destroy).not.toThrow();
	});

	it("skips incomplete containers and ones already wired", () => {
		const incomplete = `<div class="table-scroll-container"><div class="table-scroll"></div></div>`;
		const container = root(TABLE + incomplete);
		initTableScrollShadows(container);
		initTableScrollShadows(container);
		expect(observers).toHaveLength(1);
		expect(frames).toHaveLength(1);
		expect(parts(container).scroll.dataset["shadowsInit"]).toBe("1");
	});

	it("stops listening on destroy", () => {
		const container = root(TABLE + TABLE);
		const { destroy } = initTableScrollShadows(container);
		const first = container.firstElementChild as HTMLElement;
		const { scroll } = parts(first);
		destroy();
		expect(observers.map(({ disconnected }) => disconnected)).toEqual([
			true,
			true,
		]);

		layout(scroll, 50, 100, 300);
		scroll.dispatchEvent(new Event("scroll"));
		expect(shadows(first)).toEqual({ left: false, right: false });
		destroy();
	});
});
