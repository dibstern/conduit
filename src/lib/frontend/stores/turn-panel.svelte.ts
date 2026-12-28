import { tick, untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import type { CategorySet } from "../../contracts/category-set.js";
import type { MessageSurfacingStatus } from "../../contracts/message-surfacing.js";
import { assertNever } from "../../utils.js";
import type { ToolMessage } from "../types.js";
import { answersInDock } from "../utils/question-outcome.js";
import { openAsk } from "../utils/surface-turn.js";
import {
	type PanelView,
	type ShowStop,
	SURFACE_LEVELS,
	type SurfaceLevel,
} from "../utils/turn-stops.js";
import {
	type Continuation,
	isOpenHandBack,
	type Turn,
	type TurnPhase,
	turnLog,
	turnPhase,
} from "../utils/turns.js";
import {
	makeSurfaceDefault,
	sessionSurfaceLevel,
	setSessionSurfaceLevel,
	touchSurfaceSession,
} from "./message-surfacing.svelte.js";
import { pendingQuestionFor } from "./permissions.svelte.js";
import {
	repositionWithoutController,
	turnTargetTop,
} from "./scroll-controller.svelte.js";
import { setTurnMinimised, turnMinimised } from "./turn-minimisation.svelte.js";

export type TurnPanel<Stop extends ShowStop = ShowStop> =
	| { kind: "collapsed" }
	| { kind: "open"; view: PanelView<Stop> };
type TurnChoice = "level" | "log" | "qa" | "usage" | "tasks";

export type TurnTarget =
	| { kind: "message"; uuid: string }
	| { kind: "step"; id: string }
	| { kind: "task"; id: string };
const targetId = (target: TurnTarget) =>
	target.kind === "message" ? target.uuid : target.id;
/** The view a step or task target forces; a message's depends on the pick. */
const REVEAL_STOPS = { step: "log", task: "tasks" } as const satisfies Record<
	Exclude<TurnTarget["kind"], "message">,
	TurnChoice
>;
export type PendingReveal = { turnId: string; target: TurnTarget; seq: number };
const pending = new SvelteMap<symbol, PendingReveal>();
const receipts = new Map<number, (result: "landed" | "missing") => void>();
let sequence = 0;

/** A mounted destination, rather than a broadcast or DOM search, proves a landing. */
export async function revealTurnTarget(
	viewId: symbol,
	turnId: string,
	target: TurnTarget,
): Promise<"landed" | "missing"> {
	const previous = pending.get(viewId);
	if (previous) receipts.get(previous.seq)?.("missing");
	const seq = ++sequence;
	const landed = new Promise<"landed" | "missing">((resolve) =>
		receipts.set(seq, resolve),
	);
	pending.set(viewId, { turnId, target, seq });
	void tick().then(async () => {
		for (let frame = 0; frame < 2; frame++)
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => resolve()),
			);
		if (pending.get(viewId)?.seq === seq) pending.delete(viewId);
		receipts.get(seq)?.("missing");
		receipts.delete(seq);
	});
	return landed;
}

/** Svelte action shared by the mounted log row and message card. */
export function landTurnTarget(
	node: HTMLElement,
	input: {
		pending: PendingReveal | null;
		target: TurnTarget;
		ack: (seq: number) => void;
		navigation?: "scroll" | "in-place";
		scroll?: ((node: HTMLElement) => void) | undefined;
	},
) {
	let current = input;
	function land(next: typeof input) {
		current = next;
		if (!next.pending) return;
		const seq = next.pending.seq;
		// Updates can reach a kept log row before its parent loses `hidden`.
		void tick().then(() => {
			const { pending, target, ack, navigation = "scroll", scroll } = current;
			if (pending?.seq !== seq || !node.isConnected) return;
			if (
				pending.target.kind !== target.kind ||
				targetId(pending.target) !== targetId(target)
			)
				return;
			if (navigation === "scroll") {
				if (scroll) scroll(node);
				else
					void repositionWithoutController(
						node.closest<HTMLElement>('[aria-label="Transcript"]') ?? undefined,
						{ top: () => turnTargetTop(node) },
					);
				node.focus({ preventScroll: true });
			}
			ack(pending.seq);
		});
	}
	land(input);
	return { update: land };
}

