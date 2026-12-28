import {
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AnswerComposer from "../../../src/lib/frontend/components/input/AnswerComposer.svelte";
import QuestionDock from "../../../src/lib/frontend/components/input/QuestionDock.svelte";
import {
	answerState,
	submitAnswers,
	writeText,
} from "../../../src/lib/frontend/stores/answering.svelte.js";
import {
	applyApprovalEnvelope,
	clearAll,
	permissionsState,
} from "../../../src/lib/frontend/stores/permissions.svelte.js";
import { sessionViewState } from "../../../src/lib/frontend/stores/session-view.svelte.js";
import { rpc } from "../../../src/lib/frontend/transport/ws-rpc-client.js";
import type { QuestionRequest } from "../../../src/lib/frontend/types.js";
import type { Approval } from "../../../src/lib/shared-types.js";

// Failure modes: the dock names the wrong asker or drops the child title;
// options are not a group labelled by the question, or a click on
// one sends the answer or can't be changed; over an edit nothing can answer; Skip shows for a provider
// that can't skip, or sends AnswerQuestion; "+N more" is interactive; collapse
// loses aria-expanded; options stay live while submitting; the error is not an
// alert. The Answer box writes somewhere other than the answer record, accepts
// text for an options-only question, shows a secret, or submits on Enter while
// nothing is answered; the primary never reads Submitting; "Send as a message
// instead" sends with no text, keeps the typed text after sending, or promises
// an interrupt where the provider doesn't interrupt; docking steals focus from
// somewhere other than the composer. In a set: a tab is missing, misnamed or
// not ticked once answered; a pick does not move on, or sends early; the
// primary says Answer, runs before the current question has an answer, or
// Submit sends one call per question; typed text leaks between questions.
// In strip form: a chip, the question text or a click anywhere answers instead
// of expanding; a chip shows for a set, a multi-select or on the phone; a strip
// shows Skip or tabs; an async ask loses "Answer anytime" or its Dismiss, or
// Dismiss sends AnswerQuestion; an async set expands without its tabs.

vi.mock("../../../src/lib/frontend/stores/client-identity.js", () => ({
	getBrowserClientId: vi.fn(() => "client-1"),
}));

vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: vi.fn(async () => ({ ok: true })),
}));

type QuestionRow = Extract<Approval, { _tag: "question" }>;
type Question = QuestionRow["questions"][number];

let sequence = 0;
let nextId = 0;

const question = (extra: Partial<Question> = {}): Question => ({
	question: "Which database should I use?",
	header: "database",
	options: [
		{ label: "PostgreSQL", description: "Relational" },
		{ label: "MongoDB", description: "Documents" },
	],
	multiSelect: false,
	custom: true,
	...extra,
});

const ask = (
	extra: Partial<Question> = {},
	fields: Partial<Omit<QuestionRow, "_tag" | "questions">> = {},
): QuestionRequest => askAll([question(extra)], fields);

function askAll(
	questions: Question[],
	fields: Partial<Omit<QuestionRow, "_tag" | "questions">> = {},
): QuestionRequest {
	const toolId = fields.toolId ?? `que-dock-${++nextId}`;
	applyApprovalEnvelope({
		_tag: "upsert",
		item: {
			_tag: "question",
			sessionId: "ses-1",
			providerId: "claude",
			...fields,
			toolId,
			questions,
		},
		sequence: ++sequence,
	});
	flushSync();
	const request = permissionsState.pendingQuestions.find(
		(row) => row.toolId === toolId,
	);
	if (!request) throw new Error("question is not pending");
	return request;
}

const rpcCalls = (tag: string) =>
	vi.mocked(rpc).mock.calls.filter(([called]) => called === tag);

const dock = (request: QuestionRequest, props: Record<string, unknown> = {}) =>
	render(QuestionDock, {
		props: { request, more: 0, error: null, onsend: vi.fn(), ...props },
	});

const composer = (
	request: QuestionRequest,
	props: Record<string, unknown> = {},
) =>
	render(AnswerComposer, {
		props: {
			request,
			parked: false,
			enterSends: true,
			onsend: vi.fn(),
			onmessage: vi.fn(async () => true),
			...props,
		},
	});

