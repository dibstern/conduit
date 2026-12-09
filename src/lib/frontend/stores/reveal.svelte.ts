import { tick } from "svelte";
import type { ChatMessage } from "../types.js";
import { pendingMessage } from "../utils/turn-stops.js";
import { segmentTurns, type Turn, turnLog } from "../utils/turns.js";
import { getSessionPhase } from "./chat.svelte.js";
import {
	messageSurfacing,
	sessionJevEnabled,
} from "./message-surfacing.svelte.js";
import { repositionWithoutController } from "./scroll-controller.svelte.js";
import { findSession } from "./session.svelte.js";
import {
	primaryTranscript,
	type TranscriptView,
	transcriptFeed,
} from "./transcript.svelte.js";
import { revealTurnTarget, type TurnTarget } from "./turn-panel.svelte.js";

/** A surfaced message lands on its card; any other step on its log row. */
function stepTarget(target: ChatMessage, turn: Turn, jev: boolean): TurnTarget {
	return jev &&
		target.type === "assistant" &&
		(target.surfacingProbabilities != null ||
			!!target.surfacingMark ||
			pendingMessage(turnLog(turn).segment.activity, turn.live) === target)
		? { kind: "message", uuid: target.uuid }
		: { kind: "step", id: target.uuid };
}

/** Resolves once the view's transcript is live, or after `ms`: until then it is inert, so nothing in it takes focus. */
const live = (view: TranscriptView, ms: number) =>
	new Promise<void>((resolve) => {
		const stop = $effect.root(() => {
			$effect(() => {
				if (transcriptFeed(view.chat.transcript) === "live") settle();
			});
		});
		const timer = setTimeout(settle, ms);
		function settle() {
			clearTimeout(timer);
			queueMicrotask(stop);
			resolve();
		}
	});

/** Land in the viewed session, defaulting to the primary transcript, paging if needed.
 *  A loaded part can be named by its uuid: live parts have no message id yet.
 *  Naming a task the step launched lands on its row in the Tasks tab instead. */
export async function reveal(
	anchor: { sessionId?: string | undefined; task?: string | undefined } & (
		| { messageId: string; partId?: string | undefined }
		| { uuid: string }
	),
	view: TranscriptView = primaryTranscript,
	root?: HTMLElement,
): Promise<"landed" | "missing"> {
	const sessionId = anchor.sessionId ?? view.sessionId;
	if (!sessionId || sessionId !== view.sessionId) return "missing";
	let generation = view.generation;
	const current = () =>
		view.sessionId === sessionId && view.generation === generation;
	const chat = () => view.chat;
	const partUuid =
		"uuid" in anchor
			? anchor.uuid
			: anchor.partId === undefined
				? undefined
				: `${anchor.messageId}/${anchor.partId}`;
	const findTarget = () =>
		chat()?.messages.find((message) =>
			partUuid === undefined
				? message.type === "user" &&
					"messageId" in anchor &&
					message.messageId === anchor.messageId
				: message.uuid === partUuid,
		);
	let target = findTarget();
	let paged = false;
	if ("messageId" in anchor) {
		const loading = view.loadMessage(anchor.messageId);
		generation = view.generation;
		try {
			await loading;
		} catch {
			return "missing";
		}
		if (!current()) return "missing";
		paged = true;
		target = findTarget();
		if (!target) return "missing";
	}
	while (!target && chat()?.historyHasMore) {
		const oldestId = chat()?.transcript?.rows[0]?.id;
		try {
			const loading = view.loadOlder();
			generation = view.generation;
			await loading;
			paged = true;
		} catch {
			return "missing";
		}
		if (!current()) return "missing";
		target = findTarget();
		if (!target && chat()?.transcript?.rows[0]?.id === oldestId)
			return "missing";
	}
	if (!target) return "missing";

	if (paged) {
		// Let prepending preserve the reading position before the destination scrolls.
		await tick();
		if (!current()) return "missing";
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => resolve()),
		);
	}
	// Back to a session lands while it catches up: wait, so the landing can focus.
	await live(view, 2000);
	if (!current()) return "missing";
	const turns = segmentTurns(
		chat()?.messages ?? [],
		getSessionPhase(sessionId) !== "idle" && view.window.kind === "latest",
	);
	const turn = turns.find((turn) =>
		turnLog(turn).segment.activity.some((part) => part.uuid === target.uuid),
	);
	if (turn) {
		const jev = sessionJevEnabled(
			findSession(sessionId),
			messageSurfacing.status,
		);
		const result = await revealTurnTarget(
			view.id,
			turn.id,
			anchor.task
				? { kind: "task", id: anchor.task }
				: stepTarget(target, turn, jev),
		);
		return current() ? result : "missing";
	}
	// User messages and the Turn's trailing reply live outside the panel.
	const scope = root ?? document.getElementById("messages");
	for (let frame = 0; frame <= 2; frame++) {
		if (!current()) return "missing";
		const element = scope?.querySelector<HTMLElement>(
			`[data-uuid="${CSS.escape(target.uuid)}"]`,
		);
		if (element) {
			const step = {
				top: () => {
					if (!scope) return null;
					const box = element.getBoundingClientRect();
					const viewport = scope.getBoundingClientRect();
					const padding = getComputedStyle(scope);
					const margin = getComputedStyle(element);
					return (
						scope.scrollTop +
						box.top -
						viewport.top -
						scope.clientTop +
						(box.height -
							scope.clientHeight +
							(Number.parseFloat(margin.scrollMarginBottom) || 0) -
							(Number.parseFloat(margin.scrollMarginTop) || 0) +
							(Number.parseFloat(padding.scrollPaddingBottom) || 0) -
							(Number.parseFloat(padding.scrollPaddingTop) || 0)) /
							2
					);
				},
			};
			if (view.reposition) await view.reposition(step);
			else await repositionWithoutController(scope ?? undefined, step);
			return "landed";
		}
		if (frame < 2)
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => resolve()),
			);
	}
	return "missing";
}
