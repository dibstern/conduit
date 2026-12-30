<!-- Single session entry in the sidebar list. Three lines: project with the state
     word at its right end, title, then the last update with the git icon at the
     bottom right, after the computer it runs on when that is another one.
     Under a project heading the project line drops and the state
     ends the title line. Supports inline rename and the three-dot menu. -->

<script module lang="ts">
	import type { SessionAttention } from "../../types.js";
	import { serverNow } from "../../stores/clock.svelte.js";

	type Density = "comfortable" | "dense";

	// One word per tier; idle says nothing, so a quiet list stays quiet. The
	// word on screen is what the row wants from you; the spoken form is a
	// state, because a screen reader reads a link's label as a description of
	// the row rather than as a button.
	export const ATTENTION_DISPLAY: Record<
		SessionAttention,
		{
			word: string;
			spoken: string;
			colour: string;
		}
	> = {
		"needs-approval": {
			word: "Approve",
			spoken: "Needs approval",
			colour: "text-status-ask",
		},
		"needs-reply": {
			word: "Reply",
			spoken: "Needs reply",
			colour: "text-status-ask",
		},
		error: {
			word: "Failed",
			spoken: "Failed",
			colour: "text-error",
		},
		working: {
			word: "Working",
			spoken: "Working",
			colour: "text-session-working",
		},
		monitoring: {
			// A word, not elapsed time, because the wait has no expected end.
			word: "Monitoring",
			spoken: "Monitoring",
			colour: "text-session-monitoring",
		},
		"done-unread": {
			word: "Unread",
			spoken: "Done, unread",
			colour: "text-session-done",
		},
		idle: {
			word: "",
			spoken: "",
			colour: "text-session-idle",
		},
	};

</script>

