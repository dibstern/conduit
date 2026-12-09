// Pins the terminal keys module through its one seam, createTerminalKeys: the
// bytes each on-screen key and held modifier send, the ⌘ commands, the paste
// guard, the notices, and what connect and its teardown wire to a terminal.

import type { Terminal } from "@xterm/xterm";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DEFAULT_TERMINAL_KEYS,
	type TerminalKeysSetting,
} from "../../../src/lib/contracts/terminal-keys.js";
import {
	destroyAll,
	getScrollback,
	handlePtyUpsert,
	switchTab,
} from "../../../src/lib/frontend/stores/terminal.svelte.js";
import {
	createTerminalKeys,
	isTerminalModifier,
	TERMINAL_KEY_LABELS,
	type TerminalKeyPress,
} from "../../../src/lib/frontend/utils/terminal-keys.svelte.js";

const PROMPT = "$ ls -la";

function fakeTerminal({ attached = true } = {}) {
	const onData = new Set<(data: string) => void>();
	const onSelection = new Set<() => void>();
	const element = document.createElement("div");
	const textarea = document.createElement("textarea");
	element.append(textarea);
	document.body.append(element);
	let selection = "";
	const clear = vi.fn();
	const listen = <T>(set: Set<T>, listener: T) => {
		set.add(listener);
		return { dispose: () => set.delete(listener) };
	};
	const terminal = {
		modes: { applicationCursorKeysMode: false, bracketedPasteMode: false },
		options: {} as { macOptionIsMeta?: boolean },
		element: attached ? element : undefined,
		textarea: attached ? textarea : undefined,
		input: (data: string) => {
			for (const listener of onData) listener(data);
		},
		paste: (text: string) => {
			for (const listener of onData) listener(text);
		},
		onData: (listener: (data: string) => void) => listen(onData, listener),
		onSelectionChange: (listener: () => void) => listen(onSelection, listener),
		getSelection: () => selection,
		hasSelection: () => selection !== "",
		focus: vi.fn(() => textarea.focus()),
		clear,
		buffer: {
			active: {
				baseY: 2,
				cursorY: 1,
				cursorX: 4,
				getLine: (y: number) =>
					y === 3
						? {
								translateToString: (
									_trim: boolean,
									start: number,
									end: number,
								) => PROMPT.slice(start, end),
							}
						: undefined,
			},
		},
	};
	return {
		terminal: terminal as unknown as Terminal,
		raw: terminal,
		element,
		textarea,
		select(text: string) {
			selection = text;
			for (const listener of onSelection) listener();
		},
		/** Selection the emulator clears without telling anyone, as a keypress does. */
		dropSelection() {
			selection = "";
		},
	};
}

let settings = $state<TerminalKeysSetting>(DEFAULT_TERMINAL_KEYS);
const clipboard = {
	readText: vi.fn<() => Promise<string>>(),
	writeText: vi.fn<(text: string) => Promise<void>>(),
};

function setup({ ptyId = "pty1", attached = true } = {}) {
	const openFind = vi.fn();
	const keys = createTerminalKeys({ openFind, settings: () => settings });
	const fake = fakeTerminal({ attached });
	const sent: string[] = [];
	handlePtyUpsert({
		_tag: "upsert",
		item: {
			id: ptyId,
			title: "bash",
			command: "bash",
			cwd: "/r",
			status: "running",
			pid: 1,
		},
	});
	const disconnect = keys.connect(ptyId, fake.terminal, (data) =>
		sent.push(data),
	);
	const press = (...presses: TerminalKeyPress[]) => {
		for (const key of presses) keys.press(key);
	};
	const take = () => sent.splice(0);
	return { keys, openFind, ...fake, sent, take, press, disconnect };
}

beforeEach(() => {
	destroyAll();
	settings = DEFAULT_TERMINAL_KEYS;
	clipboard.readText.mockReset();
	clipboard.writeText.mockReset();
	Object.defineProperty(navigator, "clipboard", {
		value: clipboard,
		configurable: true,
	});
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	document.body.replaceChildren();
});

describe("isTerminalModifier", () => {
	it("names the four modifiers only", () => {
		expect(
			["ctrl", "opt", "cmd", "shift", "esc", "keyboard"].filter(
				isTerminalModifier,
			),
		).toEqual(["ctrl", "opt", "cmd", "shift"]);
	});
});

describe("TERMINAL_KEY_LABELS", () => {
	it("names every key", () => {
		expect(TERMINAL_KEY_LABELS.pageUp).toEqual({
			text: "pg up",
			name: "Page up",
		});
		expect(TERMINAL_KEY_LABELS.left.icon).toBe("arrow-left");
	});
});

