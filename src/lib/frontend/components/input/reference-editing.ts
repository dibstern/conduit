import { tick } from "svelte";
import {
	displayOffset,
	draftOffset,
	editReferenceDraft,
	encodeReference,
	projectReferences,
	type ReplyReference,
} from "../../../composer-references.js";

interface Options {
	read: () => string;
	write: (draft: string) => void;
	context: () => string;
	element: () => HTMLTextAreaElement | undefined;
	changed: () => void;
}
interface Snapshot {
	draft: string;
	start: number;
	end: number;
	direction: HTMLTextAreaElement["selectionDirection"];
}
interface Range {
	start: number;
	end: number;
}
type PendingEdit = Range & { text?: string | undefined };
type Chip = ReturnType<typeof projectReferences>["references"][number];

/** Native textarea offsets describe short labels; persisted offsets include payloads. */
export function referenceEditing(options: Options) {
	const editor = new ReferenceEditor(options);
	// Each handler is passed on its own, as a Svelte event or binding callback.
	return {
		selection: () => editor.selection(),
		select: () => editor.select(),
		focusRaw: (offset: number) => editor.focusRaw(offset),
		input: (next: string) => editor.input(next),
		insert: (reference: ReplyReference) => editor.insert(reference),
		remove: (start: number) => editor.remove(start),
		beforeInput: (event: InputEvent) => editor.beforeInput(event),
		keydown: (event: KeyboardEvent): boolean => editor.keydown(event),
	};
}

class ReferenceEditor {
	private pendingEdit: PendingEdit | undefined;
	private pendingHistory: -1 | 1 | undefined;
	// Where the last typed word ended: typing on from there extends one undo step.
	private typingAt: number | undefined;
	private typing = false;
	private history: Snapshot[] = [];
	private historyIndex = 0;
	private historyContext: string | undefined;

	constructor(private readonly options: Options) {}

	selection(): Range {
		const el = this.options.element();
		const draft = this.options.read();
		return {
			start: draftOffset(draft, el?.selectionStart ?? 0),
			end: draftOffset(draft, el?.selectionEnd ?? 0, "end"),
		};
	}

	select(): void {
		const el = this.options.element();
		if (!el) return;
		const range = projectReferences(this.options.read()).references.reduce(
			snapToChip,
			{ start: el.selectionStart, end: el.selectionEnd },
		);
		if (range.start !== el.selectionStart || range.end !== el.selectionEnd)
			el.setSelectionRange(range.start, range.end, el.selectionDirection);
	}

	focusRaw(offset: number): void {
		this.focusAt(displayOffset(this.options.read(), offset));
	}

	input(next: string): void {
		const extend = this.typing;
		this.typing = false;
		if (this.pendingHistory !== undefined) {
			this.moveHistory(this.pendingHistory);
			return;
		}
		const draft = this.options.read();
		const view = projectReferences(draft);
		// A binding update after restore/sync is not a new local edit.
		if (next !== view.text)
			this.commitInput(draft, next, view.references.length > 0, extend);
		this.pendingEdit = undefined;
	}

	insert(reference: ReplyReference): void {
		this.pendingEdit = undefined;
		const draft = this.options.read();
		const range = this.selection();
		const before = draft.slice(0, range.start);
		const after = draft.slice(range.end);
		const spaced = after.startsWith(" ");
		// A token is separated from its neighbours by one space, and the caret
		// lands after it, ready to type.
		const token = `${/(^|\s)$/.test(before) ? "" : " "}${encodeReference(reference)}${spaced ? "" : " "}`;
		this.checkpoint();
		this.typingAt = undefined;
		const next = before + token + after;
		this.commit(
			next,
			displayOffset(next, range.start + token.length + (spaced ? 1 : 0)),
		);
	}

	remove(start: number): void {
		this.pendingEdit = undefined;
		const draft = this.options.read();
		const span = projectReferences(draft).references.find(
			(span) => span.start === start,
		);
		if (!span) return;
		this.checkpoint();
		this.typingAt = undefined;
		// Insertion spaced the token out; removing it takes one space along.
		const before = draft.slice(0, span.start);
		const end =
			/(^|\s)$/.test(before) && draft[span.end] === " "
				? span.end + 1
				: span.end;
		this.commit(before + draft.slice(end), span.displayStart);
	}