<script lang="ts">
	import type { SessionInfo } from "../../types.js";
	import { sessionAttention } from "../../stores/session.svelte.js";
	import { formatClockTime } from "../../utils/format.js";
	import Icon from "../ui/Icon.svelte";
	import SessionRow from "../ui/SessionRow.svelte";
	import SessionStatusGlyph from "../ui/SessionStatusGlyph.svelte";
	import Button from "../ui/Button.svelte";
	import SessionRenameInput from "./SessionRenameInput.svelte";
	import ProjectMark from "../ui/ProjectMark.svelte";
	import Tooltip from "../ui/Tooltip.svelte";
	import { isSessionPreparing, isSessionWoken } from "../../stores/session.svelte.js";
	import { preparingLine } from "../../utils/launch-rail.js";
	import { getWokenSessionText } from "../../utils/session-lifecycle.js";
	import { getSessionActionState, getSwipeStage, LONG_PRESS_DELAY_MS, MOVEMENT_SLOP_PX } from "../../utils/swipe.js";
	import { onDestroy } from "svelte";
	import { dismiss } from "../../actions/use-dismiss.svelte.js";
	import { openSessionView } from "../../stores/session-view.svelte.js";
	import { allowsTool } from "../../stores/environment-session.svelte.js";
	import type { SessionComputer } from "../../stores/remote-sessions.svelte.js";

	let {
		session,
		projectLabel,
		projectAccent,
		computer,
		computerNamed = false,
		href = "",
		active = false,
		renaming: isRenaming = false,
		selectMode = false,
		selected = false,
		density = "comfortable",
		settled = false,
		snoozed = false,
		branch,
		worktreePath,
		snoozedUntilText,
		now = serverNow(),
		pinned = false,
		inPinnedGroup = false,
		onswitchsession,
		ontoggleselection,
		oncontextmenu: oncontextmenuProp,
		onsettle,
		onmarkread,
		onpin,
		onsnooze,
		onunsnooze,
		oncommitsnooze,
		heldSessionId,
		onholdchange,
		menuOpen = false,
		onrenamestart,
		onrenameend,
	}: {
		session: SessionInfo;
		// `| undefined` because the list passes it unconditionally before the
		// attached project's slug is available.
		projectLabel?: string | undefined;
		projectAccent?: string | undefined;
		/** The paired computer it runs on; unset on this one. */
		computer?: SessionComputer | undefined;
		/** A heading or the list's scope already names that computer. */
		computerNamed?: boolean;
		href?: string;
		active?: boolean;
		renaming?: boolean;
		selectMode?: boolean;
		selected?: boolean;
		density?: Density;
		settled?: boolean;
		snoozed?: boolean;
		branch?: string | undefined;
		/** Set when the session works in a worktree rather than the project's main folder. */
		worktreePath?: string | undefined;
		snoozedUntilText?: string | undefined;
		now?: number;
		pinned?: boolean;
		inPinnedGroup?: boolean;
		onswitchsession?: (id: string) => void;
		ontoggleselection?: (id: string) => void;
		oncontextmenu?: (session: SessionInfo, anchor: HTMLElement, trigger?: "touch") => void;
		onsettle?: (id: string, next: boolean) => boolean | void | Promise<boolean | void>;
		onmarkread?: (id: string) => void;
		onpin?: (id: string, next: boolean) => void;
		onsnooze?: (id: string) => void;
		onunsnooze?: (id: string) => void;
		oncommitsnooze?: (id: string) => void;
		heldSessionId?: string | null;
		onholdchange?: (id: string | null) => void;
		/** This row's action menu is open: keep its anchor and commands on screen. */
		menuOpen?: boolean;
		/**
		 * Asks the list to put this row in rename mode. The list owns that state
		 * because a row is rebuilt when its session changes status group, and a
		 * rename held here would end mid-typing.
		 */
		onrenamestart?: () => void;
		onrenameend?: () => void;
	} = $props();

	const CLICK_SUPPRESSION_MS = 450;
	const NATIVE_CONTEXT_MENU_SUPPRESSION_MS = 1_000;

	let moreBtnEl: HTMLButtonElement | HTMLAnchorElement | undefined =
		$state(undefined);
	let rowEl: HTMLAnchorElement | undefined = $state();
	let offset = $state(0);
	let dragging = $state(false);
	let heldDirection = $state<"settle" | "snooze" | null>(null);
	let confirmingSettle = $state(false);
	let activePointer: number | null = null;
	let startX = 0;
	let startY = 0;
	let gesture: "pending" | "horizontal" | "scroll" = "pending";
	let longPressTimer: ReturnType<typeof setTimeout> | undefined;
	let suppressClick = false;
	let suppressTimer: ReturnType<typeof setTimeout> | undefined;
	let suppressNativeContextMenu = false;
	// The sheet opens under a finger that is still down. Its release would
	// otherwise reach the sheet as mousedown and click at the lift point,
	// focusing or running whichever item is now under it.
	let consumeTouchEnd = false;

	const displayTitle = $derived(session.title || "New Session");
	// A title that changes while the row is on screen (auto-name or rename)
	// plays the gleam once. The row's first render must not, or every row would
	// shine on page load, so the previous title is tracked outside state.
	let renderedTitle: string | undefined;
	let gleamingTitle = $state<string>();
	$effect(() => {
		if (renderedTitle !== undefined && displayTitle !== renderedTitle) gleamingTitle = displayTitle;
		renderedTitle = displayTitle;
	});
	const gleaming = $derived(gleamingTitle === displayTitle);
	// How far a clipped title has to travel for its end to show, measured when
	// the pointer enters because that is when the hover marquee starts.
	let titleEl = $state<HTMLElement>();
	let marqueeShift = $state(0);
	const actions = $derived(getSessionActionState(session, now));
	const swipeStage = $derived.by(() => {
		const stage = getSwipeStage(offset, rowEl?.getBoundingClientRect().width ?? 0);
		return offset > 0 && actions.settleDisabledReason && stage === "commit" ? "reveal" : stage;
	});
	const swipeDirection = $derived(offset > 0 ? "settle" : "snooze");
	const swipeAllowed = $derived(canSwipe(swipeDirection));
	const canMarkRead = $derived(!settled && !actions.settled && !snoozed && !actions.snoozed && onmarkread != null);
	const shelfRow = $derived(settled || snoozed);
	// Absolute, so a glance says when, not how long ago: "Today 2:02 PM",
	// "Yesterday 6:40 PM", "Mon, Dec 8, 11:15 AM".
	const updatedText = $derived.by(() => {
		if (session.updatedAt == null) return "";
		const date = new Date(session.updatedAt);
		const today = new Date(now);
		const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
			- new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()) / 86_400_000);
		const time = formatClockTime(date.getTime());
		if (days === 0) return `Today ${time}`;
		if (days === 1) return `Yesterday ${time}`;
		const day = date.toLocaleDateString(undefined, {
			weekday: "short", day: "numeric", month: "short",
			...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" as const }),
		});
		return `${day}, ${time}`;
	});
	// A snooze with no wake time reads "No timer", which takes no "Until".
	const metaText = $derived(
		!snoozed || !snoozedUntilText ? updatedText
		: session.snoozedUntil == null ? snoozedUntilText
		: `Until ${snoozedUntilText}`,
	);
	// While its worktree is made, the row says which Git step it is on in place of its time.
	const preparing = $derived(isSessionPreparing(session));
	const metaLine = $derived(preparing ? preparingLine(session.launchSteps) : metaText);
	const woken = $derived(isSessionWoken(session, now) && !snoozed);
	const wokeReason = $derived(session.wokenAt != null ? (session.wokeBecause ?? "time") : "time");
	const wokeText = $derived(getWokenSessionText(session));
	const wokeColour = $derived(
		wokeReason === "approval" ? "bg-warning/10 text-warning" :
		wokeReason === "question" ? "bg-status-ask/10 text-status-ask" :
		wokeReason === "error" ? "bg-error/10 text-error" :
		wokeReason === "turn" ? "bg-success/10 text-success" : "bg-accent-bg text-accent",
	);
	const gitLabel = $derived(branch && worktreePath ? `Worktree: ${worktreePath} (${branch})` : branch);
	// Controlled so a tap opens it on a phone, where a tooltip has no hover.
	let gitOpen = $state(false);

	const offline = $derived(computer?.access === "offline");
	const locked = $derived(computer !== undefined && computer.access !== "interactive");
	const accessText = $derived(offline ? "offline" : locked ? "read only" : "");
	let computerOpen = $state(false);

	// The server derives the tier in one place and the row only reads it. It is
	// deliberately not re-derived from `processing`, the local phase or the
	// pending counts: a second derivation could disagree with the section this
	// row is filed under, and two answers on one screen is worse than either.
	const attention = $derived(sessionAttention(session));
	const status = $derived(ATTENTION_DISPLAY[attention]);
	// Settled and snoozed rows sit on their shelves whatever their tier, and an
	// idle pinned row says Pinned; anything else the tier has to say wins.
	const stateWord = $derived.by(() => {
		if (settled) return { word: session.settledAutomatically ? "Auto-settled" : "Settled", colour: "text-success" };
		if (snoozed) return { word: "Snoozed", colour: "text-status-snoozed" };
		if (attention === "idle" && pinned) return { word: "Pinned", colour: "text-status-pinned" };
		return status.word ? status : undefined;
	});
	// A bold title means the row has something for you: a prompt, an error or
	// an unread turn. A running row stays quiet, since its animated glyph and
	// the Running section already say so; bold there read as unread.
	const quietTitle = $derived(
		attention === "idle" || attention === "working" || attention === "monitoring" || shelfRow,
	);
	const titleClass = $derived(quietTitle
		? "font-normal text-text-secondary"
		: "font-medium text-text");
	const picked = $derived(selectMode && selected);
	const selectionControlClass = $derived.by(() => {
		if (active) return selected ? "text-accent" : "text-text-muted";
		return selected ? "text-accent" : "text-text-muted";
	});

	// Status first, per the design reference. A screen reader user scanning the
	// list hears what a row wants before its title. This overrides the row's own
	// text as the accessible name, which is why title, project and time are
	// repeated here.
	const ariaLabel = $derived(
		[
			settled ? "Settled" : snoozed ? "Snoozed" : status.spoken,
			pinned ? "Pinned" : "",
			displayTitle,
			projectLabel,
			computer?.name,
			accessText,
			gitLabel,
			metaLine,
			woken ? wokeText : "",
		]
			.filter((part) => part)
			.join(", "),
	);

	function handleClick(e: MouseEvent) {
		if (e.defaultPrevented) return;
		if (heldDirection) { e.preventDefault(); e.stopPropagation(); closeHold(); return; }
		if (!onswitchsession) return;
		e.preventDefault();
		if (!isRenaming) onswitchsession(session.id);
	}

	// The badge opens the session's Servers view, arriving there if it is not the open one.
	function openServers(e: MouseEvent) {
		e.preventDefault();
		e.stopPropagation();
		openSessionView(session.id, "servers");
		onswitchsession?.(session.id);
	}

	function suppressGestureClick(e: MouseEvent) {
		if (!suppressClick && !heldDirection) return;
		e.preventDefault();
		e.stopPropagation();
		// The click trailing the gesture that opened a hold must not close it.
		if (suppressClick) suppressClick = false;
		else closeHold();
	}

	function armClickSuppression() {
		suppressClick = true;
		if (suppressTimer) clearTimeout(suppressTimer);
		suppressTimer = setTimeout(
			() => { suppressClick = false; },
			CLICK_SUPPRESSION_MS,
		);
	}

	function closeHold(notify = true) {
		heldDirection = null;
		offset = 0;
		if (notify) onholdchange?.(null);
	}

	$effect(() => {
		if (heldSessionId !== undefined && heldSessionId !== session.id && heldDirection) closeHold(false);
	});

	// Registered only while a tray is held, so idle rows add no document
	// listeners. A tap outside closes the tray and does nothing else.
	$effect(() => {
		const area = rowEl?.parentElement;
		if (!heldDirection || !area || confirmingSettle) return;
		return dismiss(area, { onDismiss: () => closeHold(), consumeClick: true }).destroy;
	});

	function clearLongPress() {
		if (longPressTimer) clearTimeout(longPressTimer);
		longPressTimer = undefined;
	}

	function canSwipe(direction: "settle" | "snooze") {
		return direction === "settle"
			? actions.settleDisabledReason == null || canMarkRead
			: actions.snoozeVisible && (actions.snoozed || actions.snoozeDisabledReason == null);
	}

	function stopPointer() {
		window.removeEventListener("pointermove", movePointer);
		window.removeEventListener("pointerup", finishPointer);
		window.removeEventListener("pointercancel", cancelPointer);
		clearLongPress();
		activePointer = null;
		dragging = false;
	}

	function startPointer(event: PointerEvent) {
		if (event.pointerType !== "touch" || selectMode || isRenaming || !oncontextmenuProp || (event.target as Element).closest("button")) return;
		if (activePointer !== null) return;
		if (heldDirection) { closeHold(); armClickSuppression(); return; }
		activePointer = event.pointerId;
		startX = event.clientX;
		startY = event.clientY;
		gesture = "pending";
		longPressTimer = setTimeout(() => {
			if (activePointer === null || gesture !== "pending") return;
			suppressNativeContextMenu = true;
			setTimeout(
				() => { suppressNativeContextMenu = false; },
				NATIVE_CONTEXT_MENU_SUPPRESSION_MS,
			);
			openFromLongPress();
		}, LONG_PRESS_DELAY_MS);
		window.addEventListener("pointermove", movePointer);
		window.addEventListener("pointerup", finishPointer);
		window.addEventListener("pointercancel", cancelPointer);
	}

	function openFromLongPress() {
		consumeTouchEnd = true;
		if (rowEl) oncontextmenuProp?.(session, rowEl, "touch");
		stopPointer();
	}

	function movePointer(event: PointerEvent) {
		if (event.pointerId !== activePointer) return;
		const dx = event.clientX - startX;
		const dy = event.clientY - startY;
		if (gesture === "pending" && Math.max(Math.abs(dx), Math.abs(dy)) > MOVEMENT_SLOP_PX) {
			clearLongPress();
			gesture = Math.abs(dy) > Math.abs(dx) ? "scroll" : "horizontal";
		}
		if (gesture === "scroll") { stopPointer(); return; }
		if (gesture !== "horizontal") return;
		dragging = true;
		const allowed = canSwipe(dx > 0 ? "settle" : "snooze");
		offset = allowed ? dx : Math.sign(dx) * Math.min(Math.abs(dx) * 0.2, 24);
	}

	function finishPointer(event: PointerEvent) {
		if (event.pointerId !== activePointer) return;
		const wasHorizontal = gesture === "horizontal";
		const direction = offset > 0 ? "settle" : "snooze";
		const stage = canSwipe(direction) ? swipeStage : "none";
		stopPointer();
		if (!wasHorizontal) return;
		armClickSuppression();
		if (stage === "commit") {
			void runSwipeAction(direction, true);
		} else if (stage === "reveal") {
			heldDirection = direction;
			offset = direction === "settle" ? (canMarkRead ? (actions.settleDisabledReason ? 74 : 148) : 88) : -88;
			onholdchange?.(session.id);
		} else offset = 0;
	}

	function cancelPointer(event: PointerEvent) {
		if (event.pointerId !== activePointer) return;
		stopPointer();
		offset = 0;
	}

	async function runSwipeAction(direction: "settle" | "snooze", commit: boolean) {
		if (direction === "settle") {
			if (!actions.settleDisabledReason) {
				const next = !(settled || actions.settled);
				if (next) {
					if (confirmingSettle) return;
					confirmingSettle = true;
					heldDirection = "settle";
					offset = canMarkRead ? 148 : 88;
					onholdchange?.(session.id);
					try {
						await onsettle?.(session.id, next);
					} finally {
						confirmingSettle = false;
						closeHold();
					}
					return;
				}
				void onsettle?.(session.id, next);
			}
		} else if (snoozed || actions.snoozed) onunsnooze?.(session.id);
		else if (actions.snoozeVisible && !actions.snoozeDisabledReason) {
			if (commit) oncommitsnooze?.(session.id);
			else onsnooze?.(session.id);
		}
		closeHold();
	}

	onDestroy(() => { stopPointer(); if (suppressTimer) clearTimeout(suppressTimer); });

	function handleMoreClick(e: MouseEvent) {
		e.preventDefault();
		e.stopPropagation();
		if (moreBtnEl) {
			oncontextmenuProp?.(session, moreBtnEl);
		}
	}

	function handleSelectionToggle(e: MouseEvent) {
		e.preventDefault();
		e.stopPropagation();
		ontoggleselection?.(session.id);
	}

	function handleDblClick(e: MouseEvent) {
		if (selectMode || !onrenamestart) return;
		e.preventDefault();
		e.stopPropagation();
		onrenamestart();
	}

	function swipeVerb(direction: "settle" | "snooze"): string {
		if (direction === "settle") return settled || actions.settled ? "Un-settle" : "Settle";
		return snoozed || actions.snoozed ? "Unsnooze" : "Snooze";
	}

	function swipeToneClass(direction: "settle" | "snooze", stage: string): string {
		if (stage === "commit") return direction === "settle" ? "bg-success text-bg" : "bg-status-snoozed text-bg";
		return direction === "settle" ? "bg-success/15 text-success" : "bg-status-snoozed/15 text-status-snoozed";
	}

	function swipeIcon(verb: string): "check" | "moon" | "undo" {
		if (verb === "Settle") return "check";
		if (verb === "Snooze") return "moon";
		return "undo";
	}
