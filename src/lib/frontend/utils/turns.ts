// A turn is one user prompt, everything the model did in response, and its
// reply segments. The transcript renders one activity panel for the whole turn.

import type { SessionResume } from "../../contracts/limit-recovery.js";
import { PAGE_DESKTOP_COLUMN_PX } from "../../contracts/page-constants.js";
import { skillNameFromTool } from "../../skill-recognition.js";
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

export type TurnLogEntry =
	| { kind: "step"; uuid: string; index: number; part: ActivityPart }
	| { kind: "resumed"; uuid: string; index: number; resume: SessionResume };

export interface Turn {
	id: string;
	/** Durable turns.id; absent for display-only placeholders. */
	storeId?: string | undefined;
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

/** Earlier replies become steps once more work follows; only the last reply
 * stays outside the panel. Segment boundaries still own phase and timing. */
export function turnLog(
	turn: Turn,
	resumes: ReadonlyMap<string, readonly SessionResume[]> = new Map(),
): {
	segment: Segment;
	entries: TurnLogEntry[];
	handBacks: ToolMessage[];
	resumedParts: ReadonlySet<string>;
} {
	const activity: ActivityPart[] = [];
	const handBacks: ToolMessage[] = [];
	const last = turn.segments.at(-1);
	for (const segment of turn.segments) {
		activity.push(...segment.activity);
		if (segment !== last) activity.push(...segment.reply);
		const handBack = segment.handBack;
		if (!handBack) continue;
		handBacks.push(handBack);
		activity.push(handBack);
	}
	const segment: Segment =
		last?.end === undefined
			? { activity, reply: [...(last?.reply ?? [])] }
			: {
					activity,
					reply: last.reply,
					end: last.end,
					...(last.handBack && isOpenHandBack(last.handBack)
						? { handBack: last.handBack }
						: {}),
				};
	const entries: TurnLogEntry[] = [];
	const resumedParts = new Set<string>();
	const addResumes = (uuid: string, index: number) => {
		for (const [i, resume] of (resumes.get(uuid) ?? []).entries()) {
			entries.push({
				kind: "resumed",
				uuid: `resume-${uuid}-${i}`,
				index,
				resume,
			});
			resumedParts.add(uuid);
		}
	};
	for (const [index, part] of activity.entries()) {
		addResumes(part.uuid, index);
		entries.push({ kind: "step", uuid: part.uuid, index, part });
	}
	// A wake may produce only a reply, with no new activity step to carry its
	// divider. It still belongs to this turn's log, before that trailing reply.
	if (turn.segments.length > 1) {
		for (const part of segment.reply) addResumes(part.uuid, activity.length);
	}
	return { segment, entries, handBacks, resumedParts };
}

/** AskUserQuestion or ExitPlanMode: the model stops and waits for the user. */
export function isHandBack(tool: ToolMessage): boolean {
	return tool.name === "AskUserQuestion" || tool.name === "ExitPlanMode";
}

/** Async questions remain answerable after the runner finishes, until answered or dismissed. */
export function isOpenHandBack(
	tool: ToolMessage,
	question?: Pick<QuestionRequest, "delivery"> | null,
): boolean {
	if (!isHandBack(tool)) return false;
	if (tool.status === "pending" || tool.status === "running") return true;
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
	for (const msg of messages) {
		if (msg.type === "user") {
			turns.push({
				// A send keeps its turn, and the hand choices keyed by it, when the
				// server's row replaces the local copy.
				id: msg.inputId ?? msg.uuid,
				storeId: msg.turnId ?? msg.messageId,
				user: msg,
				preface: [],
				segments: [{ activity: [], reply: [] }],
				notices: [],
				live: false,
			});
			continue;
		}
		let turn = turns.at(-1);
		if (!turn) {
			// Transcript opens mid-turn (history trimmed above the prompt).
			turn = {
				id: `turn-${msg.uuid}`,
				storeId: msg.turnId,
				preface: [],
				segments: [{ activity: [], reply: [] }],
				notices: [],
				live: false,
			};
			turns.push(turn);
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

/** The page an html_render call published, once the daemon has stored it. */
export function toolPageId(tool: ToolMessage): string | undefined {
	const pageId = tool.metadata?.["pageId"];
	return tool.name === "html_render" && typeof pageId === "string"
		? pageId
		: undefined;
}

/** The preview an html_preview call took, once the daemon has stored it. */
export function toolPreviewId(tool: ToolMessage): string | undefined {
	const previewId = tool.metadata?.["previewId"];
	return tool.name === "html_preview" && typeof previewId === "string"
		? previewId
		: undefined;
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
		tool.outcome !== "failed" &&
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
	if (
		tail?.type === "tool" &&
		(tail.status === "running" || tail.status === "pending")
	) {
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

function firstStamp(segment: Segment): number | undefined {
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

/** How long a task just off the live list waits for its outcome. */
export const LAUNCH_SETTLE_MS = 3_000;

export type LaunchOutcome = "completed" | "failed" | "stopped";

export type LaunchState =
	| { readonly kind: "foreground" }
	| { readonly kind: "running" }
	| { readonly kind: "finished"; readonly outcome: LaunchOutcome }
	| { readonly kind: "gone" };

/** What a step that launched a background task shows about that task. */
export interface LaunchRow {
	readonly state: LaunchState;
	/** What a running task is doing now, e.g. "Running pnpm test". */
	readonly step?: string;
	/** How long it has run, or ran. Absent when the SDK gave no way to know. */
	readonly time?: number;
	readonly tokens?: number;
	readonly toolCalls?: number;
	/** Live tasks this task started (a shell inside an agent). */
	readonly nested: number;
}

/**
 * The launching row for a tool call that started an SDK task, or undefined for
 * any other tool. `live` is the root session's live background tasks: the SDK
 * keeps one list per Claude process, so a Child Session reads its root's.
 * An outcome wins over the list, which is in no order with start and finish
 * messages; without one, a backgrounded task off the list is no longer running.
 * `listedAt` is when the task was last seen on the list: the SDK drops a task
 * just before its outcome, which arrives on another feed, so a task that has
 * just left the list still reads running for LAUNCH_SETTLE_MS.
 */
export function launchRow(
	tool: ToolMessage,
	live: readonly {
		readonly id: string;
		readonly parentTaskId?: string | undefined;
	}[],
	now: number,
	listedAt?: number,
): LaunchRow | undefined {
	const meta = tool.metadata ?? {};
	const taskId = meta["providerTaskId"];
	if (typeof taskId !== "string") return undefined;
	const num = (key: string) => {
		const value = meta[key];
		return typeof value === "number" ? value : undefined;
	};
	const outcome = meta["outcome"];
	const state: LaunchState =
		meta["backgrounded"] !== true
			? { kind: "foreground" }
			: outcome === "completed" || outcome === "failed" || outcome === "stopped"
				? { kind: "finished", outcome }
				: live.some((task) => task.id === taskId) ||
						(listedAt !== undefined && now - listedAt < LAUNCH_SETTLE_MS)
					? { kind: "running" }
					: { kind: "gone" };
	const startedAt = num("taskStartedAt");
	const endTime = num("endTime");
	const paused = num("pausedMs") ?? 0;
	const time =
		state.kind === "running"
			? startedAt === undefined
				? undefined
				: Math.min(now, num("pausedAt") ?? now) - startedAt - paused
			: (num("taskDurationMs") ??
				(endTime === undefined || startedAt === undefined
					? undefined
					: endTime - startedAt - paused));
	const currentStep = meta["currentStep"] ?? meta["activeToolName"];
	const lastTool = meta["lastToolName"];
	const step =
		typeof currentStep === "string" && currentStep !== toolSubject(tool)
			? currentStep
			: typeof lastTool === "string"
				? lastTool
				: undefined;
	const tokens = num("taskTotalTokens") ?? num("totalTokens");
	const toolCalls = num("taskToolUses") ?? num("toolUses");
	return {
		state,
		...(state.kind === "running" && step ? { step } : {}),
		...(time !== undefined ? { time: Math.max(0, time) } : {}),
		...(tokens ? { tokens } : {}),
		...(toolCalls ? { toolCalls } : {}),
		nested: live.filter((task) => task.parentTaskId === taskId).length,
	};
}

/**
 * The live tasks a turn launched, nested tasks included: what its "N running"
 * pill counts and which launching steps keep breathing. A launched task counts
 * while its row reads running; a nested task counts while it is on the list and
 * its parent chain reaches a task this turn launched, whether or not that task
 * still runs. Direct launches use the same observed settle window as their rows.
 */
export function liveLaunchedTasks(
	turn: Turn,
	live: readonly {
		readonly id: string;
		readonly parentTaskId?: string | undefined;
		readonly ancestorTaskIds?: readonly string[] | undefined;
	}[],
	now: number,
	listedAt?: ReadonlyMap<string, number>,
): ReadonlySet<string> {
	const launches = turn.segments.flatMap((segment) =>
		segment.activity.flatMap((part) => {
			if (part.type !== "tool") return [];
			const taskId = part.metadata?.["providerTaskId"];
			return typeof taskId === "string" ? [{ taskId, tool: part }] : [];
		}),
	);
	const launched = new Set(launches.map(({ taskId }) => taskId));
	const running = launches.flatMap(({ taskId, tool }) =>
		launchRow(tool, live, now, listedAt?.get(taskId))?.state.kind === "running"
			? [taskId]
			: [],
	);
	const parents = new Map(live.map((task) => [task.id, task.parentTaskId]));
	const nested = live.flatMap((task) => {
		if (launched.has(task.id)) return [];
		if (task.ancestorTaskIds?.some((parent) => launched.has(parent)))
			return [task.id];
		const seen = new Set([task.id]);
		for (let parent = task.parentTaskId; parent && !seen.has(parent); ) {
			if (launched.has(parent)) return [task.id];
			seen.add(parent);
			parent = parents.get(parent);
		}
		return [];
	});
	return new Set([...running, ...nested]);
}

export function launchStatus(state: LaunchState): string {
	switch (state.kind) {
		case "foreground":
		case "running":
			return "running";
		case "finished":
			return state.outcome === "completed" ? "done" : state.outcome;
		case "gone":
			return "no longer running";
	}
}

/** "done · 18s"; a running task shows only its time, which ticks live. */
export function launchMeta(row: LaunchRow): string {
	return [
		row.state.kind === "running" ? "" : launchStatus(row.state),
		row.time === undefined ? "" : fmtDuration(row.time),
	]
		.filter(Boolean)
		.join(" · ");
}

/** "24k tokens · 6 tools": what the task used, the first thing to go when narrow. */
export function launchUsage(row: LaunchRow): string {
	return [
		row.tokens === undefined ? "" : `${fmtTokens(row.tokens)} tokens`,
		plural(row.toolCalls ?? 0, "tool"),
	]
		.filter(Boolean)
		.join(" · ");
}

export function fmtTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}
