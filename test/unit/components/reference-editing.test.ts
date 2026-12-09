import { tick } from "svelte";
import { describe, expect, it } from "vitest";
import {
	encodeReference,
	projectReferences,
	serializeReferences,
} from "../../../src/lib/composer-references.js";
import { referenceEditing } from "../../../src/lib/frontend/components/input/reference-editing.js";

const excerpt =
	"The badge explains the shift. Keep every character of this excerpt.";
const token = encodeReference({ kind: "recap-excerpt", text: excerpt });

function composer(initial: string) {
	let draft = initial;
	let context = "first-session";
	const element = document.createElement("textarea");
	element.value = projectReferences(draft).text;
	const editor = referenceEditing({
		read: () => draft,
		write: (next) => {
			draft = next;
		},
		context: () => context,
		element: () => element,
		changed: () => {},
	});
	return {
		editor,
		element,
		read: () => draft,
		restore(next: string, session = context) {
			draft = next;
			context = session;
			element.value = projectReferences(next).text;
		},
		edit(inputType: string, text = "") {
			editor.beforeInput(
				new InputEvent("beforeinput", { inputType, cancelable: true }),
			);
			element.setRangeText(
				text,
				element.selectionStart,
				element.selectionEnd,
				"end",
			);
			editor.input(element.value);
		},
		key(key: string, modifiers: KeyboardEventInit = { metaKey: true }) {
			return editor.keydown(
				new KeyboardEvent("keydown", { key, cancelable: true, ...modifiers }),
			);
		},
	};
}

// Failure modes: label-only undo, lost replacement payloads, stale redo, identical
// labels with different payloads, history crossing a session/sync boundary, and
// an input path that ignores the widened selection and leaves label remnants.
describe("encoded composer undo history", () => {
	it("removes the whole chip when the edit ignores the widened selection", () => {
		const draft = `Before ${token} after`;
		const input = composer(draft);
		const span = projectReferences(draft).references[0];
		if (!span) throw new Error("Reference fixture is missing");
		input.element.setSelectionRange(span.displayEnd, span.displayEnd);
		input.editor.beforeInput(
			new InputEvent("beforeinput", {
				inputType: "deleteContentBackward",
				cancelable: true,
			}),
		);
		// Delete one character at the original caret, not the widened range.
		input.element.setRangeText("", span.displayEnd - 1, span.displayEnd);
		input.editor.input(input.element.value);
		expect(input.read()).toBe("Before  after");
		expect(input.element.value).toBe("Before  after");
	});

	it("restores the complete reference after Backspace and Cmd+Z, including redo", () => {
		const draft = `Before ${token} after`;
		const input = composer(draft);
		const span = projectReferences(draft).references[0];
		if (!span) throw new Error("Reference fixture is missing");
		const end = span.displayEnd;
		input.element.setSelectionRange(end, end);
		input.edit("deleteContentBackward");
		expect(input.read()).toBe("Before  after");
		expect(input.key("z")).toBe(true);
		expect(input.read()).toBe(draft);
		expect(serializeReferences(input.read())).toBe(
			`Re recap: "${excerpt}"\n\nBefore after`,
		);
		expect(input.element.selectionStart).toBe(end);
		input.key("z", { metaKey: true, shiftKey: true });
		expect(input.read()).toBe("Before  after");
		input.key("z");
		expect(input.read()).toBe(draft);
	});

	it("undoes and redoes a selection replacement without reconstructing its label", () => {
		const draft = `Before ${token} after`;
		const input = composer(draft);
		const span = projectReferences(draft).references[0];
		if (!span) throw new Error("Reference fixture is missing");
		input.element.setSelectionRange(span.displayStart + 2, span.displayEnd - 2);
		input.editor.select();
		input.edit("insertText", "replacement");
		expect(input.read()).toBe("Before replacement after");
		input.key("z", { ctrlKey: true });
		expect(input.read()).toBe(draft);
		expect(input.element.selectionStart).toBe(span.displayStart);
		expect(input.element.selectionEnd).toBe(span.displayEnd);
		input.key("y", { ctrlKey: true });
		expect(input.read()).toBe("Before replacement after");
	});

	it("undoes chip insertion and removal, retaining distinct payloads behind identical labels", () => {
		const input = composer("");
		input.editor.insert({ kind: "recap-excerpt", text: `${excerpt} First.` });
		input.editor.insert({ kind: "recap-excerpt", text: `${excerpt} Second.` });
		const draft = input.read();
		input.editor.remove(0);
		input.key("z");
		expect(input.read()).toBe(draft);
		input.key("z");
		expect(
			projectReferences(input.read()).references.map(
				(span) => span.reference.text,
			),
		).toEqual([`${excerpt} First.`]);
		input.key("z");
		expect(input.read()).toBe("");
	});

	it("handles native history input and discards redo after a new edit", () => {
		const input = composer(token);
		input.element.setSelectionRange(
			input.element.value.length,
			input.element.value.length,
		);
		input.edit("deleteContentBackward");
		const undo = new InputEvent("beforeinput", {
			inputType: "historyUndo",
			cancelable: true,
		});
		input.editor.beforeInput(undo);
		expect(undo.defaultPrevented).toBe(true);
		expect(input.read()).toBe(token);
		input.edit("insertText", " new text");
		input.key("z", { metaKey: true, shiftKey: true });
		expect(input.read()).toBe(`${token} new text`);
	});

	it("does not resurrect another session or overwrite a synchronized draft", () => {
		const input = composer(token);
		input.editor.remove(0);
		input.restore("", "second-session");
		input.key("z");
		expect(input.read()).toBe("");
		input.editor.insert({ kind: "recap-excerpt", text: "Local" });
		input.restore(`${token} remote text`);
		input.key("z");
		expect(input.read()).toBe(`${token} remote text`);
	});

	it("corrects noncancelable native history input even after history was reset", () => {
		const input = composer(token);
		input.editor.remove(0);
		const undo = new InputEvent("beforeinput", { inputType: "historyUndo" });
		input.editor.beforeInput(undo);
		input.element.value = projectReferences(token).text;
		input.editor.input(input.element.value);
		expect(input.read()).toBe(token);
		input.restore("", "second-session");
		input.editor.beforeInput(undo);
		input.element.value = projectReferences(token).text;
		input.editor.input(input.element.value);
		expect(input.read()).toBe("");
		expect(input.element.value).toBe("");
	});
});