beforeEach(() => {
	clearAll();
	flushSync();
	vi.mocked(rpc).mockClear();
	vi.mocked(rpc).mockImplementation(async () => ({ ok: true }));
	Element.prototype.scrollIntoView = vi.fn();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("QuestionDock", () => {
	it("names the provider, or the child session after it, and the header", () => {
		dock(ask());
		expect(screen.getByTestId("question-dock-asker").textContent).toBe(
			"Claude asks",
		);
		expect(screen.getByText("Database")).toBeTruthy();
		cleanup();
		dock(ask(), { asker: "Research the schema" });
		expect(screen.getByTestId("question-dock-asker").textContent).toContain(
			"Claude asks · Research the schema",
		);
	});

	it("changes a single-select pick without sending, in a radio group labelled by the question", async () => {
		const request = ask();
		dock(request);
		const group = screen.getByRole("radiogroup", {
			name: "Which database should I use?",
		});
		await fireEvent.click(within(group).getByLabelText(/PostgreSQL/));
		await fireEvent.click(within(group).getByLabelText(/MongoDB/));
		expect(answerState(request).questions[0]?.selected).toEqual(["MongoDB"]);
		expect(rpcCalls("AnswerQuestion")).toHaveLength(0);
		expect(screen.queryByTestId("question-dock-primary")).toBeNull();
	});

	it("carries Answer itself over an edit, once something is picked", async () => {
		dock(ask(), { overEdit: true });
		expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
		await fireEvent.click(screen.getByLabelText(/PostgreSQL/));
		await fireEvent.click(screen.getByRole("button", { name: "Answer" }));
		expect(rpcCalls("AnswerQuestion")[0]?.[1]).toMatchObject({
			answers: { "0": "PostgreSQL" },
		});
	});

	it("toggles multi-select options in a checkbox group without sending", async () => {
		const request = ask({ multiSelect: true });
		dock(request);
		const group = screen.getByRole("group", {
			name: "Which database should I use?",
		});
		await fireEvent.click(within(group).getByLabelText(/PostgreSQL/));
		await fireEvent.click(within(group).getByLabelText(/MongoDB/));
		expect(answerState(request).questions[0]?.selected).toEqual([
			"PostgreSQL",
			"MongoDB",
		]);
		expect(rpcCalls("AnswerQuestion")).toHaveLength(0);
	});

	it("offers Skip only where the provider can skip, and Skip rejects", async () => {
		dock(ask());
		expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
		cleanup();
		dock(ask({}, { providerId: "opencode" }));
		await fireEvent.click(screen.getByRole("button", { name: "Skip" }));
		expect(rpcCalls("RejectQuestion")).toHaveLength(1);
		expect(rpcCalls("AnswerQuestion")).toHaveLength(0);
	});

	it("counts the other requests in a note that is not a control", () => {
		dock(ask(), { more: 2 });
		const more = screen.getByTestId("question-dock-more");
		expect(more.textContent).toBe("+2 more");
		expect(more.closest("button")).toBeNull();
	});

	it("collapses and expands with aria-expanded", async () => {
		dock(ask());
		const collapse = screen.getByRole("button", { name: "Collapse question" });
		expect(collapse.getAttribute("aria-expanded")).toBe("true");
		await fireEvent.click(collapse);
		expect(screen.queryByRole("radiogroup")).toBeNull();
		const expand = screen.getByRole("button", { name: "Expand question" });
		expect(expand.getAttribute("aria-expanded")).toBe("false");
		await fireEvent.click(expand);
		expect(screen.getByRole("radiogroup")).toBeTruthy();
	});

	it("disables the options while submitting and shows the error as an alert", async () => {
		vi.mocked(rpc).mockImplementation(() => new Promise(() => {}));
		const request = ask();
		dock(request, { error: "Could not skip this question." });
		expect(screen.getByRole("alert").textContent).toContain(
			"Could not skip this question.",
		);
		await fireEvent.click(screen.getByLabelText(/PostgreSQL/));
		void submitAnswers(request);
		await tick();
		for (const radio of screen.getAllByRole("radio"))
			expect((radio as HTMLInputElement).disabled).toBe(true);
	});
});

describe("QuestionDock in strip form", () => {
	const asyncAsk = (extra: Partial<Question> = {}) =>
		ask(extra, { providerId: "codex", delivery: "async" });
	const chips = () => screen.queryAllByTestId("question-strip-chip");

	afterEach(() => {
		sessionViewState.compact = false;
	});

	it("starts an async ask as a strip that answers anytime, with chips, Expand and Dismiss", () => {
		const request = asyncAsk();
		dock(request);
		expect(answerState(request).form).toBe("strip");
		expect(screen.getByTestId("question-dock").textContent).toContain(
			"Answer anytime",
		);
		expect(screen.queryByTestId("question-dock-asker")).toBeNull();
		expect(screen.queryByRole("radiogroup")).toBeNull();
		expect(chips().map((chip) => chip.textContent?.trim())).toEqual([
			"PostgreSQL",
			"MongoDB",
		]);
		expect(
			screen
				.getByRole("button", { name: "Expand question" })
				.getAttribute("aria-expanded"),
		).toBe("false");
		expect(screen.getByTestId("question-dock-dismiss")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
	});

	it("expands with a chip's option picked, and sends nothing", async () => {
		const onsend = vi.fn();
		const request = asyncAsk();
		dock(request, { onsend });
		await fireEvent.click(screen.getByRole("button", { name: "MongoDB" }));
		expect(answerState(request).form).toBe("expanded");
		expect(answerState(request).questions[0]?.selected).toEqual(["MongoDB"]);
		expect(onsend).not.toHaveBeenCalled();
		expect(rpcCalls("AnswerQuestion")).toHaveLength(0);
		expect((screen.getByLabelText(/MongoDB/) as HTMLInputElement).checked).toBe(
			true,
		);
	});

	it("expands from the question text", async () => {
		const request = asyncAsk();
		dock(request);
		await fireEvent.click(screen.getByTestId("question-strip-question"));
		expect(answerState(request).form).toBe("expanded");
		expect(answerState(request).questions[0]?.selected).toEqual([]);
	});

	it("offers no chips for a multi-select ask, or on the phone", () => {
		dock(asyncAsk({ multiSelect: true }));
		expect(chips()).toHaveLength(0);
		cleanup();
		sessionViewState.compact = true;
		dock(asyncAsk());
		expect(chips()).toHaveLength(0);
		expect(
			screen.getByRole("button", { name: "Expand question" }),
		).toBeTruthy();
	});

	it("dismisses through RejectQuestion, from the strip and the expanded dock", async () => {
		const onsend = vi.fn();
		dock(asyncAsk(), { onsend });
		await fireEvent.click(
			screen.getByRole("button", { name: "Dismiss question" }),
		);
		expect(onsend).toHaveBeenCalledWith(
			expect.any(Promise),
			"Could not dismiss this question.",
		);
		expect(rpcCalls("RejectQuestion")).toHaveLength(1);
		expect(rpcCalls("AnswerQuestion")).toHaveLength(0);
		cleanup();
		dock(asyncAsk());
		await fireEvent.click(
			screen.getByRole("button", { name: "Expand question" }),
		);
		expect(screen.getByTestId("question-dock-asker").textContent).toBe(
			"Codex asks",
		);
		expect(
			screen.getByRole("button", { name: "Collapse question" }),
		).toBeTruthy();
		await fireEvent.click(
			screen.getByRole("button", { name: "Dismiss question" }),
		);
		expect(rpcCalls("RejectQuestion")).toHaveLength(2);
		expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
	});

	it("collapses a blocking ask to a strip with its asker and chips, but no Skip or Dismiss", async () => {
		dock(ask({}, { providerId: "opencode" }));
		await fireEvent.click(
			screen.getByRole("button", { name: "Collapse question" }),
		);
		expect(screen.getByTestId("question-dock-asker").textContent).toBe(
			"OpenCode asks",
		);
		expect(chips()).toHaveLength(2);
		expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
		expect(screen.queryByTestId("question-dock-dismiss")).toBeNull();
	});
});

describe("AnswerComposer", () => {
	const box = () => screen.getByLabelText("Your answer") as HTMLInputElement;
	const primary = () => screen.getByTestId("answer-primary");

	it("writes the answer record and submits on Enter", async () => {
		const request = ask();
		composer(request);
		expect(box().getAttribute("placeholder")).toBe("Type your own answer…");
		expect(primary().textContent?.trim()).toBe("Answer");
		expect((primary() as HTMLButtonElement).disabled).toBe(true);
		await fireEvent.keyDown(box(), { key: "Enter" });
		expect(rpcCalls("AnswerQuestion")).toHaveLength(0);
		await fireEvent.input(box(), { target: { value: "SQLite" } });
		expect(answerState(request).questions[0]?.text).toBe("SQLite");
		await fireEvent.keyDown(box(), { key: "Enter" });
		expect(rpcCalls("AnswerQuestion")[0]?.[1]).toMatchObject({
			answers: { "0": "SQLite" },
		});
		await tick();
		expect(primary().textContent?.trim()).toBe("Submitting…");
		expect((primary() as HTMLButtonElement).disabled).toBe(true);
	});

	it("masks a secret", () => {
		composer(ask({ isSecret: true, custom: false, options: [] }));
		expect(box().type).toBe("password");
		expect(box().getAttribute("placeholder")).toBe("Type the secret answer");
	});

	it("keeps a typed secret while the approvals are republished", async () => {
		const request = ask({ isSecret: true, custom: false, options: [] });
		const { rerender } = composer(request);
		await fireEvent.input(box(), { target: { value: "hunter2" } });
		// Any approval update rebuilds every pending request object.
		ask();
		const fresh = permissionsState.pendingQuestions.find(
			(row) => row.toolId === request.toolId,
		);
		if (!fresh || fresh === request) throw new Error("request not rebuilt");
		await rerender({ request: fresh });
		expect(answerState(fresh).questions[0]?.text).toBe("hunter2");
		expect(box().value).toBe("hunter2");
	});

	it("disables the box for an options-only question", () => {
		composer(ask({ custom: false }));
		expect(box().disabled).toBe(true);
		expect(box().getAttribute("placeholder")).toBe("Choose an option above");
	});

	it("shows the parked draft hint", () => {
		composer(ask(), { parked: true });
		expect(screen.getByText("Your draft is saved")).toBeTruthy();
	});

	it("sends the typed text as a message and clears it", async () => {
		const request = ask();
		const onmessage = vi.fn(async () => true);
		composer(request, { onmessage });
		await fireEvent.click(
			screen.getByRole("button", { name: "Answer options" }),
		);
		const item = await screen.findByRole("menuitem", {
			name: /Send as a message instead/,
		});
		expect(item.getAttribute("aria-disabled")).toBe("true");
		expect(item.textContent).toContain(
			"Interrupts the agent; the question stays unanswered",
		);
		await fireEvent.keyDown(item, { key: "Escape" });
		writeText(request, 0, "Use SQLite");
		flushSync();
		await fireEvent.click(
			screen.getByRole("button", { name: "Answer options" }),
		);
		await fireEvent.click(
			await screen.findByRole("menuitem", {
				name: /Send as a message instead/,
			}),
		);
		expect(onmessage).toHaveBeenCalledWith("Use SQLite");
		// The component's own `.then` was chained first, so it has run.
		await onmessage.mock.results[0]?.value;
		expect(answerState(request).questions[0]?.text).toBe("");
	});

	it("can't send as a message where nothing would reach the asker", async () => {
		// A child's question docked in its parent: a message would go to the parent.
		const request = ask();
		composer(request, { onmessage: undefined });
		writeText(request, 0, "Use SQLite");
		flushSync();
		await fireEvent.click(
			screen.getByRole("button", { name: "Answer options" }),
		);
		const item = await screen.findByRole("menuitem", {
			name: /Send as a message instead/,
		});
		expect(item.getAttribute("aria-disabled")).toBe("true");
	});

	it("promises no interrupt where the dock stays", async () => {
		composer(ask({}, { providerId: "opencode" }));
		await fireEvent.click(
			screen.getByRole("button", { name: "Answer options" }),
		);
		const item = await screen.findByRole("menuitem", {
			name: /Send as a message instead/,
		});
		expect(item.textContent).not.toContain("Interrupts");
	});

	it("takes focus when nothing had it", async () => {
		composer(ask());
		await tick();
		expect(document.activeElement).toBe(box());
	});
});

describe("a set of questions", () => {
	const askSet = (
		fields: Partial<Omit<QuestionRow, "_tag" | "questions">> = {},
	) =>
		askAll(
			[
				question(),
				question({
					question: "Should I add migrations now?",
					header: "migrations",
					options: [{ label: "Yes, now" }, { label: "Later" }],
				}),
				question({ question: "Where should seed data come from?", header: "" }),
			],
			fields,
		);
	const tabs = () => screen.getAllByRole("tab");
	const selectedTab = () =>
		tabs().find((tab) => tab.getAttribute("aria-selected") === "true");
	const primary = () =>
		screen.getByTestId("answer-primary") as HTMLButtonElement;
	const box = () => screen.getByLabelText("Your answer") as HTMLTextAreaElement;

	it("strips an async set on its first question, with no chips or tabs, and expands into the tabs", async () => {
		const request = askSet({ providerId: "codex", delivery: "async" });
		dock(request);
		expect(answerState(request).form).toBe("strip");
		expect(
			screen.getByTestId("question-strip-question").textContent?.trim(),
		).toBe("Which database should I use?");
		expect(screen.queryAllByTestId("question-strip-chip")).toHaveLength(0);
		expect(screen.queryByRole("tablist")).toBeNull();
		await fireEvent.click(
			screen.getByRole("button", { name: "Expand question" }),
		);
		expect(tabs().map((tab) => tab.textContent?.trim())).toEqual([
			"Database",
			"Migrations",
			"Question 3",
		]);
		expect(screen.getByTestId("question-dock-dismiss")).toBeTruthy();
	});

	it("shows one header tab per question, falling back to its number", () => {
		dock(askSet());
		expect(screen.getByRole("tablist", { name: "Questions" })).toBeTruthy();
		expect(tabs().map((tab) => tab.textContent?.trim())).toEqual([
			"Database",
			"Migrations",
			"Question 3",
		]);
		expect(selectedTab()?.textContent?.trim()).toBe("Database");
		expect(screen.getByTestId("question-dock-question").textContent).toBe(
			"Which database should I use?",
		);
	});

	it("ticks an answered tab, names it answered, and moves on without sending", async () => {
		const request = askSet();
		dock(request, { onsend: (sending: Promise<void>) => void sending });
		await fireEvent.click(screen.getByLabelText(/PostgreSQL/));
		expect(rpcCalls("AnswerQuestion")).toHaveLength(0);
		expect(
			screen.getByRole("tab", { name: "Database, answered" }).textContent,
		).toContain("✓");
		expect(selectedTab()?.textContent?.trim()).toBe("Migrations");
		expect(screen.getByTestId("question-dock-question").textContent).toBe(
			"Should I add migrations now?",
		);
	});

	it("jumps to a clicked tab", async () => {
		const request = askSet();
		dock(request);
		await fireEvent.click(screen.getByRole("tab", { name: "Question 3" }));
		expect(answerState(request).tab).toBe(2);
		expect(screen.getByTestId("question-dock-question").textContent).toBe(
			"Where should seed data come from?",
		);
	});

	it("reads Next until the set is complete, then Submit sends every answer at once", async () => {
		const request = askSet();
		composer(request);
		expect(primary().textContent?.trim()).toBe("Next");
		expect(primary().disabled).toBe(true);
		await fireEvent.input(box(), { target: { value: "SQLite" } });
		expect(primary().disabled).toBe(false);
		await fireEvent.click(primary());
		expect(answerState(request).tab).toBe(1);
		await fireEvent.input(box(), { target: { value: "Only for orders" } });
		await fireEvent.click(primary());
		expect(answerState(request).tab).toBe(2);
		expect(primary().textContent?.trim()).toBe("Submit");
		expect(primary().disabled).toBe(true);
		await fireEvent.input(box(), { target: { value: "test/seed" } });
		expect(rpcCalls("AnswerQuestion")).toHaveLength(0);
		await fireEvent.click(primary());
		expect(rpcCalls("AnswerQuestion")).toHaveLength(1);
		expect(rpcCalls("AnswerQuestion")[0]?.[1]).toMatchObject({
			answers: { "0": "SQLite", "1": "Only for orders", "2": "test/seed" },
		});
	});

	it("keeps each question's typed text across tab switches", async () => {
		const request = askSet();
		dock(request);
		composer(request);
		await fireEvent.input(box(), { target: { value: "SQLite" } });
		await fireEvent.click(screen.getByRole("tab", { name: "Question 3" }));
		expect(box().value).toBe("");
		await fireEvent.input(box(), { target: { value: "test/seed" } });
		await fireEvent.click(
			screen.getByRole("tab", { name: "Database, answered" }),
		);
		expect(box().value).toBe("SQLite");
		expect(answerState(request).questions.map((q) => q.text)).toEqual([
			"SQLite",
			"",
			"test/seed",
		]);
	});
});
