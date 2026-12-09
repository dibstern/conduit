// clickOnLift and suppressFollowupClick through their interface: pointer events
// on a fresh document, and the trusted mousedown and click a browser sends
// after a touch. Failure modes, written before the code:
//  1. A still, short touch lift on a control does not click it, or clicks it twice.
//  2. A mouse, a pen, or a second finger clicks on lift.
//  3. A lift clicks something that is not a control, or a control outside the node.
//  4. A press that slid 10px or more, or lifted 700ms or later, still clicks.
//  5. A control that handled its own lift (prevented its default) is clicked again.
//  6. Another pointer's move or lift ends or completes the press.
//  7. The browser's own trusted mousedown and click after the lift get through,
//     or the drop outlives 600ms, the first click, a new press or a key press.
//  8. An untrusted (script) click is dropped.
//  9. A mouse or non-primary pointer, or a target outside any document, arms
//     the drop.
// 10. Detaching leaves the lift listeners behind.
// 11. A document gets its click guard twice.

import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vitest";
import {
	clickOnLift,
	suppressFollowupClick,
} from "../../../src/lib/frontend/actions/click-on-lift.js";

let doc: Document;
let node: HTMLElement;
let control: HTMLButtonElement;
let addListener: MockInstance<Document["addEventListener"]>;
let detach: (() => void) | undefined;

const pointer = (type: string, init: PointerEventInit = {}) =>
	new PointerEvent(type, {
		bubbles: true,
		cancelable: true,
		pointerId: 1,
		isPrimary: true,
		pointerType: "touch",
		clientX: 10,
		clientY: 10,
		...init,
	});

function send<E extends Event>(target: EventTarget, event: E): E {
	target.dispatchEvent(event);
	return event;
}

/** The listener the click guard put on the document for `type`. */
function guard(type: string): (event: MouseEvent) => void {
	const call = addListener.mock.calls.find(
		([kind, , capture]) => kind === type && capture === true,
	);
	if (!call) throw new Error(`No ${type} guard`);
	return call[1] as (event: MouseEvent) => void;
}

/** A browser-made event, which a test cannot dispatch for real. */
function trusted(type: string, timeStamp: number, isTrusted = true) {
	const event = {
		type,
		isTrusted,
		timeStamp,
		preventDefault: vi.fn(),
		stopImmediatePropagation: vi.fn(),
	};
	guard(type)(event as unknown as MouseEvent);
	return event.preventDefault.mock.calls.length > 0;
}

/** Presses `target`, waits `ms`, then lifts at `lift`. */
function tap(
	target: EventTarget = control,
	{ ms = 100, lift = {} }: { ms?: number; lift?: PointerEventInit } = {},
) {
	send(target, pointer("pointerdown"));
	vi.advanceTimersByTime(ms);
	return send(target, pointer("pointerup", lift));
}

beforeEach(() => {
	vi.useFakeTimers();
	doc = document.implementation.createHTMLDocument("");
	addListener = vi.spyOn(doc, "addEventListener");
	node = doc.createElement("header");
	control = doc.createElement("button");
	control.append(doc.createElement("span"));
	node.append(control);
	doc.body.append(node);
	detach = clickOnLift(node);
});

afterEach(() => {
	detach?.();
	detach = undefined;
	vi.useRealTimers();
});

