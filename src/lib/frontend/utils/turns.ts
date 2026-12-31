// A turn is one user prompt, everything the model did in response, and its
// reply segments. The transcript renders one activity panel for the whole turn.

import { Schema } from "effect";
import {
	type BrowserTabId,
	type PageVisitId,
	ToolRefs,
} from "../../contracts/browser.js";
import type { SessionResume } from "../../contracts/limit-recovery.js";
import { PAGE_DESKTOP_COLUMN_PX } from "../../contracts/page-constants.js";
import type { WorktreeMarker } from "../../contracts/session-workspace.js";
import { skillNameFromTool } from "../../skill-recognition.js";
import { isRecord } from "../../utils.js";
import type {
	AssistantMessage,
	ChatMessage,
	QuestionRequest,
	ResultMessage,
	SystemMessage,
	ThinkingMessage,
	ToolMessage,
	UserMessage,
} from "../types.js";
import { questionOutcome } from "./question-outcome.js";
import { isSubagentToolName } from "./subagent-tools.js";
import { ensureCanonical } from "./tool-summarizers/ensure-canonical.js";
import { lookupSummarizer } from "./tool-summarizers/index.js";

/** A finished context compaction: a boundary in the work, not a unit of it. */
export type CompactionPart = SystemMessage & { compaction: "completed" };

/** Anything that can appear between a prompt and the model's trailing reply. */
export type ActivityPart =
	| ToolMessage
	| ThinkingMessage
	| AssistantMessage
	| CompactionPart;

/** Only a completed compaction is activity. */
export function isCompaction(msg: ChatMessage): msg is CompactionPart {
	return msg.type === "system" && msg.compaction === "completed";
}

export interface OpenSegment {
	/** Everything between the segment's start and its trailing reply, in order. */
	activity: ActivityPart[];
	/** Trailing run of assistant text: streaming while live, the reply once done. */
	reply: AssistantMessage[];
	end?: never;
	handBack?: never;
}

export interface ClosedSegment {
	readonly activity: readonly ActivityPart[];
	readonly reply: readonly AssistantMessage[];
	readonly end: ResultMessage | ToolMessage;
	/** The tool call that handed control to the user and closed this segment. */
	readonly handBack?: ToolMessage;
}

export type Segment = OpenSegment | ClosedSegment;

/** A divider placed by time: a continuation, or a Worktree Closure. */
export type TranscriptMark = SessionResume | WorktreeMarker;

export type TurnLogEntry =
	| { kind: "step"; uuid: string; index: number; part: ActivityPart }
	| { kind: "resumed"; uuid: string; index: number; resume: TranscriptMark }
	| BrowserVisitEntry;

/** One Page Visit's Browser Tool calls, shown as one row where the first one ran. */
export interface BrowserVisitEntry {
	kind: "visit";
	uuid: string;
	index: number;
	tabId: BrowserTabId;
	visitId: PageVisitId;
	steps: { index: number; tool: ToolMessage }[];
}

export interface Turn {
	id: string;
	/** Durable turns.id; absent for display-only placeholders. */
	storeId?: string | undefined;
	/** What Conduit sent to the agent just ahead of the user's message, or alone. */
	conduitInput?: SystemMessage | undefined;
	user?: UserMessage;
	/** Completed compactions before the turn's first activity, reply or hand-back. */
	preface: CompactionPart[];
	/** Always at least one. */
	segments: Segment[];
	/**
	 * Transcript-level notices — errors, failed compactions and mid-turn status.
	 * Kept out of the log so a failure is never hidden behind a collapsed panel.
	 */
	notices: SystemMessage[];
	live: boolean;
	/** Quiet presence before the first activity, reply or hand-back. */
	opening?: "sending" | "compacting" | "working";
}

export type TurnPhase = "live" | "waiting" | "settled";

/** Only the transcript's last Turn can still be running or waiting on a hand-back. */
export function turnPhase(
	turn: Turn,
	processing: boolean,
	latestTurn: boolean,
): TurnPhase {
	if (!processing || !latestTurn) return "settled";
	const last = turn.segments.at(-1);
	if (last?.end === undefined) return "live";
	return last.handBack
		? isOpenHandBack(last.handBack)
			? "waiting"
			: "live"
		: "settled";
}

/**
 * Adds one activity part to a turn log, folding Browser Tool steps into one entry
 * per Page Visit. The visit comes from the completed event's refs, never its result text.
 */
function logPart(
	entries: TurnLogEntry[],
	visits: Map<PageVisitId, BrowserVisitEntry>,
	part: ActivityPart,
	index: number,
): void {
	const refs = part.type === "tool" ? toolRefs(part) : undefined;
	if (part.type !== "tool" || refs?._tag !== "browserTab") {
		entries.push({ kind: "step", uuid: part.uuid, index, part });
		return;
	}
	const visit = visits.get(refs.visitId);
	if (visit) {
		visit.steps.push({ index, tool: part });
		return;
	}
	const entry: BrowserVisitEntry = {
		kind: "visit",
		uuid: part.uuid,
		index,
		tabId: refs.tabId,
		visitId: refs.visitId,
		steps: [{ index, tool: part }],
	};
	visits.set(refs.visitId, entry);
	entries.push(entry);
}