	beforeInput(event: InputEvent): void {
		const el = this.options.element();
		this.pendingEdit = undefined;
		if (!el) return;
		const direction = historyDirection(event.inputType);
		if (direction !== undefined && this.ownsHistory()) {
			this.historyInput(event, direction);
			return;
		}
		this.pendingHistory = undefined;
		this.checkpoint();
		const collapsed = el.selectionStart === el.selectionEnd;
		this.typing =
			event.inputType === "insertText" &&
			collapsed &&
			el.selectionStart === this.typingAt;
		const range = projectReferences(this.options.read()).references.reduce(
			widenOverChip,
			editedRange(el, event.inputType),
		);
		this.pendingEdit = pendingEditFor(event, collapsed, range);
		this.typingAt = typedWordEnd(event, range.start);
		// Native editing handles the keystroke; history retains the encoded draft.
		if (event.cancelable && widened(el, range))
			el.setSelectionRange(range.start, range.end);
	}

	keydown(event: KeyboardEvent): boolean {
		const el = this.options.element();
		if (!el || event.altKey || event.isComposing) return false;
		if (event.metaKey || event.ctrlKey) return this.historyKey(event);
		return this.arrowKey(el, event);
	}

	private snapshot(): Snapshot {
		const el = this.options.element() ?? {
			selectionStart: 0,
			selectionEnd: 0,
			selectionDirection: "none" as const,
		};
		return {
			draft: this.options.read(),
			start: el.selectionStart,
			end: el.selectionEnd,
			direction: el.selectionDirection,
		};
	}

	/** Restores, remote syncs and session changes begin a new local history. */
	private syncHistory(): void {
		if (
			this.historyContext === this.options.context() &&
			this.history[this.historyIndex]?.draft === this.options.read()
		)
			return;
		this.historyContext = this.options.context();
		this.history = [this.snapshot()];
		this.historyIndex = 0;
	}

	/** The current step remembers the selection the next edit starts from. */
	private checkpoint(): void {
		this.syncHistory();
		this.history[this.historyIndex] = this.snapshot();
	}

	private focusAt(
		start: number,
		end = start,
		direction: HTMLTextAreaElement["selectionDirection"] = "none",
	): void {
		const draft = this.options.read();
		const context = this.options.context();
		const el = this.options.element();
		if (el) {
			const text = projectReferences(draft).text;
			// Assigning the value, even an equal one, drops the native undo stack.
			if (el.value !== text) el.value = text;
			el.setSelectionRange(start, end, direction);
		}
		void tick().then(() => {
			if (this.options.read() !== draft || this.options.context() !== context)
				return;
			const el = this.options.element();
			el?.focus();
			el?.setSelectionRange(start, end, direction);
		});
	}

	private commit(draft: string, caret?: number, extend = false): void {
		this.syncHistory();
		this.options.write(draft);
		if (caret !== undefined) this.focusAt(caret);
		if (!extend) this.historyIndex++;
		this.history.splice(
			this.historyIndex,
			this.history.length,
			this.snapshot(),
		);
		this.options.changed();
	}

	private commitInput(
		draft: string,
		next: string,
		hasChips: boolean,
		extend: boolean,
	): void {
		if (!hasChips) {
			this.commit(next, undefined, extend);
			return;
		}
		const edit = editReferenceDraft(draft, next, this.pendingEdit);
		const exact = projectReferences(edit.draft).text === next;
		this.commit(edit.draft, exact ? undefined : edit.caret, extend && exact);
	}

	/** Until a reference is involved, the browser's own undo is the better one. */
	private ownsHistory(): boolean {
		return [
			this.options.read(),
			...this.history.map((entry) => entry.draft),
		].some((draft) => projectReferences(draft).references.length > 0);
	}

	private moveHistory(direction: -1 | 1): void {
		this.pendingEdit = undefined;
		this.pendingHistory = undefined;
		this.typingAt = undefined;
		this.syncHistory();
		const next = this.history[this.historyIndex + direction];
		if (!next) {
			const current = this.history[this.historyIndex];
			if (current) this.focusAt(current.start, current.end, current.direction);
			return;
		}
		this.history[this.historyIndex] = this.snapshot();
		this.historyIndex += direction;
		this.options.write(next.draft);
		this.focusAt(next.start, next.end, next.direction);
		this.options.changed();
	}

