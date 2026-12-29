<!-- The turn head keeps counts and duration above a shared activity strip.
     Usage holds the bill and notable events; Tasks lists the tasks the turn launched.
     Resting on the turn prefetches tool details; a strip tap opens its log row. -->
<script module lang="ts">
	import { selection as appSelection } from "../../stores/selection.svelte.js";
	import type { BackgroundTask } from "../../../shared-types.js";
	/**
	 * A stuck Stop waits for a confirm (8.4) and names the tasks closing would end; no tasks means
	 * unknown. A held close (a refresh, 2897) asks the same way, on a live or settled turn.
	 */
	export type RunLabel =
		| { kind: "working" }
		| { kind: "woken"; task?: string }
		| { kind: "stopping"; stuck?: { readonly tasks?: readonly BackgroundTask[] } }
		| { kind: "closing"; stuck: { readonly tasks?: readonly BackgroundTask[] } };
</script>

<script lang="ts">
	import { onDestroy, tick, untrack } from "svelte";
	import type { ComponentProps, Snippet } from "svelte";
	import { assertNever } from "../../../utils.js";
	import SurfacingAskContext, { type AskState } from "./SurfacingAskContext.svelte";
	import type { CategorySet } from "../../../contracts/category-set.js";
	import type { MessageSurfacingStatus, MessageSurfacingPreferences } from "../../../contracts/message-surfacing.js";
	import { numberTurnMessages } from "../../../turn-message-numbers.js";
	import { TurnRecapState } from "../../stores/turn-recap.svelte.js";
	import SurfacingSummary from "./SurfacingSummary.svelte";
	import { messageSurfacing, sessionJevEnabled, updateMessageSurfacing } from "../../stores/message-surfacing.svelte.js";
	import { createTurnPanel, landTurnTarget, type TurnPanelState } from "../../stores/turn-panel.svelte.js";
	import { repositionWithoutController, turnTargetTop, turnHeadInset, type ScrollController } from "../../stores/scroll-controller.svelte.js";
	import { findSession } from "../../stores/session.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { stopCounts } from "../../utils/turn-stops.js";
	import { canOpenSurfaceMessage, surfaceTurn, surfaceKey, type CardSelection, type SurfaceLevel, type SurfacePart, type SurfacePin } from "../../utils/surface-turn.js";
	import SurfacingCard, { type ReadState, type SurfacingRegions } from "./SurfacingCard.svelte";
	import SurfacingMessageCard from "./SurfacingMessageCard.svelte";
	import { MARK_GLYPHS, SurfacingFeedback } from "../../stores/surfacing-feedback.svelte.js";
	import SurfacingMarkActions from "./SurfacingMarkActions.svelte";
	import SurfacingMarkWhy from "./SurfacingMarkWhy.svelte";
	import { insertComposerReference, messageReplies, removeComposerReference, type ReplyReference } from "../input/composer-reference.svelte.js";
	import { clock, serverNow } from "../../stores/clock.svelte.js";
	import { reveal } from "../../stores/reveal.svelte.js";
	import { pendingQuestionFor } from "../../stores/permissions.svelte.js";
	import { primaryTranscript, type TranscriptView } from "../../stores/transcript.svelte.js";
	import { getCurrentSessionId } from "../../stores/router.svelte.js";
	import { shownCut, toolDetails } from "../../stores/tool-details.js";
	import { backgroundTaskText } from "../../../shared-types.js";
	import { canStopTasks, confirmStuckStop, keepTasks, stopBackgroundTasks } from "../session/background-tasks.svelte.js";
	import { TASK_GROUP_LOOKS, taskKind } from "../../utils/task-kinds.js";
	import type { TaskGroup } from "../../../root-tasks.js";
	import type { ModelExecution, ToolMessage, UserMessage } from "../../types.js";
	import Button from "../ui/Button.svelte";
	import Badge from "../ui/Badge.svelte";
	import Icon from "../ui/Icon.svelte";
	import ConduitMark from "../ui/ConduitMark.svelte";
	import Tooltip from "../ui/Tooltip.svelte";
	import {
		continuationTime,
		countsPhrase,
		currentStepLabel,
		economics,
		fmtDuration,
		isAnsweredQuestion,
		isHandBack,
		isOpenHandBack,
		plural,
		stepDurations,
		stripLayout,
		toolPreviewId,
		type Continuation,
		type Segment,
		type TranscriptMark,
		type Turn,
		type TurnLogEntry,
		turnStats,
		workingTime,
	} from "../../utils/turns.js";
	import { hasTasks, launchRow, NO_TASKS, type TurnTasks } from "../../utils/turn-tasks.js";
	import ActivityRow from "./ActivityRow.svelte";
	import BrowserVisitRow from "./BrowserVisitRow.svelte";
	import ActivityStrip from "./ActivityStrip.svelte";
	import TurnLog from "./TurnLog.svelte";
	import AnswerMessage from "./AnswerMessage.svelte";
	import ContinuationRow from "./ContinuationRow.svelte";
	import TurnShowBar from "./TurnShowBar.svelte";
	import TurnDiff from "../diff/TurnDiff.svelte";
	import TurnUsage from "./TurnUsage.svelte";
	import TurnQa from "./TurnQa.svelte";
	import { focusDock } from "../input/QuestionDock.svelte";
	import { answersInDock } from "../../utils/question-outcome.js";
	import TurnTasksTab from "./TurnTasksTab.svelte";
	import { turnLog } from "../../utils/turns.js";
	import AssistantHeader from "./AssistantHeader.svelte";

	let { view = primaryTranscript, scrollRoot, turn, segment, final, entries, continuations = [], renderResume, runLabel = { kind: "working" }, tasks = NO_TASKS, sessionId, forkMessageId, modelExecution, providerId, turnUser, onsummarize, onreposition = (step) => repositionWithoutController(scrollRoot, step), numbered = false, latestTurn = true, newestSettledTurn = latestTurn, surfacing, surfacingRegions = {}, onSurfacingShortcut, onMessagesRead, onReplyToAsk, hasRecap = false, panel = createTurnPanel({
		get viewId() { return view.id; },
		get sessionId() { return sessionId; }, get turn() { return turn; }, get hasTasks() { return hasTasks(tasks); },
		get jev() { return surfacingActive; }, get processing() { return turn.live; },
		get latestTurn() { return latestTurn; }, get newestSettledTurn() { return newestSettledTurn; },
		get status() { return surfacingConfig.status; }, get categorySet() { return surfacingConfig.categorySet; },
	}) }: {
		panel?: TurnPanelState;
		turn: Turn;
		/** The turn's user message where the conversation's Head can move; see AssistantHeader. */
		turnUser?: UserMessage | undefined;
		runLabel?: RunLabel | undefined;
		segment: Segment;
		final: boolean;
		entries?: readonly TurnLogEntry[];
		/** The work after each Answer message, from turnLog; the strip still covers it. */
		continuations?: readonly Continuation[];
		renderResume?: Snippet<[TranscriptMark]>;
		/** The tasks this turn launched, read once by the turn card. */
		tasks?: TurnTasks;
		view?: TranscriptView;
		scrollRoot?: HTMLElement | undefined;
		sessionId?: string | undefined;
		forkMessageId?: string | undefined;
		modelExecution?: ModelExecution | undefined;
		providerId?: string | undefined;
		onsummarize?: (() => void) | undefined;
		onreposition?: ScrollController["reposition"] | undefined;
		numbered?: boolean;
		latestTurn?: boolean;
		newestSettledTurn?: boolean;
		surfacing?: { status: MessageSurfacingStatus; categorySet: CategorySet };
		surfacingRegions?: SurfacingRegions;
		hasRecap?: boolean;
		onSurfacingShortcut?: (key: string) => boolean | undefined;
		onMessagesRead?: (partIds: readonly string[], read: boolean) => Promise<void>;
		onReplyToAsk?: (reference: ReplyReference, text?: string) => void;
	} = $props();
	const transcript = $derived(view.chat.transcript);

	const fullLog = $derived(panel.view.kind === "open" && panel.view.view.kind === "show" && panel.view.view.stop === "log");
	const usage = $derived(panel.view.kind === "open" && panel.view.view.kind === "usage");
	const qa = $derived(panel.view.kind === "open" && panel.view.view.kind === "qa");
	const tasksTab = $derived(panel.view.kind === "open" && panel.view.view.kind === "tasks");
	// Like the kept log rows, Q&A retains unfinished answers when changing views; Tasks keeps its place too.
	let qaMounted = $state(false);
	let tasksMounted = $state(false);
	$effect(() => { if (qa) qaMounted = true; });
	$effect(() => { if (tasksTab) tasksMounted = true; });
	type StripInteraction = Parameters<NonNullable<ComponentProps<typeof ActivityStrip>["oninteraction"]>>[0];
	type CardSlot = NonNullable<ComponentProps<typeof ActivityStrip>["cardSlot"]>;
	let stripInteraction = $state<StripInteraction>({ hovered: null, scrubbing: false });
	let stripWidth = $state(0);
	let citedStep = $state<string | null>(null);
	let panelEl = $state<HTMLDivElement | undefined>();
	let turnDiffOpen = $state(false);
	/** A shell step's writes show only in its turn's diff, so the step opens that. */
	async function openTurnDiff() {
		turnDiffOpen = true;
		await tick();
		const diff = panelEl?.querySelector<HTMLElement>('[data-testid="turn-diff"]');
		if (diff) await repositionTarget(diff);
	}
	/** A Head chip shows Tasks at its group, or with Finished open, and brings that into view. */
	async function jumpToTasks(at: TaskGroup | "finished") {
		panel.tasks(at === "finished" ? at : undefined);
		await tick();
		const selector = at === "finished" ? '[data-testid="turn-tasks-finished"]' : `[data-testid="turn-tasks-group"][data-kind="${at}"]`;
		const target = panelEl?.querySelector<HTMLElement>(selector);
		if (target) await repositionTarget(target);
	}
	let headTooltip = $state(false);
	$effect(() => {
		const element = panelEl;
		if (!element || !fullLog) return;
		const head = element.querySelector<HTMLElement>(".turn-activity-sticky");
		const root = element.closest<HTMLElement>('[aria-label="Transcript"]');
		if (!head || !root) return;
		const observer = new ResizeObserver(() => {
			const style = getComputedStyle(root);
			const offset = (Number.parseFloat(style.paddingTop) || 0) -
				(Number.parseFloat(style.scrollPaddingTop) || 0) + head.getBoundingClientRect().height + 12;
			// CSS tracks phone chrome changes even when the head does not resize.
			element.style.setProperty("--turn-reveal-margin", `calc(var(--turn-sticky-top, -1.25rem) + ${offset}px)`);
		});
		observer.observe(head, { box: "border-box" });
		return () => observer.disconnect();
	});

	const settledNow = serverNow();
	const now = $derived(final && turn.live ? clock.now : settledNow);

	const stats = $derived(turnStats(segment));
	const durations = $derived(stepDurations(segment, turn, final, now));
	const duration = $derived(workingTime(turn, now));
	const bill = $derived(economics(turn, now));
	// The Tasks badge counts what the tab lists above Finished: its running tasks.
	const listedTasks = $derived(tasks.groups.reduce((count, group) => count + group.running, 0));
	const phrase = $derived(countsPhrase(stats));
	const logEntries = $derived([
		...(entries ?? segment.activity.map((part, index): TurnLogEntry => ({ kind: "step", uuid: part.uuid, index, part }))),
		// A task no tool call launched, such as a backgrounded main session, still gets its launching row.
		...tasks.uncalled.map((task, at): TurnLogEntry => ({ kind: "step", uuid: task.id, index: segment.activity.length + at, part: launchRow(task) })),
	]);
	const live = $derived(panel.phase !== "settled");
	// A held close waits with no turn live (2897), so it asks on a settled head too.
	const stuck = $derived(runLabel.kind === "closing" || (live && runLabel.kind === "stopping") ? runLabel.stuck : undefined);
	const closing = $derived(runLabel.kind === "closing");
	function runText(label: RunLabel): string {
		switch (label.kind) {
			case "working": return "Working";
			case "woken": return label.task ? `Working · woken by ${label.task}` : "Working · woken";
			case "stopping":
			case "closing": {
				if (!label.stuck) return "Stopping";
				const lead = label.kind === "closing" ? "Close is held" : "Stop is stuck";
				const tasks = label.stuck.tasks;
				if (!tasks) return `${lead}. Background state unknown`;
				return `${lead}. Closing will end ${plural(tasks.length, "task")}: ${tasks.map((task) => backgroundTaskText({ ...task, kind: taskKind(task).label })).join(", ")}`;
			}
			default: return assertNever(label);
		}
	}
	const numberedMessages = $derived(numberTurnMessages(segment.activity.flatMap((part) => part.type === "assistant" ? [part] : [])));
	function messageNumber(index: number): number | undefined {
		const part = segment.activity[index];
		// A live message Jev has yet to number keeps its icon: a predicted number
		// shifts if another message persists first, and citations would drift.
		if (part?.type !== "assistant" || (surfacingActive && turn.live && part.surfacingOrdinal == null)) return undefined;
		return numbered || surfacingActive || summariesOn ? numberedMessages.find(({ uuid }) => uuid === part.uuid)?.surfacingOrdinal : undefined;
	}

	const surfacingConfig = $derived(surfacing ?? messageSurfacing);
	const surfacingActive = $derived(sessionJevEnabled(sessionId ? findSession(sessionId) : undefined, surfacingConfig.status));
	const level = $derived(panel.saved);
	const recap = new TurnRecapState();
	let asks = $state<Record<string, AskState>>({});
	/** The Ask a citation left, offered back on the cited message's card. */
	let askReturn = $state<{ ask: SurfacePin; cited: string } | null>(null);
	function setupFor(pin: SurfacePin): SurfacePart | null {
		const parts = [...segment.activity, ...segment.reply];
		const index = parts.findIndex((part) => part.uuid === pin.part.uuid);
		return parts.slice(0, Math.max(0, index)).reverse().find((part): part is SurfacePart => part.type === "assistant" && !!part.rawText.trim()) ?? null;
	}
	async function explainAsk(pin: SurfacePin) {
		const uuid = pin.part.uuid;
		if (!sessionId || !storeTurnId || !pin.part.partId || asks[uuid]?.kind === "ready" || Object.values(asks).some(({ kind }) => kind === "loading")) return;
		asks[uuid] = { kind: "loading" };
		try {
			const explanation = await rpc("ExplainAsk", { sessionId, turnId: storeTurnId, partId: pin.part.partId });
			asks[uuid] = { kind: "ready", explanation };
		} catch (error) {
			asks[uuid] = { kind: "failed", message: error instanceof Error ? error.message : String(error) };
		}
	}
	/** The event store keys a turn by its user message id; turn.id is only a view key. */
	const storeTurnId = $derived(turn.storeId ?? turn.user?.messageId);
	const phone = $derived(sessionViewState.compact);
	let summaryOpen = $state<{ storeId: string; open: boolean } | null>(null);
	let summarySettingsError = $state("");
	let summarySaving = $state(false);
	let citedOrdinal = $state<number | null>(null);
	const summarySettings = $derived(surfacingConfig.status.recap);
	const summariesOn = $derived(surfacingConfig.status.summariesEnabled && summarySettings.model !== "off");
	const summaryEnabled = $derived(summariesOn && final && !!sessionId && !!storeTurnId);
	const summaryLabel = $derived(recap.generating ? "✦ Summarizing…" : "✦ Summary");
	$effect(() => {
		const id = storeTurnId;
		const session = sessionId;
		const active = summaryEnabled;
		const watch = latestTurn;
		// A turn can settle while its asynchronous automatic recap is still running.
		if (active && session && id) return untrack(() => recap.connect(session, id, watch));
		return;
	});
	let selection = $state<CardSelection>({ kind: "auto" });
	let readState = $state<ReadState>({ kind: "idle" });
	// A card is auto-read at most once per mount, so an explicit Unread sticks.
	const autoReadAttempts = new Set<string>();
	let readCardEl = $state<HTMLElement>();
	let readCardOnScreen = $state(false);
	let pageVisible = $state(false);
	let keyBuffer = $state("");
	const feedback = new SurfacingFeedback(() => sessionId, () => surfacingConfig.categorySet, (place) => {
		void tick().then(() => {
			const target = place === "card" ? panelEl?.querySelector<HTMLElement>('[data-testid="surfacing-msg-card"]') : panelEl?.querySelector<HTMLElement>(`[data-testid="${place}"] button`);
			target?.focus({ preventScroll: true });
		});
	}, pick, (uuid) => { const part = segment.activity.find((part) => part.uuid === uuid); return part?.type === "assistant" ? part : undefined; });
	onDestroy(() => feedback.dispose());
	const counts = $derived(stopCounts({ ...turn, segments: turn.segments.map((segment) => ({
		...segment, activity: segment.activity.map((part) => part.type === "assistant" ? feedback.annotate(part) : part), reply: segment.reply.map((part) => feedback.annotate(part)),
	})) }, surfacingConfig.categorySet, live));
	const surface = $derived(surfaceTurn({
		parts: segment.activity.map((part) => part.type === "assistant" ? feedback.annotate(part) : part), turnParts: numberedMessages.map((part) => feedback.annotate(part)),
		positions: stripLayout(segment, turn, final, now, stripWidth), categorySet: surfacingConfig.categorySet,
		level, view: panel.view.kind === "open" ? panel.view.view : null, live, latestTurn, latestBlock: final, hasRecap: hasRecap || (summaryEnabled && recap.versions.length > 0 && !recap.error), citedOrdinal, selection: stripInteraction.scrubbing && stripInteraction.hovered ? { kind: "picked", uuid: stripInteraction.hovered } : panel.target?.kind === "message" ? { kind: "picked", uuid: panel.target.uuid } : selection, start: turn.user?.createdAt ?? segment.activity[0]?.createdAt ?? 0,
	}));
	const summaryNew = $derived(surface.numbers.filter(({ number }) => number > (recap.versions.at(-1)?.lastOrdinal ?? 0)).length);
	const minimised = $derived(panel.view.kind === "collapsed");
	const cardSlot = $derived.by((): CardSlot => {
		if (!surfacingActive) return { kind: "none" };
		const selected = minimised || usage || qa || tasksTab ? null : surface.card;
		const hovered = surface.messages.find((pin) => pin.part.uuid === stripInteraction.hovered);
		if (hovered && hovered.part.uuid !== selected?.part.uuid && (!stripInteraction.scrubbing || minimised)) return { kind: "preview", card: hovered };
		return selected ? { kind: "selected", card: selected } : { kind: "none" };
	});
	const summaryVisible = $derived((!surfacingActive || !minimised) && summaryEnabled && (summaryOpen && summaryOpen.storeId === storeTurnId ? summaryOpen.open : (!phone && !turn.live && latestTurn && (recap.versions.length > 0 || recap.generating || !!recap.error))));
	const repositionTarget = (node: HTMLElement) => onreposition({ top: () => turnTargetTop(node) });
	async function toggleMinimised() {
		const focused = document.activeElement;
		const root = scrollRoot;
		const head = panelEl?.querySelector<HTMLElement>(".turn-activity-head");
		const top = root ? root.getBoundingClientRect().top + root.clientTop + Number.parseFloat(getComputedStyle(root).paddingTop) + (head && fullLog ? Number.parseFloat(getComputedStyle(head).top) : 0) : 0;
		const stuck = fullLog && root && head && panelEl && panelEl.getBoundingClientRect().top < top && head.getBoundingClientRect().top <= top + 1 && head.getBoundingClientRect().bottom > top;
		if (panel.view.kind === "collapsed") {
			panel.open();
			await tick();
		}
		else {
			await onreposition({
				change: () => panel.collapse(),
				top: () => {
					const collapsedHead = panelEl?.querySelector<HTMLElement>(".turn-activity-head");
					return stuck && collapsedHead && collapsedHead.getBoundingClientRect().top < top ? turnTargetTop(collapsedHead) : null;
				},
			});
		}
		if (focused && !focused.isConnected) panelEl?.querySelector<HTMLElement>('[data-testid="surfacing-card"]')?.focus({ preventScroll: true });
	}
	// Track scalars so the live strip's clock cannot restart the read dwell.
	const readTarget = $derived(cardSlot.kind === "selected" && cardSlot.card.read === false ? cardSlot.card.part.uuid : null);
	const readText = $derived(cardSlot.kind === "selected" ? cardSlot.card.part.rawText : "");
	$effect(() => {
		const changed = () => { pageVisible = document.visibilityState === "visible"; };
		changed();
		document.addEventListener("visibilitychange", changed);
		return () => document.removeEventListener("visibilitychange", changed);
	});
	$effect(() => {
		if (!readCardEl) { readCardOnScreen = false; return; }
		const card = readCardEl;
		const root = scrollRoot;
		let mounted = true;
		void fullLog;
		const measure = () => {
			const box = card.getBoundingClientRect();
			const viewport = root?.getBoundingClientRect();
			const top = (viewport?.top ?? 0) + (root?.clientTop ?? 0) + turnHeadInset(card);
			readCardOnScreen = card.getClientRects().length > 0 && box.width > 0 && box.height > 0
				&& box.bottom > Math.max(0, top) && box.top < Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight)
				&& box.right > Math.max(0, viewport?.left ?? 0) && box.left < Math.min(window.innerWidth, viewport?.right ?? window.innerWidth);
		};
		const observer = new IntersectionObserver(measure);
		// Chrome measurements publish CSS in the same frame. Read after that tick.
		const resize = new ResizeObserver(() => { void tick().then(() => { if (mounted) measure(); }); });
		observer.observe(card);
		resize.observe(card);
		if (root) resize.observe(root);
		const head = panelEl?.querySelector(".turn-activity-head");
		if (head) resize.observe(head);
		const chrome = root?.closest("#layout")?.querySelector("#session-chrome");
		if (chrome) resize.observe(chrome);
		root?.addEventListener("scroll", measure, { passive: true });
		measure();
		return () => { mounted = false; observer.disconnect(); resize.disconnect(); root?.removeEventListener("scroll", measure); };
	});
	// An unread card is read after 1s continuously visible, on screen and not scrubbed past.
	$effect(() => {
		const target = readTarget;
		void readText;
		if (!target || !pageVisible || !readCardOnScreen || stripInteraction.scrubbing || readState.kind === "saving" || autoReadAttempts.has(target)) return;
		const timer = setTimeout(() => {
			const card = untrack(() => cardSlot.kind === "selected" ? cardSlot.card : null);
			if (card?.part.uuid === target && document.visibilityState === "visible" && readCardOnScreen && !stripInteraction.scrubbing) readMessage(card, true);
		}, 1000);
		return () => clearTimeout(timer);
	});
	/** `uuid` names the card a failure belongs to; bulk saves default to the open card, or the turn when folded. */
	async function writeRead(partIds: readonly string[], read: boolean, uuid = cardSlot.kind === "selected" ? cardSlot.card.part.uuid : turn.id) {
		if (readState.kind === "saving" || !partIds.length || (!sessionId && !onMessagesRead)) return;
		readState = { kind: "saving", uuid };
		try {
			if (onMessagesRead) await onMessagesRead(partIds, read);
			else if (sessionId) await rpc("SetMessagesRead", { sessionId, partIds: [...partIds], read });
			readState = { kind: "idle" };
		} catch {
			readState = { kind: "failed", uuid, message: "Couldn't save read state. Try again." };
		}
	}
	function readMessage(pin: SurfacePin, read: boolean) {
		autoReadAttempts.add(pin.part.uuid);
		if (pin.part.partId) void writeRead([pin.part.partId], read, pin.part.uuid);
	}

	function pick(pin: SurfacePin) {
		void reveal({ sessionId, uuid: pin.part.uuid }, view, scrollRoot);
	}
	// An open strip's pins are already on screen, so picking one keeps focus on the strip.
	function selectPin(pin: SurfacePin) {
		if (fullLog) void onreposition({
			change: () => { selection = { kind: "picked", uuid: pin.part.uuid }; },
			top: () => readCardEl ? turnTargetTop(readCardEl) : null,
		});
		else selection = { kind: "picked", uuid: pin.part.uuid };
	}
	function acknowledgeMessage(seq: number) {
		if (panel.pending?.seq !== seq || panel.target?.kind !== "message") return;
		selection = { kind: "picked", uuid: panel.target.uuid };
		panel.ack(seq);
	}
	function toggleSummary() {
		if (!storeTurnId) return;
		const visible = summaryVisible;
		if (minimised && surfacingActive) panel.open();
		summaryOpen = { storeId: storeTurnId, open: !visible };
	}
	function closeSummary() {
		if (storeTurnId) summaryOpen = { storeId: storeTurnId, open: false };
	}
	function retrySummary() {
		generateSummary(recap.retry?.scope ?? (recap.versions.length && summaryNew > 0 ? "new" : "whole"), recap.retry?.sourceVersion);
	}
	function generateSummary(scope: "whole" | "new", sourceVersion?: number) {
		if (!sessionId || !storeTurnId || !summaryEnabled) return;
		summaryOpen = { storeId: storeTurnId, open: true };
		void recap.generate(sessionId, storeTurnId, scope, sourceVersion);
	}
	async function updateSummarySettings(patch: Partial<MessageSurfacingPreferences["recap"]>) {
		summarySaving = true;
		summarySettingsError = "";
		try {
			await updateMessageSurfacing({ recap: patch });
		} catch (error) {
			summarySettingsError = error instanceof Error ? error.message : String(error);
		} finally { summarySaving = false; }
	}
	async function citeSummary(ordinal: number) {
		citedOrdinal = ordinal;
		const target = numberedMessages.find((part) => part.surfacingOrdinal === ordinal);
		if (!target) return;
		await reveal({ sessionId, uuid: target.uuid }, view, scrollRoot);
	}
	/** Without Jev, hovering a citation marks its step on the activity strip. */
	function hoverCitation(ordinal: number | null) {
		const uuid = numberedMessages.find((part) => part.surfacingOrdinal === ordinal)?.uuid;
		citedStep = uuid ?? null;
	}
	function selectLevel(next: SurfaceLevel) {
		panel.show(next);
		selection = { kind: "latest" };
	}
	function followLatest() { selection = { kind: "latest" }; }
	const replies = $derived(messageReplies(sessionId));
	// Reply toggles: a message already replied to in the draft takes its reference back out.
	function messageReference(pin: Pick<SurfacePin, "label" | "glyph" | "time" | "part" | "builtinCategory">, ordinal: number, excerpt?: string): ReplyReference {
		return { kind: excerpt === undefined ? "message" : "excerpt", ordinal, category: pin.label, builtinCategory: pin.builtinCategory, glyph: pin.glyph, time: pin.time, text: excerpt ?? pin.part.rawText };
	}
	function replyTo(pin: Pick<SurfacePin, "number" | "label" | "glyph" | "time" | "part" | "builtinCategory">, excerpt?: string) {
		if (!sessionId || pin.number === undefined) return;
		const replied = excerpt === undefined ? replies.get(pin.number) : undefined;
		if (replied !== undefined) removeComposerReference(sessionId, replied);
		else insertComposerReference(messageReference(pin, pin.number, excerpt), sessionId);
	}
	function foldMessage() {
		selection = { kind: "folded" };
		void tick().then(() => panelEl?.querySelector<HTMLElement>('[data-testid="surfacing-scrub"]')?.focus({ preventScroll: true }));
	}
	function revealMessage(part: SurfacePart | null) {
		if (part) void reveal({ sessionId, uuid: part.uuid }, view, scrollRoot);
	}
	function surfaceCommand(event: KeyboardEvent) {
		const target = event.target;
		if (!event.defaultPrevented && event.key === "Escape" && feedback.pending) { event.preventDefault(); feedback.cancel(); return; }
		if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || (target instanceof HTMLInputElement && target.type !== "checkbox") || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable)) return;
		const { buffer, command } = surfaceKey(keyBuffer, event.key);
		if (surfacingActive) keyBuffer = buffer;
		if (command?.kind === "fold" && summaryVisible) {
			event.stopPropagation();
			// Native dialog cancel owns the phone sheet's dismissal.
			if (!phone) { event.preventDefault(); closeSummary(); }
			return;
		}
		if (!surfacingActive) {
			if (command?.kind === "collapse") { event.preventDefault(); toggleMinimised(); return; }
			if (command?.kind === "summary" && summaryEnabled) { event.preventDefault(); toggleSummary(); }
			return;
		}
		if (!buffer && !command && !["+", "-", "−"].includes(event.key)) return;
		// Plain session shortcuts bubble to SessionBar; focused-turn keys own them first.
		event.preventDefault();
		const card = cardSlot.kind === "selected" ? cardSlot.card : null;
		if (buffer || onSurfacingShortcut?.(event.key) || feedback.command(event.key, card) || !command) return;
		switch (command.kind) {
			case "step": { const pin = surface[command.to]; if (pin) pick(pin); return; }
			case "number": {
				const target = surface.numbers.find(({ number }) => number === command.n);
				if (target) revealMessage(target.part);
				return;
			}
			case "ask": revealMessage(surface.openAsk); return;
			case "unread": revealMessage(surface.nextUnread?.part ?? null); return;
			case "summary": if (summaryEnabled) toggleSummary(); return;
			case "toggleRead": if (card?.read !== undefined) readMessage(card, !card.read); return;
			case "reply": if (card) replyTo(card); return;
			case "fold": foldMessage(); return;
			case "collapse": toggleMinimised(); return;
			default: assertNever(command);
		}
	}
	function stripJump(id: string) {
		const index = segment.activity.findIndex((part) => part.uuid === id);
		if (index < 0) return;
		const part = segment.activity[index];
		const open = part?.type === "tool" && isHandBack(part) ? openHandBack(part) : undefined;
		if (open) { open(); return; }
		const pin = surfacingActive ? surface.pins.find((pin) => pin.part.uuid === id) : undefined;
		if (pin) pick(pin);
		else void jumpTo(index);
	}
	let answerEls = $state<Record<string, HTMLElement>>({});
	/** An answered question's Answer message holds its answer, the Question dock
	 *  holds an open question, and Q&A holds plans. */
	function openHandBack(part: ToolMessage): (() => void) | undefined {
		const pending = pendingQuestionFor(part.id,sessionId);
		if (isAnsweredQuestion(part)) return () => void openAnswer(part);
		if (!answersInDock(part, pending)) return () => void openQa(part.uuid);
		return pending && isOpenHandBack(part, pending) ? () => void focusDock(pending) : undefined;
	}
	async function openAnswer(tool: ToolMessage) {
		const answer = answerEls[`answer:${tool.id}`]?.querySelector<HTMLElement>("[data-answer-for]");
		if (!answer) return;
		await repositionTarget(answer);
		answer.focus({ preventScroll: true });
	}
	async function openQa(id: string) {
		await onreposition({
			change: () => panel.qa(),
			top: () => {
				const entry = panelEl?.querySelector<HTMLElement>(`[data-qa-entry="${CSS.escape(id)}"]`);
				return qa && entry ? turnTargetTop(entry) : null;
			},
		});
		if (qa) panelEl?.querySelector<HTMLElement>(`[data-qa-entry="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
	}
	function stripChanged(interaction: StripInteraction) { stripInteraction = interaction; }
	// A message with no card (never judged) goes through reveal(), which opens it in Full log.
	function pickFromStrip(pin: SurfacePin) {
		if (minimised || usage || qa || tasksTab || !canOpenSurfaceMessage(pin.part, live)) pick(pin);
		else selectPin(pin);
	}

	const PREFETCH_REST_MS = 2_000;

	let onScreen = $state(false);
	$effect(() => {
		if (!panelEl) return;
		let live = true;
		const observer = new IntersectionObserver((entries) => {
			if (live) onScreen = entries.at(-1)?.isIntersecting ?? false;
		});
		observer.observe(panelEl);
		return () => {
			live = false;
			observer.disconnect();
		};
	});

	const tools = $derived(segment.activity.flatMap((part) => (part.type === "tool" ? [part] : [])));
	// What the finished tools have to load. A change restarts the rest, so a tool
	// that finishes on screen, or whose cut result arrives, is fetched too.
	const toLoad = $derived(
		tools
			.filter(({ status }) => status === "completed" || status === "error" || status === "ended")
			.map((tool) => `${tool.id}:${shownCut(tool)}`)
			.join(),
	);
	$effect(() => {
		if (!onScreen) return;
		void toLoad;
		const resting = setTimeout(() => {
			const projectSlug = appSelection.scope?.project;
			const sessionId = getCurrentSessionId();
			if (projectSlug && sessionId) toolDetails.wantSoon({ projectSlug, sessionId }, tools);
		}, PREFETCH_REST_MS);
		return () => clearTimeout(resting);
	});

	async function jumpTo(i: number) {
		const part = segment.activity[i];
		if (!part) return;
		await reveal({ sessionId, uuid: part.uuid }, view, scrollRoot);
	}

</script>

{#snippet markLabel(pin: SurfacePin)}
	{#if pin.part.surfacingMark}
		{@const mark = pin.part.surfacingMark}
		<span class="max-w-full break-words text-[12px] font-medium" style:color={mark.direction === "raise" ? "var(--color-success)" : mark.direction === "retype" ? "var(--color-accent)" : "var(--color-text-secondary)"} data-testid="surfacing-mark-label">{MARK_GLYPHS[mark.direction ?? "raise"]} you{mark.reason ? ` · ${mark.reason}` : ""}</span>
	{/if}
{/snippet}

{#snippet markHead(pin: SurfacePin)}
	{@render surfacingRegions.cardHead?.(pin)}
	{@render markLabel(pin)}
{/snippet}
{#snippet markFoot(pin: SurfacePin)}
	{@render surfacingRegions.cardFoot?.(pin)}
	<SurfacingMarkActions {pin} {feedback} canSave={!!sessionId} />
{/snippet}
{#snippet askContext(pin: SurfacePin, onexplain: () => void)}
	{@render surfacingRegions.cardContext?.(pin)}
	{#if pin.category === "ask" && !pin.pending}
		<SurfacingAskContext setup={setupFor(pin)} view={surface} start={turn.user?.createdAt ?? 0} ask={asks[pin.part.uuid]}
			enabled={!!sessionId && !!pin.part.partId && summariesOn}
			{onexplain} oncite={(part) => { askReturn = { ask: pin, cited: part.uuid }; revealMessage(part); }}
			onReplyToAsk={(text) => { if (pin.number !== undefined) onReplyToAsk?.(messageReference(pin, pin.number), text); }} />
	{:else if askReturn?.cited === pin.part.uuid && surface.openAsk?.uuid === askReturn.ask.part.uuid}
		{@const ask = askReturn.ask}
		<Button variant="ghost" size="content" tone="inherit" hoverFill="none" touchTarget class="mt-[8px] h-[24px] rounded-full px-[9px] text-[12px] font-medium bg-status-ask/18 text-status-ask" data-testid="ask-back" onclick={() => { pick(ask); askReturn = null; }}>↩ Back to ? #{ask.part.surfacingOrdinal}</Button>
	{/if}
{/snippet}
{#snippet markWhy(pin: SurfacePin)}
	{@render surfacingRegions.why?.(pin)}
	<SurfacingMarkWhy {pin} {feedback} categorySet={surfacingConfig.categorySet} />
{/snippet}
{#snippet markBelow(view: ReturnType<typeof surfaceTurn>, cite: (partId: string | null) => void)}
	{@render surfacingRegions.belowStrip?.(view, cite)}
	{#if feedback.toast}
		<div role="status" class="mark-toast" data-testid="surfacing-mark-toast"><span>{feedback.toast.text}</span><Button variant="ghost" size="content" tone="inherit" class="rounded-full px-[10px] h-[24px] max-md:h-[32px] bg-inverse-text/12 font-semibold" data-testid="surfacing-toast-undo" disabled={feedback.saving} onclick={() => feedback.undo()}>Undo</Button></div>
	{/if}
	{#if feedback.error && !feedback.pending}<p role="alert" class="mt-[6px] text-[12px] text-error">{feedback.error}</p>{/if}
	{#if summaryEnabled}{@render summaryPanel(view, (ordinal) => { citedOrdinal = ordinal; cite(view.numbers.find(({ number }) => number === ordinal)?.part.uuid ?? null); })}{/if}
{/snippet}

<!-- Phones open the summary from its own row under the strip; wider screens use the head chip. -->
{#snippet summaryPanel(view: ReturnType<typeof surfaceTurn>, onhover: (ordinal: number | null) => void)}
	<Button variant="ghost" size="content" align="start" tone="default" touchTarget class="md:hidden w-full mt-[10px] mb-[10px] h-[38px] rounded-[11px] bg-bg pl-[12px] pr-[8px] gap-[8px] text-[14px] font-medium" data-testid="surfacing-summary-generate" aria-expanded={summaryVisible} onclick={toggleSummary}>
		<span class="mr-auto">{summaryLabel}</span>{#if recap.versions.length && summaryNew > 0}<span class="text-accent font-mono text-[12px]">{summaryNew} new</span>{/if}<Icon name="chevron-right" size={14} class="text-text-dimmer" />
	</Button>
	<SurfacingSummary versions={recap.versions} selected={recap.current} open={summaryVisible} {phone} {live} {view}
		plainCitations={!surfacingActive}
		start={turn.user?.createdAt ?? segment.activity[0]?.createdAt ?? 0} settings={summarySettings}
		generating={recap.generating} error={recap.error} settingsError={summarySettingsError} saving={summarySaving}
		onclose={closeSummary} onversion={(version) => recap.selected = version} ongenerate={generateSummary} onretry={retrySummary}
		onsettings={updateSummarySettings} oncite={citeSummary} {replies}
		onreply={(ordinal, excerpt) => { const cited = view.numbers.find(({ number }) => number === ordinal); if (cited) replyTo(cited, excerpt); }}
		onquote={(excerpt) => { if (sessionId) insertComposerReference({ kind: "recap-excerpt", text: excerpt }, sessionId); }} {onhover} foot={surfacingActive ? summaryMarkRead : undefined} />
{/snippet}

{#snippet summaryMarkRead(view: ReturnType<typeof surfaceTurn>)}
	{#if view.unreadPartIds.length}<Button variant="ghost" size="content" tone="secondary" touchTarget class="h-[24px] rounded-full bg-chip px-[10px] font-sans text-[12px] font-medium" disabled={readState.kind === "saving"} data-testid="surfacing-mark-read" onclick={() => { void writeRead(view.unreadPartIds, true); }}>✓ Mark {view.unreadPartIds.length} read</Button>{/if}
{/snippet}

{#snippet preview(pin: SurfacePin)}
	<SurfacingMessageCard kind="preview" card={pin} />
{/snippet}

<!-- One row renderer for the Turn's Full log and each Continuation's log. -->
	{#snippet row(entry: TurnLogEntry)}
		{@const i = entry.index}
		{#if entry.kind === "resumed"}
			{@render renderResume?.(entry.resume)}
		{:else if entry.kind === "visit"}
		<!-- A jump to any of the visit's steps lands on its row. -->
		{@const pendingId = panel.pending?.target.kind === "step" ? panel.pending.target.id : undefined}
		{@const stepId = entry.steps.find(({ tool }) => tool.uuid === pendingId)?.tool.uuid ?? entry.uuid}
		<div class="focus:bg-selection focus:outline-none" data-log-part={entry.uuid} use:landTurnTarget={{ pending: panel.pending, target: { kind: "step", id: stepId }, ack: panel.ack, scroll: repositionTarget }} tabindex="-1">
			<BrowserVisitRow visit={entry} duration={durations && entry.steps.reduce((sum, step) => sum + (durations[step.index] ?? 0), 0)} {sessionId} />
		</div>
		{:else}
		{@const part = entry.part}
		{@const latestLiveStep = live && i === segment.activity.length - 1}
		{@const category = surfacingActive && part.type === "assistant" ? surface.messages.find((message) => message.part.uuid === part.uuid) : undefined}
		<div class="focus:bg-selection focus:outline-none" data-log-part={part.uuid} use:landTurnTarget={{ pending: panel.pending, target: { kind: "step", id: part.uuid }, ack: panel.ack, scroll: repositionTarget }} tabindex="-1" data-testid={part.type === "tool" && part.status === "running" ? "turn-running" : undefined}>
			<ActivityRow {part} {tasks} live={latestLiveStep} duration={durations?.[i]} messageNumber={part.type === "assistant" ? messageNumber(i) : undefined} messageCategory={category} onmessage={category && canOpenSurfaceMessage(category.part, live) ? () => pick(category) : undefined} onhandback={part.type === "tool" && isHandBack(part) ? openHandBack(part) : undefined} {sessionId} turnLive={live} onturndiff={!live && sessionId && storeTurnId ? openTurnDiff : undefined} preview={part.type === "tool" ? transcript?.previews.get(toolPreviewId(part) ?? "") : undefined} project={transcript?.project} />
		</div>
		{/if}
	{/snippet}

{#snippet turnHeading()}
			<div data-testid={live ? "turn-live-head" : undefined} class="flex items-center gap-[6px] min-w-0 {phone && (stuck || (surfacingActive && listedTasks > 0)) ? 'flex-wrap' : ''}">
				<Tooltip interaction="passive" bind:open={headTooltip}>
					{#snippet trigger({ props })}
						{@const headPhrase = phone && surfacingActive ? plural(stats.skills, "skill") : phrase}
						<Button {...props} variant="ghost" size="content" tone="inherit" hoverFill="none" align="start" touchTarget
							class="turn-activity-toggle rounded-[4px] focus-visible:ring-offset-2 focus-visible:ring-offset-turn-bg gap-[6px] text-[13px] min-w-0" data-testid="surfacing-minimise-toggle" ariaLabel={minimised ? "Expand turn" : "Collapse turn"} aria-expanded={!minimised}
							onclick={toggleMinimised}>
							<Icon name={minimised ? "chevron-right" : "chevron-down"} size={14} class="shrink-0 text-text-dimmer" />
							{#if live}<ConduitMark size={16} variant="running" />
							{/if}
							<span class="min-w-0 truncate text-[14px] font-semibold text-text" title={live || closing ? runText(runLabel) : undefined}>{live || closing ? (stuck && phone ? (closing ? "Close held" : "Stopping") : runText(runLabel)) : "Worked"}</span>
							{#if live && !turn.user}
								<span class="text-[12px] text-text-dimmer" data-testid="turn-live-elapsed">(no prompt to time from)</span>
							{:else if duration !== undefined}
								<span class="turn-duration font-mono text-[12px] text-text-dimmer shrink-0" data-testid={live ? "turn-live-elapsed" : undefined}>{live && duration < 1000 ? "0s" : fmtDuration(duration)}</span>
							{/if}
							<!-- The phrase gives up its width before the run label starts truncating. -->
								{#if headPhrase}<span class="shrink-[100000000] truncate text-[12px] text-text-muted">· {headPhrase}</span>{/if}
						</Button>
					{/snippet}
					<div class="max-w-[340px] flex flex-col gap-[6px] text-[12px]">
						{#if live}<span>{currentStepLabel(segment)}</span>{/if}
						{#if phrase}<span>{phrase}</span>{/if}
						{#if stats.compactions > 0}<span>Context compacted{stats.compactions > 1 ? ` ×${stats.compactions}` : ""}</span>{/if}
					</div>
				</Tooltip>
				{#if stuck && sessionId}
					{@const stuckSession = sessionId}
					<!-- A phone has no room beside the head: the whole label and the actions take their own lines. -->
					{#if phone}<p class="order-last m-0 basis-full text-[13px] leading-[1.4] text-text">{runText(runLabel)}</p>{/if}
					<span class="flex shrink-0 gap-[6px] {phone ? 'order-last basis-full flex-wrap' : ''}" data-testid="stuck-stop-actions">
						<Button variant="accent-soft" size="content" touchTarget class="rounded-full px-[10px] py-[4px] text-[12px]" onclick={() => confirmStuckStop(stuckSession)}>{closing ? "Close now" : "Stop now"}</Button>
						{#if stuck.tasks}<Button variant="ghost" size="content" touchTarget class="rounded-full px-[10px] py-[4px] text-[12px] bg-chip" onclick={() => stopBackgroundTasks(stuckSession)}>Stop tasks first</Button>{/if}
						<!-- A send waiting on the close can be withdrawn: the process and its tasks stay, the message returns. -->
						{#if closing && view.chat.transcript?.pending?.length}<Button variant="ghost" size="content" touchTarget class="rounded-full px-[10px] py-[4px] text-[12px] bg-chip" onclick={() => keepTasks(stuckSession)}>Keep tasks</Button>{/if}
					</span>
				{/if}
				{#if listedTasks > 0}
					<!-- Head chips: what still runs, by kind, and what finished. Phones keep the icon and count,
					     and with Jev's chips beside them wrap to a second line rather than overflow. -->
					{#each tasks.groups.filter(({ running }) => running > 0) as group (group.kind)}
						{@const look = TASK_GROUP_LOOKS[group.kind].icon}
						<Button variant="ghost" size="content" tone="inherit" hoverFill="none" touchTarget class="shrink-0 h-[24px] gap-[5px] rounded-full px-[9px] text-[12px] font-medium bg-chip text-text-secondary" data-testid="turn-task-chip" data-kind={group.kind} onclick={() => jumpToTasks(group.kind)}><span class="flex" style:color={look.hue}><Icon name={look.icon} size={12} /></span><span class="max-md:sr-only">{plural(group.running, look.label)}</span><span class="md:hidden" aria-hidden="true">{group.running}</span></Button>
					{/each}
					{#if tasks.finished.length}<Button variant="ghost" size="content" tone="inherit" hoverFill="none" touchTarget class="shrink-0 h-[24px] rounded-full px-[9px] text-[12px] font-medium bg-chip text-text-secondary" data-testid="turn-task-chip" data-kind="finished" onclick={() => jumpToTasks("finished")}>{tasks.finished.length} done</Button>{/if}
				{/if}
				{#if surfacingActive || summaryEnabled}
					<div class="surface-head-chips" data-surfacing-region="head-chips">
						{#if surfacingActive && surface.openAsk}<Button variant="ghost" size="content" tone="inherit" hoverFill="none" touchTarget class="shrink-0" data-testid="surfacing-ask-chip" onclick={() => revealMessage(surface.openAsk)}><Badge variant="ask" size="session" shape="pill">? #{surface.openAsk.surfacingOrdinal}</Badge></Button>{/if}
						{#if surfacingActive && surface.hasReadState}<Button variant="ghost" size="content" tone="inherit" hoverFill="none" touchTarget class="shrink-0 h-[24px] rounded-full px-[9px] font-mono text-[12px] font-medium {surface.unreadCount ? 'bg-accent/18 text-accent' : 'bg-chip text-text-secondary'}" data-testid="surfacing-head-unread" onclick={() => revealMessage(surface.nextUnread?.part ?? null)}>{surface.unreadCount ? `${surface.unreadCount} unread` : "All read ✓"}</Button>{/if}
						{#if surfacingActive}{@render surfacingRegions.headChips?.(surface)}{/if}
						{#if summaryEnabled}<Button variant="ghost" size="content" tone="default" hoverFill="none" touchTarget class="{minimised && surfacingActive ? '' : 'max-md:hidden'} shrink-0 h-[24px] rounded-full px-[9px] text-[13px] leading-[normal] font-medium bg-chip" data-testid="surfacing-summary-generate" aria-expanded={summaryVisible} onclick={toggleSummary}>{#if minimised && surfacingActive}<span class="max-md:sr-only">{summaryLabel}</span><span class="md:hidden" aria-hidden="true">✦</span>{:else}{summaryLabel}{/if}{#if recap.versions.length && summaryNew > 0}<span class="text-accent {minimised && surfacingActive ? 'max-md:hidden' : ''}">· {summaryNew} new</span>{/if}</Button>{/if}
					</div>
				{/if}
					{#if onsummarize}<span class="hidden md:contents"><Button variant="accent-soft" size="content" touchTarget class="rounded-full px-[10px] py-[4px] text-[12px] shrink-0" onclick={onsummarize}>✦ Summary</Button></span>{/if}
			</div>
{/snippet}

{#snippet turnLayout(strip: Snippet<[Snippet | undefined]>, card: Snippet, details: Snippet)}
	<div class="turn-activity-head {fullLog ? 'turn-activity-sticky' : ''} px-[12px] pt-[10px] {fullLog && (surfacingActive || summaryEnabled || onsummarize) ? '' : 'pb-[2px] md:pb-[9px]'}">
		{@render turnHeading()}
		{@render strip(fullLog ? undefined : card)}
		{#if !fullLog}{@render turnDetails(details)}{/if}
	</div>
	{#if fullLog && (surfacingActive || summaryEnabled || onsummarize)}
	<div class="px-[12px] pb-[2px] md:pb-[9px]">
		{#if surfacingActive && surface.card}
			<div class="turn-inline-card relative mt-[10px] {cardSlot.kind === 'preview' ? 'opacity-0 pointer-events-none' : ''}" class:ask={surface.card.category === "ask" && !surface.card.pending}>
				<i class="turn-card-caret" style:left="clamp(14px, {surface.card.x}%, calc(100% - 14px))"></i>
				{@render card()}
			</div>
		{/if}
		{@render turnDetails(details)}
	</div>
	{/if}
{/snippet}

{#snippet turnDetails(details: Snippet)}
	{#if surfacingActive}
		{#if !minimised && !usage && !qa && !tasksTab}{@render details()}{/if}
	{:else if summaryEnabled}
		{@render summaryPanel(surface, hoverCitation)}
	{/if}
	<!-- Below the sticky head (full log) a pull-up would slide the button under it. -->
	{#if onsummarize && !minimised}
		<Button variant="ghost" size="content" tone="default" align="start" touchTarget class="md:hidden w-full {fullLog ? '' : '-mt-[8px]'} mb-[10px] h-[38px] rounded-[11px] bg-bg pl-[12px] pr-[8px] gap-[8px] text-[14px] font-medium" onclick={onsummarize}>
			<span>✦ Summary</span><Icon name="chevron-right" size={14} class="ml-auto text-text-dimmer" />
		</Button>
	{/if}
{/snippet}

<div bind:this={panelEl} data-turn-id={turn.id} data-minimised={minimised} role={surfacingActive || summaryEnabled ? "group" : undefined} aria-label={surfacingActive || summaryEnabled ? "Turn activity" : undefined} onkeydown={surfaceCommand} class="turn-activity max-w-[820px] mx-auto px-[14px] md:px-[32px] mt-[6px] mb-[14px]">
	<AssistantHeader message={segment.reply[0]} {sessionId} {forkMessageId} {modelExecution} {providerId} {turnUser} createdAt={segment.reply.length > 0 ? undefined : segment.activity[0]?.createdAt} />
	<div class="md:ml-[42px]">
		<!-- The active turn is a keyboard navigation group; inactive turns add no tab stop. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
		<div role={surfacingActive ? "group" : undefined} tabindex={surfacingActive ? 0 : undefined} aria-label={surfacingActive ? "Turn messages" : undefined} onkeydown={surfacingActive ? surfaceCommand : undefined} data-testid={surfacingActive ? "surfacing-card" : undefined} class="turn-head-card @container rounded-[14px] border border-border bg-turn-bg">
				<SurfacingCard layout={turnLayout} view={surface} card={surfacingActive && !minimised && !usage && !qa && !tasksTab ? surface.card : null} {counts} {live} pending={panel.pending} onland={acknowledgeMessage} scrubbing={stripInteraction.scrubbing} context={askContext} onexplain={(pin) => { void explainAsk(pin); }} regions={{ ...surfacingRegions, cardHead: markHead, cardFoot: markFoot, why: markWhy, belowStrip: markBelow }}
					{readState} bind:cardEl={readCardEl} onread={readMessage} onreveal={repositionTarget}
					markReadInAxis={!summaryEnabled} onmarkread={() => { void writeRead(surface.unreadPartIds, true); }}
					onreply={replyTo} replied={cardSlot.kind === "selected" && cardSlot.card.number !== undefined && replies.has(cardSlot.card.number)}
					onpick={pick} onlevel={selectLevel}
					onfold={foldMessage} onfollow={followLatest} oncommand={surfaceCommand}>
					{#snippet strip(cited: string | null, card: Snippet | undefined)}
						{#if (usage || qa || tasksTab) && surfacingActive}
							<ActivityStrip bind:width={stripWidth} {turn} {segment} {tasks} {final} {now} {phone} {cardSlot} {preview} markers={{ kind: "dots", mode: "tab", dots: surface.messages }} openAsk={surface.openAsk} onpick={pickFromStrip} onstep={stripJump} oninteraction={stripChanged} />
						{:else if minimised && surfacingActive}
							<ActivityStrip bind:width={stripWidth} {turn} {segment} {tasks} {final} {now} {phone} {cardSlot} markers={{ kind: "dots", mode: "collapsed", dots: surface.messages }} openAsk={surface.openAsk} {preview} onpick={pick} onstep={stripJump} oninteraction={stripChanged} />
						{:else if surfacingActive}
						<ActivityStrip bind:width={stripWidth} {turn} {segment} {tasks} {final} {now} {phone} {cited} {card} {cardSlot} {preview} markers={{ kind: "pins", pins: surface.pins, selected: surface.card?.part.uuid ?? null }} openAsk={surface.openAsk} belowLevel={surface.belowLevel} sliderText={surface.sliderText} oninteraction={stripChanged} onpick={pickFromStrip} onstep={stripJump} oncommand={surfaceCommand} />
						{:else}
							<!-- Under the sticky head (full log) this pull-up would escape it and hide the summary row's top. -->
							<div class="md:mt-[7px] {summaryEnabled && !fullLog ? 'max-md:-mb-[18px]' : ''}">
								<ActivityStrip bind:width={stripWidth} {turn} {segment} {tasks} {final} {now} active={citedStep} oninteraction={stripChanged} onstep={stripJump} />
							</div>
						{/if}
					{/snippet}
				</SurfacingCard>
		{#if usage}<TurnUsage {turn} {bill} />{/if}
		{#if qa || qaMounted}<div hidden={!qa}><TurnQa handBacks={turnLog(turn).handBacks.filter((tool) => !answersInDock(tool, pendingQuestionFor(tool.id,sessionId)))} {sessionId} /></div>{/if}
		{#if tasksTab || tasksMounted}<div hidden={!tasksTab}><TurnTasksTab {tasks} {sessionId} canStop={canStopTasks(sessionId)} finished={panel.finished} onfinished={panel.showFinished} opened={panel.opened} onopen={panel.openRow} pending={panel.pending} onland={panel.ack} onreveal={repositionTarget} /></div>{/if}
		<TurnLog class="step-log border-t border-border bg-bg px-[12px] py-[6px]" mode={minimised ? "collapsed" : usage ? "hidden" : fullLog ? "shown" : "hidden"} phase={panel.foldPhase} pending={panel.pending} stepCount={counts.log} entries={logEntries} {row} {onreposition} />
		{#if !minimised}
			<TurnShowBar {panel} {counts} {bill} running={final ? listedTasks : 0} onlevelchange={followLatest}>
				<!-- A live run's capture is not recorded until it ends. -->
				{#snippet changes()}{#if !live && sessionId && storeTurnId}<TurnDiff {sessionId} turnId={storeTurnId} bind:open={turnDiffOpen} />{/if}{/snippet}
			</TurnShowBar>
		{/if}
		</div>
	</div>
</div>
<!-- Each answered question's Answer message leads a Continuation of this Turn;
     the strip above keeps every Turn-wide fact. -->
{#each continuations as continuation, index (continuation.key)}
	{@const running = live && index === continuations.length - 1}
	<div class="msg-container" bind:this={answerEls[continuation.key]}><AnswerMessage tool={continuation.question} /></div>
	{#if continuation.entries.length > 0}
		<ContinuationRow key={continuation.key} duration={continuationTime(continuation, running && turn.live ? now : undefined)} counts={countsPhrase(turnStats(continuation.segment))} open={panel.continuationOpen(continuation.key)} ontoggle={() => panel.toggleContinuation(continuation.key)}>
			<TurnLog class="step-log border-t border-border bg-bg px-[12px] py-[6px]" mode="shown" phase={running ? panel.phase : "settled"} pending={panel.pending} stepCount={continuation.entries.filter((entry) => entry.kind !== "resumed").length} entries={continuation.entries} {row} {onreposition} />
		</ContinuationRow>
	{/if}
{/each}

<style>
	/* Sticky insets start inside scrollport padding; clear only visible chrome. */
	.turn-activity-sticky { position:sticky; top:var(--turn-sticky-top, -1.25rem); z-index:var(--z-raised); }
	/* Pinned past the card's top, the head redraws the card's rounded top edge over its straight sides:
	   ::before paints the page into the corners, ::after the card's border and fill. Unpinned, both land on the card's own. */
	.turn-activity-sticky::before, .turn-activity-sticky::after { content:""; position:absolute; inset:-1px -1px 0; z-index:-1; }
	.turn-activity-sticky::before { background:var(--color-bg); }
	.turn-activity-sticky::after { background:var(--color-turn-bg); border:1px solid var(--color-border); border-bottom:0; border-radius:14px 14px 0 0; }
	.turn-inline-card { --card-background:var(--color-bg); }
	/* Latest clearance must exist before the first head resize observation. */
	.turn-head-card :global([data-log-part]), .turn-head-card :global([data-log-part] :is(a, button, input, select, textarea, [tabindex])), .turn-head-card :global([data-testid="surfacing-msg-card"]) { scroll-margin:var(--turn-reveal-margin, 0px) 0 3.5rem; }
	.turn-inline-card.ask { --card-border:color-mix(in srgb,var(--color-status-ask) 65%,var(--color-bg)); }
	.turn-card-caret { position:absolute; top:-6px; width:12px; height:12px; background:var(--card-background); border-top:1px solid var(--card-border,var(--color-border)); border-left:1px solid var(--card-border,var(--color-border)); transform:translateX(-50%) rotate(45deg); }
	.surface-head-chips { display:contents; }
	.mark-toast { display:flex; align-items:center; gap:10px; width:fit-content; max-width:100%; min-height:34px; margin:10px auto 2px; padding:4px 5px 4px 14px; border-radius:999px; background:var(--color-inverse-bg); color:var(--color-inverse-text); font-size:13px; box-shadow:0 8px 24px rgb(0 0 0 / .22); }
</style>