/** A Continuation of a Turn: the work after an answered question's Answer
 * message, up to the next answered question or the end of the Turn. It owns
 * nothing durable; the Turn's strip covers it. */
export interface Continuation {
	/** Stable across reloads: the answered question's tool message id. */
	key: `answer:${string}`;
	question: ToolMessage;
	/** Its own slice of the Turn's work. Only the last holds the final reply. */
	segment: Segment;
	entries: TurnLogEntry[];
}

/** The Turn's parts in log order. Each hand-back follows its segment's work,
 * and an answered question also marks where its Continuation starts. */
function flattenTurn(turn: Turn): {
	activity: ActivityPart[];
	handBacks: ToolMessage[];
	answers: { question: ToolMessage; start: number }[];
} {
	const activity: ActivityPart[] = [];
	const handBacks: ToolMessage[] = [];
	const answers: { question: ToolMessage; start: number }[] = [];
	const last = turn.segments.at(-1);
	for (const segment of turn.segments) {
		const handBack = segment.handBack;
		const answered = handBack !== undefined && isAnsweredQuestion(handBack);
		activity.push(...segment.activity);
		// Words before an answered question stay ahead of its Asked row.
		if (segment !== last || answered) activity.push(...segment.reply);
		if (!handBack) continue;
		activity.push(handBack);
		if (answered) answers.push({ question: handBack, start: activity.length });
		else handBacks.push(handBack);
	}
	return { activity, handBacks, answers };
}

/** The log's own segment: all the Turn's activity, ending as its last segment
 * ends. A last segment that ends in an answered question has no reply yet. */
function logSegment(
	last: Segment | undefined,
	activity: ActivityPart[],
	answeredLast: boolean,
): Segment {
	const reply = last && !answeredLast ? last.reply : [];
	if (last?.end === undefined) return { activity, reply: [...reply] };
	return {
		activity,
		reply,
		end: last.end,
		...(last.handBack && isOpenHandBack(last.handBack)
			? { handBack: last.handBack }
			: {}),
	};
}

/** The log's rows, each resume ahead of the part it woke for. A visit
 * resumed after an answer gets a new row in that Continuation. */
function logEntries(
	activity: readonly ActivityPart[],
	answerStarts: ReadonlySet<number>,
	resumes: ReadonlyMap<string, readonly TranscriptMark[]>,
	trailing: readonly { uuid: string }[],
): { all: TurnLogEntry[]; resumedParts: Set<string> } {
	const all: TurnLogEntry[] = [];
	const resumedParts = new Set<string>();
	const addResumes = (uuid: string, index: number) => {
		for (const [i, resume] of (resumes.get(uuid) ?? []).entries()) {
			all.push({
				kind: "resumed",
				uuid: `resume-${uuid}-${i}`,
				index,
				resume,
			});
			resumedParts.add(uuid);
		}
	};
	const visits = new Map<PageVisitId, BrowserVisitEntry>();
	for (const [index, part] of activity.entries()) {
		if (answerStarts.has(index)) visits.clear();
		addResumes(part.uuid, index);
		logPart(all, visits, part, index);
	}
	for (const part of trailing) addResumes(part.uuid, activity.length);
	return { all, resumedParts };
}

/** Earlier replies become steps once more work follows; only the last reply
 * stays outside the panel. Segment boundaries still own phase and timing.
 * The Full log splits at each answered question: `entries` is the work up to
 * the first one, and each Continuation holds the work after its answer. */
export function turnLog(
	turn: Turn,
	resumes: ReadonlyMap<string, readonly TranscriptMark[]> = new Map(),
): {
	segment: Segment;
	entries: TurnLogEntry[];
	continuations: Continuation[];
	/** Q&A's hand-backs: an answered question shows as its Answer message. */
	handBacks: ToolMessage[];
	resumedParts: ReadonlySet<string>;
} {
	const { activity, handBacks, answers } = flattenTurn(turn);
	const last = turn.segments.at(-1);
	const segment = logSegment(
		last,
		activity,
		answers.some(({ question }) => question === last?.handBack),
	);
	const { all, resumedParts } = logEntries(
		activity,
		new Set(answers.map(({ start }) => start)),
		resumes,
		// A wake may produce only a reply, with no new activity step to carry its
		// divider. It still belongs to this turn's log, before that trailing reply.
		turn.segments.length > 1 ? segment.reply : [],
	);
	// Entries keep the Turn's indexes, so durations and numbers still line up.
	const between = (from: number, to = Infinity) =>
		all.filter(({ index }) => index >= from && index < to);
	const continuations = answers.map(({ question, start }, i): Continuation => {
		const next = answers[i + 1];
		const work = activity.slice(start, next?.start);
		return {
			key: `answer:${question.id}`,
			question,
			// The next answered question ends this one; the last ends with the Turn.
			segment: next
				? { activity: work, reply: [], end: next.question }
				: { ...segment, activity: work },
			entries: between(start, next?.start),
		};
	});
	return {
		segment,
		entries: between(0, answers[0]?.start),
		continuations,
		handBacks,
		resumedParts,
	};
}