function chip(draft: string) {
	const span = projectReferences(draft).references[0];
	if (!span) throw new Error("Reference fixture is missing");
	return span;
}

// Failure modes: a caret or selection lands inside a chip's label; arrows step
// into a label instead of over it; a modified or unrelated key is swallowed;
// typing splits into per-character undo steps or merges across words; an
// inserted chip touches its neighbours or loses the caret; a stale focus lands
// after the draft moved on; a missing textarea throws.
describe("chip-aware selection and keys", () => {
	const draft = `Before ${token} after`;

	it("snaps a caret inside a chip to its nearer edge", () => {
		const input = composer(draft);
		const span = chip(draft);
		input.element.setSelectionRange(
			span.displayStart + 1,
			span.displayStart + 1,
		);
		input.editor.select();
		expect(input.element.selectionStart).toBe(span.displayStart);
		input.element.setSelectionRange(span.displayEnd - 1, span.displayEnd - 1);
		input.editor.select();
		expect(input.element.selectionEnd).toBe(span.displayEnd);
	});

	it("widens a selection that ends inside a chip and leaves plain ones alone", () => {
		const input = composer(draft);
		const span = chip(draft);
		input.element.setSelectionRange(1, span.displayStart + 3);
		input.editor.select();
		expect([input.element.selectionStart, input.element.selectionEnd]).toEqual([
			1,
			span.displayEnd,
		]);
		input.element.setSelectionRange(1, 3);
		input.editor.select();
		expect([input.element.selectionStart, input.element.selectionEnd]).toEqual([
			1, 3,
		]);
		expect(input.editor.selection()).toEqual({ start: 1, end: 3 });
	});

	it("reports a selection over a chip in persisted offsets", () => {
		const input = composer(draft);
		const span = chip(draft);
		input.element.setSelectionRange(span.displayStart, span.displayEnd);
		expect(input.editor.selection()).toEqual({
			start: span.start,
			end: span.end,
		});
	});

	it("steps the caret over a chip with plain arrows", () => {
		const input = composer(draft);
		const span = chip(draft);
		input.element.setSelectionRange(span.displayEnd, span.displayEnd);
		expect(input.key("ArrowLeft", {})).toBe(true);
		expect(input.element.selectionStart).toBe(span.displayStart);
		expect(input.key("ArrowRight", {})).toBe(true);
		expect(input.element.selectionEnd).toBe(span.displayEnd);
		expect(input.element.selectionStart).toBe(span.displayEnd);
	});

	it("extends a selection over a chip with Shift and arrows, both ways", () => {
		const input = composer(draft);
		const span = chip(draft);
		input.element.setSelectionRange(span.displayEnd, span.displayEnd);
		input.key("ArrowLeft", { shiftKey: true });
		expect([
			input.element.selectionStart,
			input.element.selectionEnd,
			input.element.selectionDirection,
		]).toEqual([span.displayStart, span.displayEnd, "backward"]);
		input.key("ArrowRight", { shiftKey: true });
		expect([input.element.selectionStart, input.element.selectionEnd]).toEqual([
			span.displayEnd,
			span.displayEnd,
		]);
		input.element.setSelectionRange(
			span.displayStart - 2,
			span.displayStart,
			"forward",
		);
		input.key("ArrowRight", { shiftKey: true });
		expect([
			input.element.selectionStart,
			input.element.selectionEnd,
			input.element.selectionDirection,
		]).toEqual([span.displayStart - 2, span.displayEnd, "forward"]);
	});

	it("leaves arrows away from a chip, modified arrows and other keys to the browser", () => {
		const input = composer(draft);
		const span = chip(draft);
		input.element.setSelectionRange(1, 1);
		expect(input.key("ArrowLeft", {})).toBe(false);
		input.element.setSelectionRange(span.displayEnd, span.displayEnd);
		expect(input.key("ArrowLeft", { altKey: true })).toBe(false);
		expect(input.key("ArrowLeft", { metaKey: true })).toBe(false);
		expect(input.key("ArrowLeft", { isComposing: true })).toBe(false);
		expect(input.key("a", {})).toBe(false);
		expect(input.key("z", { metaKey: true, altKey: true })).toBe(false);
		expect(input.element.selectionStart).toBe(span.displayEnd);
	});

	it("leaves undo to the browser until a chip is involved", () => {
		const input = composer("plain");
		input.element.setSelectionRange(5, 5);
		input.edit("insertText", "!");
		expect(input.read()).toBe("plain!");
		expect(input.key("z")).toBe(false);
		const undo = new InputEvent("beforeinput", {
			inputType: "historyUndo",
			cancelable: true,
		});
		input.editor.beforeInput(undo);
		expect(undo.defaultPrevented).toBe(false);
		expect(input.read()).toBe("plain!");
	});

	it("does nothing without a textarea", () => {
		const editor = referenceEditing({
			read: () => draft,
			write: () => {
				throw new Error("No edit expected");
			},
			context: () => "session",
			element: () => undefined,
			changed: () => {},
		});
		editor.select();
		editor.beforeInput(
			new InputEvent("beforeinput", { inputType: "insertText", data: "x" }),
		);
		expect(
			editor.keydown(new KeyboardEvent("keydown", { key: "z", metaKey: true })),
		).toBe(false);
		expect(editor.selection()).toEqual({ start: 0, end: 0 });
	});
});

