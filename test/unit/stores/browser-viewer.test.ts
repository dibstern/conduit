// @vitest-environment jsdom
// How the stream client could fail its socket:
// - two copies in flight both resolving with the first reply, so the second's text is lost,
//   or a copy never sent taking the reply of one that was;
// - redialing a tab the server says is gone (4404), forever, once a second, or leaving a copy waiting on it;
// - giving up on a socket that merely dropped, so the stream never comes back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BrowserViewer,
	REDIAL_MS,
} from "../../../src/lib/frontend/stores/browser-tabs.svelte.js";

class FakeSocket {
	static readonly OPEN = 1;
	static readonly dialed: FakeSocket[] = [];
	readyState = 0;
	readonly sent: unknown[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	onclose: ((event: { code: number }) => void) | null = null;
	constructor() {
		FakeSocket.dialed.push(this);
	}
	send(data: string): void {
		this.sent.push(JSON.parse(data));
	}
	close(): void {}
	open(): void {
		this.readyState = FakeSocket.OPEN;
		this.onopen?.();
	}
	reply(message: object): void {
		this.onmessage?.({ data: JSON.stringify(message) });
	}
	drop(code: number): void {
		this.readyState = 3;
		this.onclose?.({ code });
	}
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("WebSocket", FakeSocket);
	FakeSocket.dialed.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("a stream viewer", () => {
	it("answers each copy with its own reply, in order", async () => {
		const viewer = new BrowserViewer("tab");
		const socket = FakeSocket.dialed[0];
		socket?.open();
		const first = viewer.copy();
		const second = viewer.copy();
		socket?.reply({ _tag: "copied", text: "one" });
		socket?.reply({ _tag: "copied", text: "two" });
		await expect(Promise.all([first, second])).resolves.toEqual(["one", "two"]);
		viewer.close();
	});

	it("refuses a copy it can't send, so the next reply answers the copy that was", async () => {
		const viewer = new BrowserViewer("tab");
		const unsent = viewer.copy();
		const socket = FakeSocket.dialed[0];
		socket?.open();
		const sent = viewer.copy();
		socket?.reply({ _tag: "copied", text: "selected" });
		await expect(unsent).rejects.toThrow();
		await expect(sent).resolves.toBe("selected");
		viewer.close();
	});

	it("stops redialing once its tab is gone, but redials a dropped socket", async () => {
		const viewer = new BrowserViewer("tab");
		FakeSocket.dialed[0]?.drop(1006);
		expect(viewer.connection).toBe("reconnecting");
		vi.advanceTimersByTime(REDIAL_MS);
		expect(FakeSocket.dialed).toHaveLength(2);
		FakeSocket.dialed[1]?.open();
		const copy = viewer.copy();
		FakeSocket.dialed[1]?.drop(4404);
		await expect(copy).rejects.toThrow();
		vi.advanceTimersByTime(REDIAL_MS * 5);
		expect(FakeSocket.dialed).toHaveLength(2);
		expect(viewer.connection).toBe("gone");
		viewer.close();
	});
});