// Page-lifetime choices survive remounts and paging, but never go to storage.
const choices = new SvelteMap<
	string,
	{
		settled: TurnChoice | null;
		live: {
			choice: TurnChoice;
			segment: number;
			phase: "live" | "waiting";
		} | null;
		/** Whether the Tasks tab shows its Finished tasks. */
		finished: boolean;
		/** The Tasks tab's open row: one task id, or none. */
		opened: string | null;
	}
>();
/** A Turn Waiting on a question opens Q&A, unless the Question dock answers it. */
const liveDefault = (waiting: boolean, handBack?: ToolMessage): TurnChoice =>
	waiting &&
	!(handBack && answersInDock(handBack, pendingQuestionFor(handBack.id)))
		? "qa"
		: "log";
/** Each Continuation's open state, keyed by its Turn and its own key. */
const continuationsOpen = new SvelteMap<string, boolean>();

const continuationOpenKey = (turnKey: string, key: string) =>
	JSON.stringify([turnKey, key]);
/** The reader's choice for a Continuation, else `fallback`. */
const chosenOpen = (turnKey: string, key: string, fallback: boolean) =>
	continuationsOpen.get(continuationOpenKey(turnKey, key)) ?? fallback;
/** A landed reveal leaves its Continuation open. */
function keepOpen(turnKey: string, key: string | undefined): void {
	if (key) continuationsOpen.set(continuationOpenKey(turnKey, key), true);
}
const revealedPart = (reveal: PendingReveal | null) =>
	reveal && targetId(reveal.target);
/** The Continuation whose work holds a part, if any. */
const continuationHolding = (
	continuations: readonly Continuation[],
	partId: string | null,
): string | undefined =>
	continuations.find(({ segment }) =>
		segment.activity.some((part) => part.uuid === partId),
	)?.key;
const lastContinuation = (continuations: readonly Continuation[]) =>
	continuations.at(-1)?.key;
/** A running Turn keeps its last Continuation open by default. */
const runningLast = (
	phase: TurnPhase,
	continuations: readonly Continuation[],
	key: string,
) => phase !== "settled" && lastContinuation(continuations) === key;
/** The panel folds as settled once an Answer message follows the Turn's work. */
const foldPhaseOf = (
	continuations: readonly Continuation[],
	phase: TurnPhase,
): TurnPhase => (continuations.length > 0 ? "settled" : phase);
const turnKeyOf = (sessionId: string | undefined, turnId: string) =>
	JSON.stringify([sessionId ?? "", turnId]);
/** This view's pending reveal, when it targets this Turn. */
function pendingRevealFor(
	viewId: symbol,
	turnId: string,
): PendingReveal | null {
	const entry = pending.get(viewId);
	return entry?.turnId === turnId ? entry : null;
}
const messageStops = [...SURFACE_LEVELS, "log"] as const;
const logStops = ["log"] as const;

interface PanelInput {
	readonly viewId: symbol;
	readonly sessionId: string | undefined;
	readonly turn: Turn;
	readonly jev: boolean;
	readonly processing: boolean;
	readonly latestTurn: boolean;
	readonly newestSettledTurn: boolean;
	readonly status: MessageSurfacingStatus;
	readonly categorySet: CategorySet;
	/** Whether the Turn launched a task, so it has a Tasks tab. */
	readonly hasTasks: boolean;
}