describe("chip-aware edits", () => {
	it("deletes a whole chip forward from its start", () => {
		const draft = `Before ${token} after`;
		const input = composer(draft);
		const span = chip(draft);
		input.element.setSelectionRange(span.displayStart, span.displayStart);
		input.edit("deleteContentForward");
		expect(input.read()).toBe("Before  after");
	});

	it("pastes over a chip with the clipboard text", () => {
		const draft = `Before ${token} after`;
		const input = composer(draft);
		const span = chip(draft);
		input.element.setSelectionRange(span.displayStart, span.displayEnd);
		// jsdom has no DataTransfer; the editor only reads its plain text.
		const paste = new InputEvent("beforeinput", {
			inputType: "insertFromPaste",
			cancelable: true,
		});
		Object.defineProperty(paste, "dataTransfer", {
			value: {
				getData: (type: string) => (type === "text/plain" ? "pasted" : ""),
			},
		});
		input.editor.beforeInput(paste);
		input.element.setRangeText("pasted", span.displayStart, span.displayEnd);
		input.editor.input(input.element.value);
		expect(input.read()).toBe("Before pasted after");
	});

	it("keeps a word typed after a chip as one undo step, and a new word as the next", () => {
		const input = composer(`${token} `);
		const end = input.element.value.length;
		input.element.setSelectionRange(end, end);
		const type = (data: string) => {
			input.editor.beforeInput(
				new InputEvent("beforeinput", {
					inputType: "insertText",
					data,
					cancelable: true,
				}),
			);
			input.element.setRangeText(
				data,
				input.element.selectionStart,
				input.element.selectionEnd,
				"end",
			);
			input.editor.input(input.element.value);
		};
		for (const char of "ab c") type(char);
		expect(input.read()).toBe(`${token} ab c`);
		input.key("z");
		expect(input.read()).toBe(`${token} ab `);
		input.key("z");
		expect(input.read()).toBe(`${token} `);
		expect(input.key("z")).toBe(true);
		expect(input.read()).toBe(`${token} `);
	});

	it("ignores the binding echo of the current draft", () => {
		let changes = 0;
		const draft = `Before ${token}`;
		const editor = referenceEditing({
			read: () => draft,
			write: () => {
				throw new Error("No edit expected");
			},
			context: () => "session",
			element: () => undefined,
			changed: () => changes++,
		});
		editor.input(projectReferences(draft).text);
		expect(changes).toBe(0);
	});

	it("spaces an inserted chip from its neighbours and puts the caret after it", () => {
		const reference = { kind: "recap-excerpt", text: "Inserted" } as const;
		const encoded = encodeReference(reference);
		const input = composer("hello world");
		input.element.setSelectionRange(5, 5);
		input.editor.insert(reference);
		expect(input.read()).toBe(`hello ${encoded} world`);
		const span = chip(input.read());
		expect(input.element.selectionStart).toBe(span.displayEnd + 1);
		const tight = composer("ab");
		tight.element.setSelectionRange(1, 1);
		tight.editor.insert(reference);
		expect(tight.read()).toBe(`a ${encoded} b`);
		expect(tight.element.selectionStart).toBe(
			chip(tight.read()).displayEnd + 1,
		);
	});

	it("removes a chip with its spacing, or alone when it was not spaced", () => {
		const spaced = composer(`a ${token} b`);
		spaced.editor.remove(2);
		expect(spaced.read()).toBe("a b");
		const tight = composer(`a${token} b`);
		tight.editor.remove(1);
		expect(tight.read()).toBe("a b");
		tight.editor.remove(1);
		expect(tight.read()).toBe("a b");
	});

	it("focuses a raw draft offset once the draft settles, and not after it moved on", async () => {
		const draft = `Before ${token} after`;
		const input = composer(draft);
		document.body.append(input.element);
		const span = chip(draft);
		input.editor.focusRaw(span.end + 1);
		expect(input.element.selectionStart).toBe(span.displayEnd + 1);
		await tick();
		expect(document.activeElement).toBe(input.element);
		input.element.blur();
		input.editor.focusRaw(0);
		input.restore("moved on");
		await tick();
		expect(document.activeElement).not.toBe(input.element);
		input.element.remove();
	});
});
