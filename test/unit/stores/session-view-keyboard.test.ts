// @vitest-environment jsdom
// The Duo raises its keyboard exactly while a field that takes typing has
// focus. Ways the store gets that wrong:
//
// 1. A button's focus opens it, or a field's focus does not.
// 2. Moving between fields flickers it closed.
// 3. A field already focused when watching starts is missed.
// 4. Removing the focused field (no focusout) leaves it open.
// 5. The composer's handoff runs after the flip, plays before the flip has
//    rendered, or runs when nothing flipped.
// 6. Unregistering a replaced handoff removes the newer one.
// 7. Teardown leaves it open or still listening.

import { tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	sessionViewState,
	setKeyboardHandoff,
	watchKeyboard,
} from "../../../src/lib/frontend/stores/session-view.svelte.js";

const byId = (id: string) => document.getElementById(id) as HTMLElement;
/** The keyboard as each handoff saw it: open before the flip, after it, and when it played. */
const seen: string[] = [];
const handoff = (name: string) => (open: boolean) => {
	seen.push(`${name} ${open} before ${sessionViewState.keyboardOpen}`);
	return () => seen.push(`${name} plays ${sessionViewState.keyboardOpen}`);
};

let stops: (() => void)[] = [];
const watch = () => {
	const stop = watchKeyboard();
	stops.push(stop);
	return stop;
};

beforeEach(() => {
	document.body.innerHTML = `<input id="field"><textarea id="draft"></textarea><button id="send"></button><input id="readonly" readonly>`;
	seen.length = 0;
});

afterEach(() => {
	for (const stop of stops) stop();
	stops = [];
});

describe("the keyboard", () => {
	it("opens while a field that takes typing has focus", () => {
		watch();
		byId("field").focus();
		expect(sessionViewState.keyboardOpen).toBe(true);
		byId("field").blur();
		expect(sessionViewState.keyboardOpen).toBe(false);
	});

	it.each(["send", "readonly"])("stays closed for focus on #%s", (id) => {
		watch();
		byId(id).focus();
		expect(sessionViewState.keyboardOpen).toBe(false);
	});

	it("stays open moving between fields", () => {
		watch();
		byId("field").focus();
		const stop = setKeyboardHandoff(handoff("composer"));
		byId("draft").focus();
		expect(sessionViewState.keyboardOpen).toBe(true);
		expect(seen).toEqual([]);
		stop();
	});

	it("opens for a field focused before watching starts", () => {
		byId("field").focus();
		watch();
		expect(sessionViewState.keyboardOpen).toBe(true);
	});

	it("closes when the focused field is removed", async () => {
		watch();
		byId("field").focus();
		byId("field").remove();
		await tick();
		expect(sessionViewState.keyboardOpen).toBe(false);
	});

	it("closes and stops listening once torn down", () => {
		const stop = watch();
		byId("field").focus();
		stop();
		expect(sessionViewState.keyboardOpen).toBe(false);
		byId("draft").focus();
		expect(sessionViewState.keyboardOpen).toBe(false);
	});
});

describe("the keyboard handoff", () => {
	it("measures before the flip and plays once it has rendered", async () => {
		const stop = setKeyboardHandoff(handoff("composer"));
		watch();
		byId("field").focus();
		expect(seen).toEqual(["composer true before false"]);
		await tick();
		expect(seen).toEqual(["composer true before false", "composer plays true"]);
		stop();
	});

	it("goes to the newest composer, and its predecessor leaving does not remove it", async () => {
		const first = setKeyboardHandoff(handoff("first"));
		const second = setKeyboardHandoff(handoff("second"));
		first();
		watch();
		byId("field").focus();
		await tick();
		expect(seen).toEqual(["second true before false", "second plays true"]);
		second();
		byId("field").blur();
		await tick();
		expect(seen).toHaveLength(2);
	});
});