describe("plain keys", () => {
	it("send the bytes of the physical key", () => {
		const t = setup();
		t.press(
			"esc",
			"tab",
			"return",
			"delete",
			"interrupt",
			"pageUp",
			"pageDown",
		);
		expect(t.take()).toEqual([
			"\x1b",
			"\t",
			"\r",
			"\x7f",
			"\x03",
			"\x1b[5~",
			"\x1b[6~",
		]);
	});

	it("send cursor keys in the program's cursor-key mode", () => {
		const t = setup();
		t.press("up", "down", "right", "left", "home", "end");
		expect(t.take()).toEqual([
			"\x1b[A",
			"\x1b[B",
			"\x1b[C",
			"\x1b[D",
			"\x1b[H",
			"\x1b[F",
		]);
		t.raw.modes.applicationCursorKeysMode = true;
		t.press("up", "home");
		expect(t.take()).toEqual(["\x1bOA", "\x1bOH"]);
	});

	it("do nothing for the empty key or without an active connected tab", () => {
		const t = setup();
		t.press("nothing");
		handlePtyUpsert({
			_tag: "upsert",
			item: {
				id: "pty2",
				title: "bash",
				command: "bash",
				cwd: "/r",
				status: "running",
				pid: 2,
			},
		});
		t.press("esc", "ctrl");
		destroyAll();
		t.press("esc");
		expect(t.take()).toEqual([]);
		expect(t.keys.modifiers.ctrl).toBe("off");
	});
});

describe("modifiers", () => {
	it("wait on one tap, lock on a second, and release on a third", () => {
		const t = setup();
		expect(t.keys.modifiers).toEqual({
			ctrl: "off",
			opt: "off",
			cmd: "off",
			shift: "off",
		});
		t.press("ctrl");
		expect(t.keys.modifiers.ctrl).toBe("waiting");
		t.press("ctrl");
		expect(t.keys.modifiers.ctrl).toBe("locked");
		t.press("ctrl");
		expect(t.keys.modifiers.ctrl).toBe("off");
	});

	it("release on a second tap when locking is off", () => {
		const t = setup();
		settings = { ...DEFAULT_TERMINAL_KEYS, tapTwiceToLock: false };
		t.press("shift", "shift");
		expect(t.keys.modifiers.shift).toBe("off");
	});

	it("are spent by one key while waiting, and kept while locked", () => {
		const t = setup();
		t.press("ctrl");
		t.raw.input("c");
		t.raw.input("c");
		expect(t.take()).toEqual(["\x03", "c"]);
		t.press("ctrl", "ctrl");
		t.raw.input("d");
		t.raw.input("d");
		expect(t.take()).toEqual(["\x04", "\x04"]);
		expect(t.keys.modifiers.ctrl).toBe("locked");
	});

	it("pass input that isn't one key through without spending anything", () => {
		const t = setup();
		t.press("ctrl");
		t.raw.input("ls");
		t.raw.input("\x1b[2~");
		expect(t.take()).toEqual(["ls", "\x1b[2~"]);
		expect(t.keys.modifiers.ctrl).toBe("waiting");
	});

	it("combine with on-screen keys as xterm encodes the physical combination", () => {
		const t = setup();
		const combo = (held: TerminalKeyPress[], key: TerminalKeyPress) => {
			t.press(...held, key);
			return t.take().at(-1);
		};
		expect(combo(["shift"], "tab")).toBe("\x1b[Z");
		expect(combo(["opt"], "tab")).toBe("\x1b\t");
		expect(combo(["opt"], "esc")).toBe("\x1b\x1b");
		expect(combo(["cmd"], "interrupt")).toBe("\x1b\x03");
		expect(combo(["opt"], "return")).toBe("\x1b\r");
		expect(combo(["ctrl"], "delete")).toBe("\b");
		expect(combo(["opt"], "delete")).toBe("\x1b\x7f");
		expect(combo(["shift"], "pageUp")).toBe("\x1b[5;2~");
		expect(combo(["ctrl", "opt"], "pageDown")).toBe("\x1b[6;7~");
		expect(combo(["ctrl"], "up")).toBe("\x1b[1;5A");
		expect(combo(["shift", "opt", "ctrl"], "end")).toBe("\x1b[1;8F");
		t.raw.modes.applicationCursorKeysMode = true;
		expect(combo(["opt"], "left")).toBe("\x1b[1;3D");
	});

	it("combine with typed characters", () => {
		const t = setup();
		const combo = (held: TerminalKeyPress[], char: string) => {
			t.press(...held);
			t.raw.input(char);
			return t.take().at(-1);
		};
		expect(combo(["shift"], "a")).toBe("A");
		expect(combo(["opt"], "b")).toBe("\x1bb");
		expect(combo(["opt", "shift"], "f")).toBe("\x1bF");
		expect(combo(["ctrl"], "a")).toBe("\x01");
		expect(combo(["ctrl"], "Z")).toBe("\x1a");
		expect(combo(["ctrl"], " ")).toBe("\0");
		expect(combo(["ctrl"], "[")).toBe("\x1b");
		expect(combo(["ctrl"], "8")).toBe("\x7f");
		expect(combo(["ctrl"], "?")).toBe("?");
		expect(combo(["ctrl", "opt"], "_")).toBe("\x1b\x1f");
		expect(combo(["cmd"], "x")).toBe("\x1bx");
		expect(combo(["ctrl"], "é")).toBe("é");
	});
});