export interface TurnPanelState<Stop extends ShowStop = ShowStop> {
	/** The Turn's own phase, for its strip label and clock. */
	readonly phase: TurnPhase;
	/** The phase the panel folds by: settled once an Answer message follows the work. */
	readonly foldPhase: TurnPhase;
	readonly hasHandBacks: boolean;
	readonly hasTasks: boolean;
	/** Whether the Tasks tab shows its Finished tasks. */
	readonly finished: boolean;
	/** The Tasks tab's open row, kept with the pick like Finished. */
	readonly opened: string | null;
	readonly stops: [Stop] extends ["log"]
		? typeof logStops
		: typeof messageStops | typeof logStops;
	readonly view: TurnPanel<Stop>;
	readonly saved: SurfaceLevel;
	readonly overridden: boolean;
	readonly pending: PendingReveal | null;
	readonly target: TurnTarget | null;
	ack(seq: number): void;
	open(): void;
	collapse(): void;
	show(stop: Stop): void;
	usage(): void;
	qa(): void;
	/** Open the Tasks tab; "finished" also expands Finished. */
	tasks(at?: "finished"): void;
	showFinished(open: boolean): void;
	/** Open one Tasks row in place, closing any other; null closes it. */
	openRow(id: string | null): void;
	makeDefault(): Promise<void>;
	resetLevel(): void;
	/** Open while it holds a pending reveal, then by the reader's choice, else
	 * while it is the running Turn's last Continuation. */
	continuationOpen(key: string): boolean;
	toggleContinuation(key: string): void;
}