/** The Continuation's time: from its answer to its last work, or to `now` while it runs. */
export function continuationTime(
	continuation: Continuation,
	now?: number,
): number | undefined {
	const start = continuation.question.endedAt;
	const end = now ?? latestStamp(continuation.segment);
	return start === undefined || end === undefined
		? undefined
		: Math.max(0, end - start);
}

/** AskUserQuestion or ExitPlanMode: the model stops and waits for the user. */
export function isHandBack(tool: ToolMessage): boolean {
	return tool.name === "AskUserQuestion" || tool.name === "ExitPlanMode";
}

/** A blocking question the reader answered: its Answer message leads a
 * Continuation of the Turn. An async question's answer is a message instead. */
export function isAnsweredQuestion(tool: ToolMessage): boolean {
	const input = isRecord(tool.input) ? tool.input : undefined;
	return (
		tool.name === "AskUserQuestion" &&
		input?.["delivery"] === undefined &&
		questionOutcome(tool).kind === "answered"
	);
}

/** The async question each Turn's follow-up answers, by Turn id. The daemon
 *  sends the answer as a user message whose inputId is
 *  "async-question:<request id>:<call id>" (permissions.ts). */
export function asyncAnsweredQuestions(
	turns: readonly Turn[],
): Map<string, ToolMessage> {
	const asked = new Map(
		turns.flatMap((turn) =>
			turn.segments.flatMap(({ handBack }) =>
				handBack &&
				isRecord(handBack.input) &&
				handBack.input["delivery"] === "async"
					? [[handBack.id, handBack] as const]
					: [],
			),
		),
	);
	return new Map(
		turns.flatMap((turn) => {
			const named = turn.user?.inputId?.match(/^async-question:[^:]+:(.+)$/);
			const question = named?.[1] && asked.get(named[1]);
			return question ? [[turn.id, question] as const] : [];
		}),
	);
}

/** Async questions remain answerable after the runner finishes, until answered or dismissed. */
export function isOpenHandBack(
	tool: ToolMessage,
	question?: Pick<QuestionRequest, "delivery"> | null,
): boolean {
	if (!isHandBack(tool)) return false;
	if (tool.status === "running") return true;
	// A null async result also represents dismissal. Only a pending approval
	// proves that a completed question is still answerable.
	return tool.name === "AskUserQuestion" && question?.delivery === "async";
}

/** Only an open segment can receive new work. */
export function appendActivity(segment: OpenSegment, part: ActivityPart): void {
	if (part.type === "assistant") segment.reply.push(part);
	else {
		segment.activity.push(...segment.reply, part);
		segment.reply = [];
	}
}

const conduitInputIn = (msg: ChatMessage | undefined) =>
	msg?.type === "system" && msg.inputId !== undefined ? msg : undefined;

/** A user's message takes over the turn that Conduit's input, right before it, opened. */
const takeConduitInput = (turns: Turn[], before: ChatMessage | undefined) => {
	const conduitInput = conduitInputIn(before);
	if (conduitInput) turns.pop();
	return conduitInput;
};

const emptyTurn = (): Pick<
	Turn,
	"preface" | "segments" | "notices" | "live"
> => ({
	preface: [],
	segments: [{ activity: [], reply: [] }],
	notices: [],
	live: false,
});

const userTurn = (
	user: Extract<ChatMessage, { type: "user" }>,
	conduitInput: SystemMessage | undefined,
): Turn => ({
	// A send keeps its turn, and the hand choices keyed by it, when the
	// server's row replaces the local copy.
	id: user.inputId ?? user.uuid,
	storeId: user.turnId ?? user.messageId,
	conduitInput,
	user,
	...emptyTurn(),
});

/**
 * Split a flat transcript into turns.
 *
 * A user message opens a turn and its first segment. A hand-back tool closes the
 * current segment, as does a result. Later activity opens another lazily.
 * Trailing assistant text stays in `reply`; a later non-text part folds it
 * back into activity, but only within the same open segment.
 *
 * @param processing whether the session is currently producing output — only
 *   the last turn can be live, according to its last segment's signal.
 */