describe("notices", () => {
	it("name a sent combination that doesn't print, with its hint, then clear", () => {
		const t = setup();
		t.press("ctrl");
		t.raw.input("c");
		expect(t.keys.notice).toEqual({
			kind: "sent",
			combo: "⌃C",
			hint: "interrupt",
			id: 1,
		});
		t.press("shift", "tab");
		expect(t.keys.notice).toEqual({
			kind: "sent",
			combo: "⇧tab",
			hint: "next mode",
			id: 2,
		});
		t.press("cmd", "shift", "opt", "ctrl", "left");
		expect(t.keys.notice).toEqual({
			kind: "sent",
			combo: "⌃⌥⇧⌘←",
			hint: undefined,
			id: 3,
		});
		t.press("ctrl");
		t.raw.input(" ");
		expect(t.keys.notice).toMatchObject({ combo: "⌃space", id: 4 });
		vi.advanceTimersByTime(1699);
		expect(t.keys.notice?.id).toBe(4);
		vi.advanceTimersByTime(1);
		expect(t.keys.notice).toBeNull();
	});

	it("stay quiet for printing combinations and for a held key's repeats", () => {
		const t = setup();
		t.press("shift");
		t.raw.input("a");
		t.press("ctrl", "ctrl");
		t.keys.press("up", true);
		expect(t.take()).toEqual(["A", "\x1b[1;5A"]);
		expect(t.keys.notice).toBeNull();
		t.keys.press("up");
		expect(t.keys.notice).toMatchObject({ combo: "⌃↑" });
	});

	it("restart the timer for a newer notice", () => {
		const t = setup();
		t.press("ctrl");
		t.raw.input("d");
		vi.advanceTimersByTime(1000);
		t.press("ctrl");
		t.raw.input("e");
		vi.advanceTimersByTime(1000);
		expect(t.keys.notice).toMatchObject({ combo: "⌃E", hint: "end of line" });
	});
});