export function createTurnPanel(
	input: PanelInput & { readonly jev: false },
): TurnPanelState<"log">;
export function createTurnPanel(input: PanelInput): TurnPanelState;
export function createTurnPanel(input: PanelInput): TurnPanelState {
	const stops = $derived(input.jev ? messageStops : logStops);
	const key = $derived(turnKeyOf(input.sessionId, input.turn.id));
	const reveal = $derived(pendingRevealFor(input.viewId, input.turn.id));
	const revealStop = $derived.by(() => {
		if (!reveal) return null;
		return reveal.target.kind === "message"
			? choice === "log"
				? "log"
				: "level"
			: REVEAL_STOPS[reveal.target.kind];
	});
	const phase = $derived(
		turnPhase(input.turn, input.processing, input.latestTurn),
	);
	const saved = $derived(
		sessionSurfaceLevel(input.sessionId) ?? input.status.defaultLevel,
	);
	const log = $derived(turnLog(input.turn));
	const foldPhase = $derived(foldPhaseOf(log.continuations, phase));
	const parts = $derived(log.segment.activity);
	// The Question dock answers every question, blocking or async, so Q&A holds plans.
	const handBacks = $derived(
		log.handBacks.filter(
			(tool) => !answersInDock(tool, pendingQuestionFor(tool.id)),
		),
	);
	const hasHandBacks = $derived(handBacks.length > 0);
	const revealedIn = $derived(
		continuationHolding(log.continuations, revealedPart(reveal)),
	);
	const continuationOpen = (continuation: string) =>
		revealedIn === continuation ||
		chosenOpen(
			key,
			continuation,
			runningLast(phase, log.continuations, continuation),
		);
	const allRead = $derived(
		parts.some((part) => part.type === "assistant") &&
			parts.every(
				(part) => part.type !== "assistant" || part.surfacingRead === true,
			),
	);
	// A plan still waiting on the user keeps Q&A in view.
	const openHandBack = $derived(
		handBacks.some((tool) => isOpenHandBack(tool, pendingQuestionFor(tool.id))),
	);
	const collapsed = $derived(
		turnMinimised(input.sessionId, input.turn.id) ??
			(!((foldPhase !== "settled" && hasHandBacks) || openHandBack) &&
				(!input.jev ||
					input.status.turnsOpen === "minimised" ||
					(input.status.turnsOpen === "auto" &&
						foldPhase === "settled" &&
						!input.newestSettledTurn &&
						allRead &&
						!openAsk(parts, input.categorySet, input.latestTurn)))),
	);
	const choice = $derived.by(() => {
		const stored = choices.get(key);
		switch (foldPhase) {
			case "live":
			case "waiting":
				return stored?.live?.segment === input.turn.segments.length - 1 &&
					(phase === "waiting" || stored.live.phase === "live")
					? stored.live.choice
					: liveDefault(phase === "waiting", log.segment.handBack);
			case "settled":
				return stored?.settled ?? (openHandBack ? "qa" : null);
			default:
				return assertNever(foldPhase);
		}
	});
	const view = $derived.by((): TurnPanel => {
		if (collapsed && !reveal) return { kind: "collapsed" };
		const selected = revealStop ?? choice;
		// Jev off offers only Full log, so the saved level falls back to it.
		const level = stops.find((stop) => stop === saved) ?? stops[0];
		switch (selected) {
			case "qa":
				if (hasHandBacks) return { kind: "open", view: { kind: "qa" } };
				return {
					kind: "open",
					view: { kind: "show", stop: level },
				};
			case "usage":
				return { kind: "open", view: { kind: "usage" } };
			case "tasks":
				if (input.hasTasks) return { kind: "open", view: { kind: "tasks" } };
				return {
					kind: "open",
					view: { kind: "show", stop: level },
				};
			case null:
			case "level":
			case "log":
				return {
					kind: "open",
					view: {
						kind: "show",
						stop: selected === "log" ? "log" : level,
					},
				};
			default:
				return assertNever(selected);
		}
	});
	function stored() {
		return (
			choices.get(key) ?? {
				settled: null,
				live: null,
				finished: false,
				opened: null,
			}
		);
	}
	function pick(choice: TurnChoice) {
		const previous = stored();
		switch (foldPhase) {
			case "live":
			case "waiting":
				choices.set(key, {
					...previous,
					// Tasks outlive the reply, so the pick stays when the Turn settles.
					...(choice === "tasks" ? { settled: choice } : {}),
					live: {
						choice,
						segment: input.turn.segments.length - 1,
						phase: foldPhase,
					},
				});
				return;
			case "settled":
				choices.set(key, { ...previous, settled: choice });
				return;
			default:
				assertNever(foldPhase);
		}
	}
	function open() {
		// Working inside an already open Turn leaves Auto in charge.
		if (!collapsed) return;
		setTurnMinimised(input.sessionId, input.turn.id, false);
	}
	$effect(() => {
		const sessionId = input.sessionId;
		if (sessionId && input.jev) untrack(() => touchSurfaceSession(sessionId));
	});
	return {
		get phase() {
			return phase;
		},
		get foldPhase() {
			return foldPhase;
		},
		get hasHandBacks() {
			return hasHandBacks;
		},
		get hasTasks() {
			return input.hasTasks;
		},
		get finished() {
			return stored().finished;
		},
		get opened() {
			return stored().opened;
		},
		get stops() {
			return stops;
		},
		get view() {
			return view;
		},
		get saved() {
			return saved;
		},
		get overridden() {
			return sessionSurfaceLevel(input.sessionId) !== undefined;
		},
		get pending() {
			return reveal;
		},
		get target() {
			return reveal?.target ?? null;
		},
		ack(seq) {
			if (!reveal || reveal.seq !== seq) return;
			open();
			pick(revealStop ?? "level");
			keepOpen(key, revealedIn);
			pending.delete(input.viewId);
			receipts.get(seq)?.("landed");
			receipts.delete(seq);
		},
		open,
		collapse() {
			setTurnMinimised(input.sessionId, input.turn.id, true);
		},
		show(stop) {
			if (!stops.some((available) => available === stop)) return;
			switch (stop) {
				case "log":
					pick("log");
					break;
				case "final":
				case "key":
				case "balanced":
				case "all":
					if (input.sessionId) setSessionSurfaceLevel(input.sessionId, stop);
					pick("level");
					break;
				default:
					assertNever(stop);
			}
			open();
		},
		usage() {
			pick("usage");
			open();
		},
		qa() {
			if (!hasHandBacks) return;
			pick("qa");
			open();
		},
		tasks(at) {
			if (!input.hasTasks) return;
			pick("tasks");
			if (at === "finished") choices.set(key, { ...stored(), finished: true });
			open();
		},
		showFinished(finished) {
			choices.set(key, { ...stored(), finished });
		},
		openRow(opened) {
			choices.set(key, { ...stored(), opened });
		},
		async makeDefault() {
			if (input.sessionId) await makeSurfaceDefault(input.sessionId, saved);
		},
		resetLevel() {
			if (input.sessionId) setSessionSurfaceLevel(input.sessionId, null);
		},
		continuationOpen,
		toggleContinuation(continuation) {
			continuationsOpen.set(
				continuationOpenKey(key, continuation),
				!continuationOpen(continuation),
			);
		},
	};
}