export function segmentTurns(
	messages: ChatMessage[],
	processing: boolean,
): Turn[] {
	const turns: Turn[] = [];
	for (const [index, msg] of messages.entries()) {
		if (msg.type === "user") {
			turns.push(userTurn(msg, takeConduitInput(turns, messages[index - 1])));
			continue;
		}
		const conduitInput = conduitInputIn(msg);
		let turn = turns.at(-1);
		if (!turn || conduitInput) {
			// Conduit's own input, or a transcript that opens mid-turn (history
			// trimmed above the prompt).
			turn = {
				id: `turn-${msg.uuid}`,
				storeId: msg.turnId,
				conduitInput,
				...emptyTurn(),
			};
			turns.push(turn);
			if (conduitInput) continue;
		}
		let segment = turn.segments.at(-1);
		if (segment === undefined) continue;
		if (msg.type === "system" && !isCompaction(msg)) {
			turn.notices.push(msg);
			continue;
		}
		if (msg.type === "result") {
			turn.segments[turn.segments.length - 1] = { ...segment, end: msg };
			continue;
		}
		if (
			isCompaction(msg) &&
			turn.segments.every(
				(segment) =>
					segment.activity.length === 0 &&
					segment.reply.length === 0 &&
					!segment.handBack &&
					segment.end === undefined,
			)
		) {
			turn.preface.push(msg);
			continue;
		}
		if (segment.end !== undefined) {
			segment = { activity: [], reply: [] };
			turn.segments.push(segment);
		}
		if (msg.type === "tool" && isHandBack(msg)) {
			turn.segments[turn.segments.length - 1] = {
				...segment,
				end: msg,
				handBack: msg,
			};
		} else appendActivity(segment, msg);
	}
	// A queued prompt waits in the tray, so the transcript's last turn is the live one.
	const last = turns.at(-1);
	// A closed segment is the only thing that settles a turn, and a closed
	// segment can never receive more work — the types see to that. So a result
	// mid-turn no longer strands the transcript: the next part opens a fresh
	// segment and the turn reads as live again.
	if (last) last.live = turnPhase(last, processing, true) === "live";
	for (const turn of turns) {
		if (
			turn.segments.some(
				(segment) =>
					segment.activity.length > 0 ||
					segment.reply.length > 0 ||
					segment.handBack,
			)
		)
			continue;
		// The row can report compaction before the turn counts as live. Its
		// transient notice still belongs only in the opening rule in that gap.
		if (turn.notices.some((notice) => notice.compaction === "started")) {
			turn.opening = "compacting";
			turn.notices = turn.notices.filter(
				(notice) => notice.compaction !== "started",
			);
		} else if (turn.live) {
			turn.opening =
				turn.preface.length > 0 || turn.notices.length > 0
					? "working"
					: "sending";
		}
	}
	return turns;
}

/** Latest reported usage remains available even when later work is running. */
export function lastResult(turn: Turn): ResultMessage | undefined {
	for (let i = turn.segments.length - 1; i >= 0; i--) {
		const end = turn.segments[i]?.end;
		if (end?.type === "result") return end;
	}
	return undefined;
}

/** The newest message id in this turn no later than the selected reply. */
export function forkMessageIdAtReply(
	turn: Turn,
	reply: AssistantMessage,
): string | undefined {
	let messageId: string | undefined;
	for (const segment of turn.segments) {
		for (const part of segment.activity) {
			if ("messageId" in part && part.messageId) messageId = part.messageId;
		}
		for (const part of segment.reply) {
			if (part.messageId) messageId = part.messageId;
			if (part === reply) return messageId;
		}
		if (segment.handBack?.messageId) messageId = segment.handBack.messageId;
		if (segment.end?.messageId) messageId = segment.end.messageId;
	}
	return undefined;
}

const VERBS: Record<string, [past: string, present: string]> = {
	Read: ["Read", "Reading"],
	Edit: ["Edited", "Editing"],
	Write: ["Wrote", "Writing"],
	Bash: ["Ran", "Running"],
	Grep: ["Searched", "Searching"],
	Glob: ["Listed", "Listing"],
	LSP: ["Inspected", "Inspecting"],
	WebFetch: ["Fetched", "Fetching"],
	WebSearch: ["Searched", "Searching"],
	Task: ["Delegated", "Delegating"],
	Skill: ["Loaded", "Loading"],
	AskUserQuestion: ["Asked", "Asking"],
	ComputerUse: ["Used computer", "Using computer"],
	CreatePlan: ["Created plan", "Planning"],
	Delete: ["Deleted", "Deleting"],
	html_render: ["Rendered", "Rendering"],
	html_preview: ["Previewed", "Previewing"],
};

export function toolVerb(
	tool: ToolMessage,
	tense: "past" | "present" = "past",
): string {
	const verb = VERBS[tool.name];
	if (verb) return tense === "past" ? verb[0] : verb[1];
	return tense === "past" ? tool.name : `${tool.name}…`;
}

const isToolRefs = Schema.is(ToolRefs);

/** What the tool's result names, once the daemon has stored it. */
function toolRefs(tool: ToolMessage): ToolRefs | undefined {
	const refs = tool.metadata?.["refs"];
	return isToolRefs(refs) ? refs : undefined;
}

/** The page an html_render call published. */
export function toolPageId(tool: ToolMessage): string | undefined {
	const refs = toolRefs(tool);
	return refs?._tag === "page" ? refs.pageId : undefined;
}