describe("paste", () => {
	it("pastes the clipboard past any held modifier", async () => {
		const t = setup();
		clipboard.readText.mockResolvedValue("echo hi");
		t.press("ctrl", "paste");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.take()).toEqual(["echo hi"]);
		expect(t.keys.modifiers.ctrl).toBe("waiting");
		expect(t.keys.notice).toBeNull();
	});

	it("does nothing for an empty clipboard", async () => {
		const t = setup();
		clipboard.readText.mockResolvedValue("");
		t.press("paste");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.take()).toEqual([]);
	});

	it("says so when the clipboard can't be read", async () => {
		const t = setup();
		clipboard.readText.mockRejectedValue(new Error("denied"));
		t.press("paste");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.keys.notice).toEqual({
			kind: "info",
			text: "Can't read the clipboard here. Paste with the keyboard instead.",
			id: 1,
		});
		vi.advanceTimersByTime(3999);
		expect(t.keys.notice).not.toBeNull();
		vi.advanceTimersByTime(1);
		expect(t.keys.notice).toBeNull();
	});

	it("holds multi-line text for confirmation without bracketed paste", async () => {
		const t = setup();
		clipboard.readText.mockResolvedValue("a\r\nb\rc\n");
		t.press("paste");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.take()).toEqual([]);
		expect(t.keys.pendingPasteLines).toBe(3);
		t.keys.resolvePaste(true);
		expect(t.take()).toEqual(["a\r\nb\rc\n"]);
		expect(t.keys.pendingPasteLines).toBeNull();
		expect(t.raw.focus).toHaveBeenCalledTimes(1);
	});

	it("drops a held paste the user declines, and ignores a stray resolve", async () => {
		const t = setup();
		clipboard.readText.mockResolvedValue("a\nb");
		t.press("paste");
		await vi.advanceTimersByTimeAsync(0);
		t.keys.resolvePaste(false);
		t.keys.resolvePaste(true);
		expect(t.take()).toEqual([]);
		expect(t.raw.focus).toHaveBeenCalledTimes(1);
	});

	it("pastes multi-line text at once, with a notice, when the program brackets it or the guard is off", async () => {
		const t = setup();
		clipboard.readText.mockResolvedValue("a\nb");
		t.raw.modes.bracketedPasteMode = true;
		t.press("paste");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.take()).toEqual(["a\nb"]);
		expect(t.keys.notice).toEqual({ kind: "pasted", lines: 2, id: 1 });

		t.raw.modes.bracketedPasteMode = false;
		settings = { ...DEFAULT_TERMINAL_KEYS, pasteAsOneBlock: false };
		t.press("paste");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.take()).toEqual(["a\nb"]);
		expect(t.keys.pendingPasteLines).toBeNull();
	});

	it("guards the keyboard's own paste the same way", () => {
		const t = setup();
		const paste = (text: string | undefined) => {
			const event = new Event("paste", { cancelable: true, bubbles: true });
			Object.defineProperty(event, "clipboardData", {
				value: text === undefined ? null : { getData: () => text },
			});
			const textareaSaw = vi.fn();
			t.textarea.addEventListener("paste", textareaSaw);
			t.textarea.dispatchEvent(event);
			t.textarea.removeEventListener("paste", textareaSaw);
			return {
				prevented: event.defaultPrevented,
				reachedTextarea: textareaSaw.mock.calls.length > 0,
			};
		};
		expect(paste("one")).toEqual({ prevented: true, reachedTextarea: false });
		expect(t.take()).toEqual(["one"]);
		paste("x\ny");
		expect(t.keys.pendingPasteLines).toBe(2);
		t.keys.resolvePaste(false);
		paste("");
		paste(undefined);
		expect(t.take()).toEqual([]);
		t.disconnect();
		expect(paste("late")).toEqual({ prevented: false, reachedTextarea: true });
	});
});

describe("copy", () => {
	it("copies the live selection", async () => {
		const t = setup();
		t.select("picked");
		clipboard.writeText.mockResolvedValue();
		t.press("copy");
		await vi.advanceTimersByTimeAsync(0);
		expect(clipboard.writeText).toHaveBeenCalledWith("picked");
		expect(t.keys.notice).toMatchObject({
			kind: "info",
			text: "Copied the selection",
		});
	});

	it("says when there is nothing to copy or the clipboard refuses", async () => {
		const t = setup();
		t.press("copy");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.keys.notice).toMatchObject({ text: "Nothing selected" });
		expect(clipboard.writeText).not.toHaveBeenCalled();
		t.select("picked");
		clipboard.writeText.mockRejectedValue(new Error("denied"));
		t.press("copy");
		await vi.advanceTimersByTimeAsync(0);
		expect(t.keys.notice).toMatchObject({
			text: "Can't write to the clipboard here",
		});
	});
});

describe("⌘ commands", () => {
	it("copy the selection kept while ⌘ was held", async () => {
		const t = setup();
		clipboard.writeText.mockResolvedValue();
		t.select("first");
		t.press("cmd");
		t.select("second");
		t.dropSelection();
		t.raw.input("c");
		await vi.advanceTimersByTimeAsync(0);
		expect(clipboard.writeText).toHaveBeenLastCalledWith("second");
		expect(t.take()).toEqual([]);
		expect(t.keys.modifiers.cmd).toBe("off");
	});

	it("keep the held selection when the emulator clears it, and stay locked", async () => {
		const t = setup();
		clipboard.writeText.mockResolvedValue();
		t.select("ignored");
		t.select("before");
		t.press("cmd", "cmd");
		t.select("");
		t.raw.input("c");
		t.raw.input("c");
		await vi.advanceTimersByTimeAsync(0);
		expect(clipboard.writeText.mock.calls).toEqual([["before"], ["before"]]);
		expect(t.keys.modifiers.cmd).toBe("locked");
	});

	it("paste, find and clear", async () => {
		const t = setup();
		clipboard.readText.mockResolvedValue("pasted");
		t.press("cmd");
		t.raw.input("v");
		await vi.advanceTimersByTimeAsync(0);
		t.press("cmd");
		t.raw.input("f");
		expect(t.openFind).toHaveBeenCalledWith(t.terminal);
		t.press("cmd");
		t.raw.input("k");
		expect(t.raw.clear).toHaveBeenCalledTimes(1);
		expect(getScrollback("pty1")).toEqual(["$ ls"]);
		expect(t.take()).toEqual(["pasted"]);
	});

	it("clear to nothing when the prompt line is gone", () => {
		const t = setup();
		t.raw.buffer.active.cursorY = 5;
		t.press("cmd");
		t.raw.input("k");
		expect(getScrollback("pty1")).toEqual([]);
	});

	it("only run for ⌘ alone; other combinations send Meta", () => {
		const t = setup();
		t.press("cmd", "shift");
		t.raw.input("v");
		t.press("cmd");
		t.raw.input("q");
		expect(t.take()).toEqual(["\x1bV", "\x1bq"]);
	});
});