</script>

<!-- The state word and the desktop commands share the top-right corner: the
     commands replace the word on hover and keyboard focus. -->
{#snippet corner()}
	<span class="flex h-[17px] shrink-0 items-center gap-[5px] whitespace-nowrap">
		<!-- Hidden from the accessible name because aria-label above already
		     leads with it; announcing it twice per row is noise. -->
		{#if stateWord}
			<span data-testid="session-state" class="session-item-status flex items-center gap-[4px] text-[11.5px] font-medium {stateWord.colour} {isRenaming ? '' : 'md:group-hover:hidden md:group-focus-within:hidden'} {menuOpen && !isRenaming ? 'md:hidden' : ''}" aria-hidden="true" title={settled && session.settledAutomatically ? "Settled automatically" : undefined}>
				<SessionStatusGlyph {attention} {settled} {snoozed} pinned={pinned && attention === "idle"} animate={!offline} size={12} />{stateWord.word}
			</span>
		{/if}
		{#if woken}
			<span
				data-testid="session-woke-pill"
				class="inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 font-sans text-xs font-medium {wokeColour}"
			>{wokeText}</span>
		{/if}

		{#if !selectMode && oncontextmenuProp && !isRenaming}
			<span class="-my-[2px] hidden md:group-hover:inline-flex md:group-focus-within:inline-flex {menuOpen ? 'md:inline-flex' : ''} items-center" data-testid="session-row-actions">
				<!-- Below 210px only the ellipsis stays, and its menu carries every one of these commands. -->
				<span class="contents @max-[210px]:hidden">
					<Button variant="ghost" size="row-action" tone="secondary" hoverFill="sidebar"
						data-testid={settled || actions.settled ? "session-act-unsettle" : "session-act-settle"}
						ariaLabel="{settled || actions.settled ? 'Un-settle' : 'Settle'} {displayTitle}"
						title={actions.settleDisabledReason ?? (settled || actions.settled ? "Un-settle (s)" : "Settle (s)")}
						disabled={actions.settleDisabledReason != null}
						onclick={(event) => { event.preventDefault(); event.stopPropagation(); onsettle?.(session.id, !(settled || actions.settled)); }}
					><Icon name={settled || actions.settled ? "undo" : "check"} size={13} /></Button>
					{#if actions.snoozeVisible}
						{#if snoozed || actions.snoozed}
							<Button variant="ghost" size="row-action" tone="secondary" hoverFill="sidebar"
								data-testid="session-act-unsnooze" ariaLabel="Unsnooze {displayTitle}" title="Unsnooze (z)"
								onclick={(event) => { event.preventDefault(); event.stopPropagation(); onunsnooze?.(session.id); }}
							><Icon name="undo" size={13} /></Button>
						{:else}
							<Button variant="ghost" size="row-action" tone="secondary" hoverFill="sidebar"
								data-testid="session-act-snooze" ariaLabel="Snooze {displayTitle}"
								title={actions.snoozeDisabledReason ?? "Snooze (z)"} disabled={actions.snoozeDisabledReason != null}
								onclick={(event) => { event.preventDefault(); event.stopPropagation(); onsnooze?.(session.id); }}
							><Icon name="moon" size={13} /></Button>
						{/if}
					{/if}
					<Button variant="ghost" size="row-action" tone="secondary" hoverFill="sidebar"
						data-testid={actions.pinned ? "session-act-unpin" : "session-act-pin"}
						ariaLabel="{actions.pinned ? 'Unpin' : 'Pin'} {displayTitle}" title={actions.pinned ? "Unpin (p)" : "Pin (p)"}
						onclick={(event) => { event.preventDefault(); event.stopPropagation(); onpin?.(session.id, !actions.pinned); }}
					><Icon name={actions.pinned ? "pin-off" : "pin"} size={13} /></Button>
				</span>
				<Button
					bind:element={moreBtnEl}
					variant="ghost"
					size="row-action"
					tone="secondary"
					hoverFill="sidebar"
					class="session-more-btn shrink-0"
					title="More options"
					ariaLabel="More options for {displayTitle}"
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					onclick={handleMoreClick}
				>
					<Icon name="ellipsis" size={13} />
				</Button>
			</span>
		{/if}
	</span>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="@container relative overflow-clip rounded-panel session-swipe-wrapper">
	{#if (dragging && swipeStage !== "none" && swipeAllowed) || heldDirection}
		{@const direction = heldDirection ?? swipeDirection}
		{@const verb = swipeVerb(direction)}
		{@const stage = heldDirection ? "reveal" : swipeStage}
		{#if direction === "settle" && stage === "reveal" && canMarkRead}
			<div class="absolute inset-0 flex items-stretch font-sans text-xs font-semibold">
				{#if !actions.settleDisabledReason}
					<Button
						variant="ghost"
						size="content"
						layout="flow"
						tone="inherit"
						hoverFill="none"
						data-testid="session-swipe-settle"
						data-stage={stage}
						ariaLabel="Settle {displayTitle}"
						class="flex w-[74px] shrink-0 flex-col items-center justify-center gap-1 bg-success/15 text-success"
						onclick={(event) => { event.preventDefault(); event.stopPropagation(); if (heldDirection) runSwipeAction("settle", false); }}
					>
						<Icon name="check" size={16} />
						Settle
					</Button>
				{/if}
				<Button
					variant="ghost"
					size="content"
					layout="flow"
					tone="inherit"
					hoverFill="none"
					data-testid={session.unread ? "session-swipe-mark-read" : "session-swipe-mark-unread"}
					ariaLabel="Mark {session.unread ? 'read' : 'unread'} {displayTitle}"
					class="flex w-[74px] shrink-0 flex-col items-center justify-center gap-1 bg-accent/15 text-accent"
					onclick={(event) => { event.preventDefault(); event.stopPropagation(); if (heldDirection) { onmarkread?.(session.id); closeHold(); } }}
				>
					<Icon name={session.unread ? "circle" : "circle-dot"} size={16} />
					{session.unread ? "Read" : "Unread"}
				</Button>
			</div>
		{:else}
		<Button
			variant="ghost"
			size="content"
			layout="flow"
			tone="inherit"
			hoverFill="none"
			data-testid="session-swipe-action"
			data-stage={stage}
			ariaLabel="{verb} {displayTitle}"
			class="absolute inset-0 {direction === 'settle' ? 'justify-start' : 'justify-end'} flex items-center gap-1 px-3 font-sans text-sm font-medium {swipeToneClass(direction, stage)}"
			onclick={(event) => { event.preventDefault(); event.stopPropagation(); if (heldDirection) runSwipeAction(heldDirection, false); }}
		>
			<Icon name={swipeIcon(verb)} size={16} />
			{stage === "commit" ? `Release to ${verb.toLowerCase()}` : verb}
		</Button>
		{/if}
	{/if}
<SessionRow
	bind:element={rowEl}
	href={href || undefined}
	{active}
	selected={picked}
	{density}
	{dragging}
	{offset}
	data-session-id={session.id}
	data-testid={computer ? "paired-session" : undefined}
	data-environment={computer?.id}
	aria-disabled={offline ? "true" : undefined}
	data-preparing={preparing ? "" : undefined}
	aria-label={ariaLabel}
	aria-current={active ? "page" : undefined}
	onclick={handleClick}
	onclickcapture={suppressGestureClick}
	onpointerdown={startPointer}
	onpointerenter={() => { marqueeShift = titleEl ? titleEl.scrollWidth - titleEl.clientWidth : 0; }}
	oncontextmenu={(event) => {
		if (selectMode || !oncontextmenuProp) return;
		event.preventDefault();
		if (suppressNativeContextMenu) { suppressNativeContextMenu = false; return; }
		if (activePointer !== null) { openFromLongPress(); return; }
		oncontextmenuProp(session, event.currentTarget);
	}}
	ontouchend={(event) => {
		if (consumeTouchEnd) event.preventDefault();
		consumeTouchEnd = false;
	}}
	ontouchcancel={() => { consumeTouchEnd = false; }}
>
	{#if selectMode && locked}
		<span class="w-[44px] shrink-0" aria-hidden="true"></span>
	{:else if selectMode}
		<!--
			No `tone`/`hoverFill` member fits: the colour is a four-way expression on
			two booleans and there is no hover change at all, so both axes emit
			nothing and the expression below owns the group uncontested.

			`role="checkbox"` rather than `aria-pressed`: this is one row's membership
			in a multi-select, which is what a checkbox means, and the circle/
			circle-check glyph is already drawing a checkbox. The name carries the
			title because a screen reader hears this control twenty times in a list
			and "Select session" twenty times over identifies nothing.
		-->
		<Button
			variant="ghost"
			size="content"
			tone="inherit"
			hoverFill="none"
			role="checkbox"
			aria-checked={selected}
			ariaLabel="Select {displayTitle}"
			class="self-stretch shrink-0 w-[44px] min-h-[44px] md:min-h-0 rounded duration-100 {selectionControlClass}"
			onclick={handleSelectionToggle}
		>
			<Icon name={selected ? "circle-check" : "circle"} size={18} />
		</Button>
	{/if}

	<span class="session-item-body flex min-w-0 flex-1 flex-col gap-px {offline ? 'opacity-60' : ''}">
		{#if projectLabel}
			<span class="session-item-project flex items-center gap-[5px] text-[12.5px] md:text-[11.5px] leading-[1.5] text-text-dimmer whitespace-nowrap font-sans">
				<ProjectMark accent={projectAccent} />
				<span class="session-item-project-name min-w-0 truncate">{projectLabel}</span>
				<span class="ml-auto"></span>
				{@render corner()}
			</span>
		{/if}

		<span class="flex min-w-0 items-center gap-[8px]">
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<span
				class="session-item-title flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden leading-[1.5] font-sans {titleClass}"
				ondblclick={handleDblClick}
			>
				{#if isRenaming}
					<SessionRenameInput
						{session}
						variant="row"
						class="min-h-[44px] md:min-h-0"
						onend={() => onrenameend?.()}
					/>
				{:else}
					<!-- Keyed so a second rename mid-gleam restarts it on a fresh element.
					     The outer span clips; the inner one is what the hover marquee
					     moves, so the clip stays put and reveals the title's end. The
					     marquee waits for the gleam: both are `animation`, so hovering
					     would cut the gleam short and replay it on leave. -->
					{#key displayTitle}
						{@const marquee = !gleaming && marqueeShift > 0}
						<span
							bind:this={titleEl}
							class="session-title-inner inline-block overflow-hidden text-ellipsis whitespace-nowrap min-w-0 {gleaming ? 'session-title-gleam motion-reduce:animate-none' : ''} {marquee ? 'group-hover:text-clip' : ''}"
							onanimationend={() => { gleamingTitle = undefined; }}
							><span
								class={marquee ? "group-hover:inline-block group-hover:session-title-marquee" : undefined}
								style:--marquee-shift={marquee ? `${-marqueeShift}px` : undefined}
								style:--marquee-dur={marquee ? `${Math.max(2, marqueeShift / 38)}s` : undefined}
								>{displayTitle}</span
							></span
						>
					{/key}
				{/if}
				{#if session.archivedAt != null}
					<span data-testid="session-archived-badge" class="shrink-0 text-[10px] font-medium text-text-dimmer">Archived</span>
				{/if}
				{#if pinned && !inPinnedGroup && stateWord?.word !== "Pinned"}
					<span class="shrink-0 text-status-pinned" title="Pinned session">
						<Icon name="pin" size={11} />
					</span>
				{/if}
			</span>
			{#if !projectLabel && (!isRenaming || !shelfRow)}{@render corner()}{/if}
		</span>

		<span class="flex items-center gap-[6px] text-[12.5px] md:text-[11.5px] leading-[1.5] text-text-dimmer whitespace-nowrap font-sans">
			<span class="session-item-meta min-w-0 truncate tabular-nums" data-testid={preparing ? "session-launch-line" : undefined}>{metaLine}</span>
			<span class="ml-auto"></span>
			<!-- Live dev servers: static, counted only when there are several, never a port. -->
			{#if session.servers?.length && !selectMode && !offline && allowsTool(session.id, "previews")}
				{@const count = session.servers.length}
				<Button variant="server-badge" size="server-badge" data-testid="session-server-badge"
					ariaLabel={`${count} ${count === 1 ? "server" : "servers"} running. Open Servers`}
					onclick={openServers}>
					<span aria-hidden="true" class="grid size-[9px] shrink-0 place-items-center rounded-full border-[1.4px] border-current"><span class="size-[3px] rounded-full bg-current"></span></span>
					{#if count >= 2}{count}{/if}
				</Button>
			{/if}

			<!-- Gives way before the time does, and drops to its icon in a narrow list. -->
			{#if computer && (locked || !computerNamed)}
				<Tooltip bind:open={computerOpen} side="top" align="end">
					{#snippet trigger({ props })}
						<Button {...props} variant="ghost" size="content" layout="flow" tone="inherit" hoverFill="none" touchTarget
							class="flex min-w-0 shrink-[1000] items-center gap-[5px] rounded-[5px] @max-[235px]:shrink-0"
							data-testid="session-computer" data-access={computer.access}
							ariaLabel={[computer.name, accessText].filter(Boolean).join(", ")}
							onclick={(event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); computerOpen = true; }}>
							{#if locked && !offline}<Icon name="lock" size={11} class="shrink-0" />{/if}
							{#if computerNamed}
								{#if offline}<Icon name="monitor-off" size={12} class="shrink-0" />{/if}
							{:else}
								<span class="flex min-w-0 items-center gap-[4px] rounded-[5px] border pr-[5px] pl-[4px] text-[12px] leading-[18px] md:text-[11px] md:leading-[16px] @max-[235px]:px-[4px] @max-[235px]:py-[2px] {offline ? 'border-dashed border-border' : 'border-transparent bg-text/[0.07]'}">
									<Icon name={offline ? "monitor-off" : "laptop"} size={12} class="shrink-0" />
									<span class="min-w-0 truncate @max-[235px]:hidden">{computer.name}</span>
								</span>
							{/if}
						</Button>
					{/snippet}
					<span class="block font-medium">{computer.name}</span>
					<span class="block">{computer.host}</span>
					<span class="block">{offline ? "Offline. Last known status." : locked ? "Online · Read only" : "Online · Interactive"}</span>
				</Tooltip>
			{/if}

			{#if gitLabel}
				<Tooltip bind:open={gitOpen} side="top" align="end">
					{#snippet trigger({ props })}
						<Button {...props} variant="ghost" size="content" tone="dimmer" hoverFill="none" iconOnly
							icon={worktreePath ? "folder-git-2" : "git-branch"} iconSize={12} touchTarget
							class="shrink-0 rounded"
							data-testid="session-git" data-kind={worktreePath ? "worktree" : "branch"}
							ariaLabel={gitLabel}
							onclick={(event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); gitOpen = true; }} />
					{/snippet}
					{gitLabel}
				</Tooltip>
			{/if}
		</span>
	</span>
</SessionRow>
{#if gleaming}
	<div class="session-row-sheen motion-reduce:hidden" aria-hidden="true"></div>
{/if}
</div>