/** The preview an html_preview call took. */
export function toolPreviewId(tool: ToolMessage): string | undefined {
	const refs = toolRefs(tool);
	return refs?._tag === "preview" ? refs.previewId : undefined;
}

/** The segment's published pages, in tool call order, each page once. */
export function segmentPageIds(segment: Segment): string[] {
	const ids = segment.activity.flatMap((part) => {
		const pageId = part.type === "tool" ? toolPageId(part) : undefined;
		return pageId === undefined ? [] : [pageId];
	});
	return [...new Set(ids)];
}

/** The tool's own one-line summary (file path, command, pattern…). */
export function toolSubject(tool: ToolMessage): string {
	if (tool.name === "html_render") {
		const input = ensureCanonical(tool.name, tool.input);
		const title = input.tool === "Unknown" ? input.raw["title"] : undefined;
		return typeof title === "string" ? title : "";
	}
	// html_preview's row names the page and the width it rendered at; the
	// title is optional, so a call without one shows only the width.
	if (tool.name === "html_preview") {
		const input = ensureCanonical(tool.name, tool.input);
		const raw = input.tool === "Unknown" ? input.raw : {};
		const width = `${typeof raw["width"] === "number" ? raw["width"] : PAGE_DESKTOP_COLUMN_PX} px`;
		return typeof raw["title"] === "string" && raw["title"] !== ""
			? `${raw["title"]} · ${width}`
			: width;
	}
	const progress = tool.metadata?.["progress"];
	if (
		tool.result === undefined &&
		tool.status !== "error" &&
		typeof tool.metadata?.["cursorToolType"] === "string" &&
		typeof progress === "string" &&
		progress
	)
		return progress;
	return (
		lookupSummarizer(tool.name).summarize(
			ensureCanonical(tool.name, tool.input),
			{},
		).subtitle ?? ""
	);
}

/** Short qualifiers a tool carries alongside its subject, such as which kind of
 *  subagent ran. Empty for most tools. */
export function toolTags(tool: ToolMessage): readonly string[] {
	return (
		lookupSummarizer(tool.name).summarize(
			ensureCanonical(tool.name, tool.input),
			{},
		).tags ?? []
	);
}

export function skillName(tool: ToolMessage): string {
	return skillNameFromTool(ensureCanonical(tool.name, tool.input), tool.result);
}

export function toolCommand(tool: ToolMessage): string | undefined {
	const canonicalTool = ensureCanonical(tool.name, tool.input);
	return canonicalTool.tool === "Bash" ? canonicalTool.command : undefined;
}