describe("the keyboard toggle", () => {
	it("focuses the input to raise the keyboard and blurs it to lower it", () => {
		const t = setup();
		expect(t.keys.keyboard).toBe(false);
		t.press("keyboard");
		expect(document.activeElement).toBe(t.textarea);
		expect(t.keys.keyboard).toBe(true);
		t.press("keyboard");
		expect(document.activeElement).not.toBe(t.textarea);
		expect(t.keys.keyboard).toBe(false);
	});
});

describe("connect", () => {
	it("uses the default settings when given none", () => {
		const keys = createTerminalKeys({ openFind: vi.fn() });
		const { terminal, raw } = fakeTerminal();
		keys.connect("pty1", terminal, () => undefined);
		expect(raw.options.macOptionIsMeta).toBe(false);
		handlePtyUpsert({
			_tag: "upsert",
			item: {
				id: "pty1",
				title: "bash",
				command: "bash",
				cwd: "/r",
				status: "running",
				pid: 1,
			},
		});
		keys.press("opt");
		keys.press("opt");
		expect(keys.modifiers.opt).toBe("locked");
	});

	it("follows the option-key setting while connected", () => {
		settings = { ...DEFAULT_TERMINAL_KEYS, optionKey: "meta" };
		const t = setup();
		expect(t.raw.options.macOptionIsMeta).toBe(true);
		settings = { ...DEFAULT_TERMINAL_KEYS, optionKey: "characters" };
		flushSync();
		expect(t.raw.options.macOptionIsMeta).toBe(false);
		t.disconnect();
		settings = { ...DEFAULT_TERMINAL_KEYS, optionKey: "meta" };
		flushSync();
		expect(t.raw.options.macOptionIsMeta).toBe(false);
	});

	it("stops sending, tracking selection and focus once disconnected", async () => {
		const t = setup();
		t.textarea.focus();
		expect(t.keys.keyboard).toBe(true);
		t.disconnect();
		expect(t.keys.keyboard).toBe(false);
		t.raw.input("x");
		expect(t.take()).toEqual([]);
		t.textarea.blur();
		t.textarea.focus();
		expect(t.keys.keyboard).toBe(false);
		t.press("esc");
		expect(t.take()).toEqual([]);
	});

	it("keeps the keyboard up when a tab without focus disconnects", () => {
		const t = setup();
		const other = fakeTerminal();
		t.keys.connect("pty2", other.terminal, () => undefined);
		other.textarea.focus();
		expect(t.keys.keyboard).toBe(true);
		t.disconnect();
		expect(t.keys.keyboard).toBe(true);
		other.textarea.blur();
		expect(t.keys.keyboard).toBe(false);
	});

	it("leaves a newer terminal under the same tab connected", () => {
		const t = setup();
		const newer = fakeTerminal();
		const sent: string[] = [];
		t.keys.connect("pty1", newer.terminal, (data) => sent.push(data));
		t.disconnect();
		t.press("esc");
		expect(sent).toEqual(["\x1b"]);
	});

	it("works with a terminal not yet opened in the page", () => {
		const t = setup({ attached: false });
		t.press("keyboard");
		expect(t.raw.focus).toHaveBeenCalledTimes(1);
		t.press("tab");
		expect(t.take()).toEqual(["\t"]);
		t.disconnect();
	});

	it("routes keys to the active tab", () => {
		const first = setup({ ptyId: "a" });
		const second = fakeTerminal();
		const sent: string[] = [];
		first.keys.connect("b", second.terminal, (data) => sent.push(data));
		handlePtyUpsert({
			_tag: "upsert",
			item: {
				id: "b",
				title: "bash",
				command: "bash",
				cwd: "/r",
				status: "running",
				pid: 3,
			},
		});
		first.press("esc");
		switchTab("a");
		first.press("tab");
		expect(sent).toEqual(["\x1b"]);
		expect(first.take()).toEqual(["\t"]);
	});
});