	/** A noncancelable history input is corrected once its input event lands. */
	private historyInput(event: InputEvent, direction: -1 | 1): void {
		if (!event.cancelable) {
			this.pendingHistory = direction;
			return;
		}
		event.preventDefault();
		this.moveHistory(direction);
	}

	private historyKey(event: KeyboardEvent): boolean {
		const key = event.key.toLowerCase();
		const redo = key === "y" && event.ctrlKey;
		if ((key !== "z" && !redo) || !this.ownsHistory()) return false;
		event.preventDefault();
		this.moveHistory(redo || event.shiftKey ? 1 : -1);
		return true;
	}

	/** Plain arrows step over a chip; Shift extends the selection over it. */
	private arrowKey(el: HTMLTextAreaElement, event: KeyboardEvent): boolean {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return false;
		const backward = el.selectionDirection === "backward";
		const left = event.key === "ArrowLeft";
		const span = chipBeside(
			backward ? el.selectionStart : el.selectionEnd,
			left,
			projectReferences(this.options.read()).references,
		);
		if (!span) return false;
		event.preventDefault();
		const to = left ? span.displayStart : span.displayEnd;
		if (event.shiftKey) extendSelection(el, to, backward);
		else el.setSelectionRange(to, to);
		return true;
	}
}

function inside(offset: number, span: Chip): boolean {
	return offset > span.displayStart && offset < span.displayEnd;
}

/** A caret inside a chip moves to its nearer edge; a selection widens to whole chips. */
function snapToChip(range: Range, span: Chip): Range {
	if (range.start !== range.end)
		return {
			start: inside(range.start, span) ? span.displayStart : range.start,
			end: inside(range.end, span) ? span.displayEnd : range.end,
		};
	if (!inside(range.start, span)) return range;
	const edge =
		range.start - span.displayStart < span.label.length / 2
			? span.displayStart
			: span.displayEnd;
	return { start: edge, end: edge };
}

function widenOverChip(range: Range, span: Chip): Range {
	if (range.start >= span.displayEnd || range.end <= span.displayStart)
		return range;
	return {
		start: Math.min(range.start, span.displayStart),
		end: Math.max(range.end, span.displayEnd),
	};
}

function historyDirection(inputType: string): -1 | 1 | undefined {
	if (inputType === "historyUndo") return -1;
	return inputType === "historyRedo" ? 1 : undefined;
}

/** The selection an edit replaces, or the character a collapsed delete takes. */
function editedRange(el: HTMLTextAreaElement, inputType: string): Range {
	const { selectionStart: start, selectionEnd: end } = el;
	if (start !== end) return { start, end };
	if (inputType === "deleteContentBackward")
		return { start: Math.max(0, start - 1), end };
	if (inputType === "deleteContentForward") return { start, end: end + 1 };
	return { start, end };
}

/** What the edit is expected to put over `range`, so identical chips stay distinct. */
function pendingEditFor(
	event: InputEvent,
	collapsed: boolean,
	range: Range,
): PendingEdit | undefined {
	const { inputType } = event;
	if (
		collapsed &&
		!inputType.startsWith("insert") &&
		inputType !== "deleteContentBackward" &&
		inputType !== "deleteContentForward"
	)
		return undefined;
	return {
		...range,
		text: inputType.startsWith("delete")
			? ""
			: (event.data ?? event.dataTransfer?.getData("text/plain")),
	};
}

function typedWordEnd(event: InputEvent, start: number): number | undefined {
	const data = event.data ?? "";
	if (event.inputType !== "insertText" || /\s/.test(data)) return undefined;
	return start + data.length;
}

function widened(el: HTMLTextAreaElement, range: Range): boolean {
	return (
		range.start !== range.end &&
		(range.start !== el.selectionStart || range.end !== el.selectionEnd)
	);
}

function chipBeside(
	caret: number,
	left: boolean,
	spans: readonly Chip[],
): Chip | undefined {
	return spans.find((span) =>
		left
			? caret > span.displayStart && caret <= span.displayEnd
			: caret >= span.displayStart && caret < span.displayEnd,
	);
}

/** Moves the selection's focus to `to`, keeping its anchor. */
function extendSelection(
	el: HTMLTextAreaElement,
	to: number,
	backward: boolean,
): void {
	const anchor = backward ? el.selectionEnd : el.selectionStart;
	el.setSelectionRange(
		Math.min(anchor, to),
		Math.max(anchor, to),
		to < anchor ? "backward" : "forward",
	);
}