/** First non-empty line of markdown, stripped of leading syntax and truncated. */
export function firstLine(text: string, max = 90): string {
	const line =
		text
			.split("\n")
			.map((l) => l.replace(/^[#>*\-\s`]+/, "").trim())
			.find((l) => l.length > 0) ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

const THINKING_VERBS = [
	"Contemplating",
	"Architecting",
	"Brewing",
	"Calibrating",
	"Channeling",
	"Composing",
	"Computing",
	"Conjuring",
	"Constructing",
	"Crafting",
	"Crystallizing",
	"Debugging",
	"Deciphering",
	"Designing",
	"Distilling",
	"Drafting",
	"Engineering",
	"Evaluating",
	"Evolving",
	"Exploring",
	"Fabricating",
	"Formulating",
	"Generating",
	"Ideating",
	"Imagining",
	"Innovating",
	"Integrating",
	"Iterating",
	"Manifesting",
	"Mapping",
	"Materializing",
	"Modeling",
	"Navigating",
	"Optimizing",
	"Orchestrating",
	"Parsing",
	"Pondering",
	"Processing",
	"Projecting",
	"Prototyping",
	"Reasoning",
	"Refining",
	"Resolving",
	"Sculpting",
	"Shaping",
	"Simulating",
	"Sketching",
	"Solving",
	"Strategizing",
	"Structuring",
	"Synthesizing",
	"Theorizing",
	"Thinking",
	"Transforming",
	"Unraveling",
	"Visualizing",
	"Weaving",
];

/**
 * A verb with some personality for a thinking step. Drawn from the step's own
 * uuid rather than at random, so it stays put across re-renders instead of
 * flickering on every streamed token.
 */
export function thinkingVerb(part: ThinkingMessage): string {
	let hash = 0;
	for (let i = 0; i < part.uuid.length; i++) {
		hash = (hash * 31 + part.uuid.charCodeAt(i)) | 0;
	}
	return THINKING_VERBS[Math.abs(hash) % THINKING_VERBS.length] ?? "Thinking";
}

export function partLabel(part: ActivityPart): string {
	switch (part.type) {
		case "tool":
			return `${toolVerb(part)} ${toolSubject(part)}`.trim();
		case "thinking":
			if (part.done)
				return `Thought${part.duration ? ` for ${fmtDuration(part.duration)}` : ""}`;
			return `${thinkingVerb(part)}…`;
		case "assistant":
			return firstLine(part.rawText);
		case "system":
			return compactionLabel(part);
	}
}

/** "Compacted context · 180k → 42k, 138k saved" — or just the first half when
 *  the provider reported no sizes. */
export function compactionLabel(part: CompactionPart): string {
	const { preTokens: pre, postTokens: post } = part;
	if (pre === undefined || post === undefined) return "Compacted context";
	const saved = pre > post ? `, ${fmtTokens(pre - post)} saved` : "";
	return `Compacted context · ${fmtTokens(pre)} → ${fmtTokens(post)}${saved}`;
}

/** What the model is doing right now, for the live header. */
export function currentStepLabel(segment: Segment): string {
	if (segment.reply.length > 0) return "Replying…";
	const tail = segment.activity.at(-1);
	if (tail?.type === "tool" && tail.status === "running") {
		return `${toolVerb(tail, "present")} ${toolSubject(tail)}`.trim();
	}
	return tail ? "Thinking…" : "Starting…";
}

/**
 * Tools whose row in the expanded log carries a coloured rail. Loading a skill
 * or handing work to a subagent is a different kind of step than reading a file,
 * and the rail says so without breaking the log's rhythm the way the old
 * full-width cards did.
 */
export function isSoloTool(tool: ToolMessage): boolean {
	return tool.name === "Skill" || isSubagentToolName(tool.name);
}

/**
 * Counts behind the collapsed summary sentence. Files and pages are counted
 * uniquely; previews per call.
 */
export interface TurnStats {
	tools: number;
	thinking: number;
	reads: number;
	edits: number;
	searches: number;
	commands: number;
	fetches: number;
	previews: number;
	pages: number;
	skills: number;
	subagents: number;
	others: number;
	compactions: number;
}

export function turnStats(segment: Segment): TurnStats {
	const read = new Set<string>();
	const edited = new Set<string>();
	// A call that published nothing yet still counts, as its own page.
	const pages = new Set<string>();
	const stats: TurnStats = {
		tools: 0,
		thinking: 0,
		reads: 0,
		edits: 0,
		searches: 0,
		commands: 0,
		fetches: 0,
		previews: 0,
		pages: 0,
		skills: 0,
		subagents: 0,
		others: 0,
		compactions: 0,
	};
	for (const part of segment.activity) {
		if (part.type === "thinking") {
			stats.thinking++;
			continue;
		}
		if (part.type === "system") {
			stats.compactions++;
			continue;
		}
		if (part.type !== "tool") continue;
		stats.tools++;
		const canonicalTool = ensureCanonical(part.name, part.input);
		switch (canonicalTool.tool) {
			case "Read":
				read.add(canonicalTool.filePath);
				break;
			case "Edit":
			case "Write":
				edited.add(canonicalTool.filePath);
				break;
			case "Bash":
				stats.commands++;
				break;
			case "Grep":
			case "Glob":
			case "LSP":
				stats.searches++;
				break;
			case "WebFetch":
			case "WebSearch":
				stats.fetches++;
				break;
			case "Skill":
				stats.skills++;
				break;
			case "Task":
				stats.subagents++;
				break;
			default:
				if (part.name === "html_render") pages.add(toolPageId(part) ?? part.id);
				else if (part.name === "html_preview") stats.previews++;
				else if (isSubagentToolName(part.name)) stats.subagents++;
				else stats.others++;
		}
	}
	stats.reads = read.size;
	stats.edits = edited.size;
	stats.pages = pages.size;
	return stats;
}

export function plural(n: number, one: string, many = `${one}s`): string {
	if (n === 0) return "";
	return `${n} ${n === 1 ? one : many}`;
}

/**
 * Counts the turn's work, including skills. Compactions keep their own marker.
 */
export function countsPhrase(s: TurnStats): string {
	const parts = [
		plural(s.reads, "read"),
		plural(s.searches, "search", "searches"),
		plural(s.edits, "edit"),
		plural(s.commands, "command"),
		plural(s.fetches, "fetch", "fetches"),
		plural(s.previews, "preview"),
		plural(s.pages, "page"),
		plural(s.skills, "skill"),
		plural(s.subagents, "subagent"),
		plural(s.others, "other"),
	].filter(Boolean);
	if (parts.length > 0) return parts.join(" · ");
	if (s.thinking > 0) return plural(s.thinking, "thought");
	return s.compactions > 0 ? "" : "no tools";
}

export function fmtClock(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	const sec = String(seconds % 60).padStart(2, "0");
	if (minutes < 60) return `${minutes}:${sec}`;
	return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${sec}`;
}

export function fmtDuration(ms: number): string {
	// Fast tools really do finish in single-digit milliseconds. Rendering those
	// as "0.0s" reads like a broken clock, so sub-second spans keep their unit.
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
	const minutes = Math.floor(ms / 60_000);
	const sec = Math.floor((ms % 60_000) / 1000);
	return `${minutes}m ${sec}s`;
}

/** A stamped result closes the segment even if background tasks finish later. */
export function latestStamp(segment: Segment): number | undefined {
	let end = segment.end?.createdAt;
	if (end !== undefined) return end;
	for (const part of segment.activity) {
		for (const stamp of [
			part.createdAt,
			part.type === "system" ? undefined : part.endedAt,
		]) {
			if (stamp !== undefined) end = Math.max(end ?? stamp, stamp);
		}
	}
	for (const reply of segment.reply) {
		if (reply.createdAt !== undefined)
			end = Math.max(end ?? reply.createdAt, reply.createdAt);
	}
	return end;
}

/** When the segment's first stamped part arrived. */
export function firstStamp(segment: Segment): number | undefined {
	for (const part of [...segment.activity, ...segment.reply]) {
		if (part.createdAt !== undefined) return part.createdAt;
	}
	return segment.handBack?.createdAt ?? segment.end?.createdAt;
}

/** Opening compaction, approval waits and segment gaps stay out of the clock. */
export function workingTime(
	turn: Turn,
	now: number,
	until?: number,
): number | undefined {
	const timing = turn.user?.turnTiming;
	const startedAt = timing?.startedAt ?? turn.user?.createdAt;
	if (startedAt === undefined) return undefined;
	const start = Math.max(
		startedAt,
		turn.preface.at(-1)?.createdAt ?? startedAt,
	);
	const endedAt = timing?.endedAt;
	let end = turn.live ? now : endedAt;
	for (const segment of turn.segments) {
		// Work must start after the persisted end to establish a wake.
		// Late completion accounting for pre-existing work cannot extend it.
		if (
			endedAt !== undefined &&
			![...segment.activity, ...segment.reply, segment.handBack].some(
				(part) => part?.createdAt !== undefined && part.createdAt > endedAt,
			)
		)
			continue;
		// Settled wakes still need a confirmed end; late tool updates cannot
		// extend the boundary of unfinished work.
		const stamp =
			endedAt === undefined ? latestStamp(segment) : segment.end?.createdAt;
		if (stamp !== undefined) end = Math.max(end ?? stamp, stamp);
	}
	if (end === undefined) return undefined;
	if (until !== undefined) end = Math.min(end, until);
	let duration = Math.max(0, end - start);
	const waits: { from: number; to?: number }[] = [...(timing?.waits ?? [])];
	for (const [index, segment] of turn.segments.entries()) {
		const previous = turn.segments[index - 1];
		if (previous === undefined) continue;
		const from = latestStamp(previous);
		const to = firstStamp(segment);
		if (from !== undefined && to !== undefined && to > from)
			waits.push({ from, to });
	}
	// Parallel prompts can overlap; time already subtracted is skipped.
	let waitedUntil = start;
	waits.sort((a, b) => a.from - b.from);
	for (const wait of waits) {
		const to = Math.min(wait.to ?? end, end);
		duration -= Math.max(0, to - Math.max(wait.from, waitedUntil));
		waitedUntil = Math.max(waitedUntil, to);
	}
	return duration;
}

export function isPaused(turn: Turn): boolean {
	const timing = turn.user?.turnTiming;
	return (
		timing?.endedAt === undefined &&
		(timing?.waits ?? []).some((wait) => wait.to === undefined)
	);
}

/**
 * Where the segment's work ends: the reply, a hand-back, or — while live — now.
 * A settled turn falls back to the last thing that carries a stamp.
 */
function segmentEnd(
	segment: Segment,
	turn: Turn,
	final: boolean,
	now: number,
): number {
	const last = segment.activity.at(-1);
	const lastEnded = last?.type === "system" ? undefined : last?.endedAt;
	const lastStamp = Math.max(lastEnded ?? 0, last?.createdAt ?? now);
	// A live turn's work is still running — unless the reply has started, in
	// which case it is already over and must stop there. Without that boundary
	// the segment grows for as long as the reply streams and then snaps back
	// when the result lands.
	return (
		segment.reply[0]?.createdAt ??
		segment.handBack?.createdAt ??
		(final && turn.live
			? now
			: Math.max(segment.end?.createdAt ?? 0, lastStamp))
	);
}

/**
 * How long each step itself took. A step that reports its own completion is
 * measured by that; the rest run until the next step starts, which is the only
 * signal available for thinking and for anything still in flight.
 *
 * Own-span first matters because tools dispatched together start milliseconds
 * apart and then run concurrently — charging each one only the gap to its
 * sibling reports 0.0s for work that took seconds.
 *
 * A compaction is a boundary, not work, so it always measures 0. It needs no
 * stamp of its own, but when it has one the step before it ends there.
 *
 * `undefined` when any step lacks a timestamp: durations are never guessed.
 */
export function stepDurations(
	segment: Segment,
	turn: Turn,
	final: boolean,
	now: number,
): number[] | undefined {
	const { activity } = segment;
	if (activity.some((p) => p.type !== "system" && p.createdAt === undefined)) {
		return undefined;
	}
	// Where each step's successor starts, filled back to front so an unstamped
	// compaction hands its slot on to whatever follows it.
	const nextStart: number[] = [];
	let next = segmentEnd(segment, turn, final, now);
	for (let i = activity.length - 1; i >= 0; i--) {
		nextStart[i] = next;
		next = activity[i]?.createdAt ?? next;
	}
	return activity.map((part, i) => {
		if (part.type === "system") return 0;
		const createdAt = part.createdAt;
		if (createdAt === undefined) return 0;
		if (part.endedAt !== undefined && part.endedAt > createdAt)
			return part.endedAt - createdAt;
		return Math.max(0, (nextStart[i] ?? createdAt) - createdAt);
	});
}

/**
 * Relative work widths. Waiting for a hand-back is not model work. Unknown
 * durations fall back to equal widths; tooltips retain the actual durations.
 */
export function stepWeights(
	segment: Segment,
	turn: Turn,
	final: boolean,
	now: number,
): number[] {
	const durations = stepDurations(segment, turn, final, now);
	return segment.activity.map((part, i) =>
		part.type === "tool" && isHandBack(part)
			? 0
			: durations
				? Math.max(300, durations[i] ?? 0)
				: 1,
	);
}

/**
 * Percentage coordinates shared by the strip and overlays such as message pins.
 * Gaps and compaction seams are included here, never added by the DOM. Physical
 * minimums keep short steps visible and reserve room for hand-back markers.
 */
export function stripLayout(
	segment: Segment,
	turn: Turn,
	final: boolean,
	now: number,
	trackWidth = 1000,
): { left: number; width: number }[] {
	const count = segment.activity.length;
	if (count === 0) return [];
	const pixels = trackWidth || 1000;
	// Dense strips spend at most 15% of their width on gaps.
	const gap = Math.min(200 / pixels, 15 / Math.max(1, count - 1));
	const available = 100 - gap * (count - 1);
	const floors = segment.activity.map((part) =>
		part.type === "system"
			? 200 / pixels
			: part.type === "tool" && isHandBack(part)
				? // A 12px question face and its ring leave 4px of the band exposed.
					1800 / pixels
				: Math.max(0.35, 200 / pixels),
	);
	const floorTotal = floors.reduce((sum, floor) => sum + floor, 0);
	const scale = Math.min(1, available / floorTotal);
	const weights = stepWeights(segment, turn, final, now).map((weight, i) =>
		segment.activity[i]?.type === "system" ? 0 : weight,
	);
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	const remaining = available - floorTotal * scale;
	let left = 0;
	return weights.map((weight, i) => {
		const width =
			(floors[i] ?? 0) * scale +
			(total === 0 ? remaining / count : (remaining * weight) / total);
		const position = { left, width: i === count - 1 ? 100 - left : width };
		left += width + gap;
		return position;
	});
}

export interface TurnEconomics {
	duration?: number;
	cost?: number;
	tokensIn?: number;
	tokensOut?: number;
	/** Present only when the provider reported a context window — never guessed. */
	context?: { used: number; window: number; pct: number };
	contextWithoutCapacity?: number;
}

/**
 * What the turn cost, and how full the context was when it finished. Context
 * used is the final call's fresh input plus everything read from and written to
 * cache; tokens sum the reported usage across segments. A missing or non-positive
 * capacity shows positive, explicitly reported occupancy alone.
 */
export function economics(turn: Turn, now: number): TurnEconomics {
	const result = lastResult(turn);
	const duration = workingTime(turn, now);
	const window = result?.context_window;
	const used =
		result?.contextTokens ??
		(result &&
		(result.inputTokens !== undefined || result.cacheRead !== undefined)
			? (result.inputTokens ?? 0) +
				(result.cacheRead ?? 0) +
				(result.cacheWrite ?? 0)
			: undefined);
	let tokensIn: number | undefined;
	let tokensOut: number | undefined;
	for (const segment of turn.segments) {
		const end = segment.end;
		if (end?.type !== "result") continue;
		if (end.inputTokens !== undefined)
			tokensIn = (tokensIn ?? 0) + end.inputTokens;
		if (end.outputTokens !== undefined)
			tokensOut = (tokensOut ?? 0) + end.outputTokens;
	}
	return {
		...((window === undefined || window <= 0) &&
		result?.contextTokens !== undefined &&
		result.contextTokens > 0
			? { contextWithoutCapacity: result.contextTokens }
			: {}),
		...(duration !== undefined ? { duration } : {}),
		...(result?.cost !== undefined ? { cost: result.cost } : {}),
		...(tokensIn !== undefined ? { tokensIn } : {}),
		...(tokensOut !== undefined ? { tokensOut } : {}),
		...(used !== undefined && window !== undefined && window > 0
			? {
					context: {
						used,
						window,
						pct: Math.min(100, Math.round((used / window) * 100)),
					},
				}
			: {}),
	};
}

export function fmtTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}