describe("clickOnLift", () => {
	it("clicks the control once when a still touch lifts within 700ms (1)", () => {
		const clicked = vi.fn();
		control.addEventListener("click", clicked);
		tap(control.firstChild ?? control, { ms: 699, lift: { clientX: 19 } });
		expect(clicked).toHaveBeenCalledOnce();
	});

	it.each([
		{ name: "a mouse", init: { pointerType: "mouse" } },
		{ name: "a pen", init: { pointerType: "pen" } },
		{ name: "a second finger", init: { isPrimary: false } },
	])("leaves $name alone (2)", ({ init }) => {
		const clicked = vi.fn();
		control.addEventListener("click", clicked);
		send(control, pointer("pointerdown", init));
		send(control, pointer("pointerup", init));
		expect(clicked).not.toHaveBeenCalled();
	});

	it.each([
		{ selector: "a[href]", make: () => link("/x") },
		{ selector: "[role=button]", make: () => role("button") },
	])("clicks a $selector control (1, 3)", ({ make }) => {
		const target = make();
		const clicked = vi.fn();
		target.addEventListener("click", clicked);
		tap(target);
		expect(clicked).toHaveBeenCalledOnce();
	});

	it("ignores a lift on no control, on a link without href, or on a control outside the node (3)", () => {
		const clicked = vi.fn();
		doc.addEventListener("click", clicked);
		const plain = doc.createElement("span");
		node.append(plain);
		tap(plain);
		tap(link());
		const outside = doc.createElement("button");
		doc.body.append(outside);
		tap(outside);
		// A text node is not an Element.
		const text = doc.createTextNode("hi");
		node.append(text);
		tap(text);
		expect(clicked).not.toHaveBeenCalled();
	});

	it("does not click once the press slides 10px, or lifts 10px away (4)", () => {
		const clicked = vi.fn();
		control.addEventListener("click", clicked);
		send(control, pointer("pointerdown"));
		send(doc, pointer("pointermove", { clientX: 15 }));
		send(doc, pointer("pointermove", { clientX: 20 }));
		send(control, pointer("pointerup"));
		tap(control, { lift: { clientY: 20 } });
		expect(clicked).not.toHaveBeenCalled();
	});

	it("does not click a lift at 700ms (4)", () => {
		const clicked = vi.fn();
		control.addEventListener("click", clicked);
		tap(control, { ms: 700 });
		expect(clicked).not.toHaveBeenCalled();
	});

	it("does not click a control that handled its own lift (5)", () => {
		const clicked = vi.fn();
		control.addEventListener("click", clicked);
		control.addEventListener("pointerup", (event) => event.preventDefault());
		tap();
		expect(clicked).not.toHaveBeenCalled();
	});

	it("ignores another pointer's move and lift (6)", () => {
		const clicked = vi.fn();
		control.addEventListener("click", clicked);
		send(control, pointer("pointerdown"));
		send(doc, pointer("pointermove", { pointerId: 2, clientX: 90 }));
		send(control, pointer("pointerup", { pointerId: 2 }));
		expect(clicked).not.toHaveBeenCalled();
		send(control, pointer("pointerup"));
		expect(clicked).toHaveBeenCalledOnce();
	});

	it("drops the browser's trusted mousedown and click for 600ms after the lift (7)", () => {
		const lift = tap();
		expect(trusted("mousedown", lift.timeStamp + 600)).toBe(true);
		expect(trusted("mousedown", lift.timeStamp + 601)).toBe(false);
		expect(trusted("click", lift.timeStamp + 601)).toBe(false);
		expect(trusted("click", lift.timeStamp + 600)).toBe(true);
		// The first click ends the drop.
		expect(trusted("click", lift.timeStamp + 600)).toBe(false);
		expect(trusted("mousedown", lift.timeStamp + 600)).toBe(false);
	});

	it.each([
		{ name: "press", start: () => send(doc, new Event("pointerdown")) },
		{ name: "key", start: () => send(doc, new Event("keydown")) },
	])("keeps the click of a new $name (7)", ({ start }) => {
		const lift = tap();
		start();
		expect(trusted("click", lift.timeStamp)).toBe(false);
	});

	it("never drops an untrusted click (8)", () => {
		const lift = tap();
		expect(trusted("click", lift.timeStamp, false)).toBe(false);
		expect(trusted("click", lift.timeStamp)).toBe(true);
	});

	it("stops listening once detached (10)", () => {
		const clicked = vi.fn();
		control.addEventListener("click", clicked);
		detach?.();
		detach = undefined;
		tap();
		expect(clicked).not.toHaveBeenCalled();
	});

	it("guards each document once (11)", () => {
		const again = clickOnLift(node);
		again();
		const guards = addListener.mock.calls.filter(([type]) => type === "click");
		expect(guards).toHaveLength(1);
	});
});

describe("suppressFollowupClick", () => {
	it("arms the drop for a primary touch on a node (7)", () => {
		const event = send(control, pointer("pointerup"));
		suppressFollowupClick(event);
		expect(trusted("click", event.timeStamp + 600)).toBe(true);
	});

	it.each([
		{ name: "a mouse", init: { pointerType: "mouse" } },
		{ name: "a second finger", init: { isPrimary: false } },
	])("does not arm for $name (9)", ({ init }) => {
		const event = send(control, pointer("pointerup", init));
		suppressFollowupClick(event);
		expect(trusted("click", event.timeStamp)).toBe(false);
	});

	it("does not arm for a target that is not a node (9)", () => {
		const event = send(new EventTarget(), pointer("pointerup"));
		suppressFollowupClick(event);
		expect(trusted("click", event.timeStamp)).toBe(false);
	});
});

function link(href?: string) {
	const element = doc.createElement("a");
	if (href) element.href = href;
	node.append(element);
	return element;
}

function role(value: string) {
	const element = doc.createElement("div");
	element.setAttribute("role", value);
	node.append(element);
	return element;
}
