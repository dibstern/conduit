<!-- Scrollable message container with auto-scroll and scroll-to-bottom button. -->
<!-- Renders history messages, live chat messages, and inline permission/question cards. -->
<!-- Preserves #messages ID for E2E. -->

<script module lang="ts">
	const reportedMissingPrompts = new Set<string>();
</script>

<script lang="ts">
	import TranscriptJump from "../ui/TranscriptJump.svelte";
	import Icon from "../ui/Icon.svelte";
	import { tick, untrack } from "svelte";
	import type { ChatMessage, SystemMessage as SystemMessageType } from "../../types.js";
	import {
		consumeScrollRequest,
		getSessionPhase,
		isLlmActive,
		isProcessing,
		insertInputDraft,
	} from "../../stores/chat.svelte.js";
	import { findSession, sessionState } from "../../stores/session.svelte.js";
	import { localSendsIn } from "../../stores/turn.svelte.js";
	import { getBrowserClientId } from "../../stores/client-identity.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import { discoveryState, getSessionDriver } from "../../stores/discovery.svelte.js";
	import { heldRoot, sessionRuns } from "../../stores/root-tasks.svelte.js";
	import { tasksClosingEnds } from "../../../root-tasks.js";
	import { splitAtForkPoint } from "../../utils/fork-split.js";
	import { hasTasks, turnStart, turnTasks } from "../../utils/turn-tasks.js";
	import ForkContextBlock from "./ForkContextBlock.svelte";
	import ForkDivider from "./ForkDivider.svelte";
	import {approvalKey, permissionsState, getLocalPermissions } from "../../stores/permissions.svelte.js";
	import { dockedRequests } from "../../stores/answering.svelte.js";
	import { docks } from "../../utils/question-outcome.js";
	import { createScrollController } from "../../stores/scroll-controller.svelte.js";
	import {
		noteScrollGesture,
		noteSessionChanged,
		sessionViewState,
	} from "../../stores/session-view.svelte.js";
	import {
		asyncAnsweredQuestions,
		economics,
		forkMessageIdAtReply,
		lastResult,
		segmentPageIds,
		segmentTurns,
		turnLog,
		type TranscriptMark,
		type Turn,
	} from "../../utils/turns.js";
	import UserMessage from "./UserMessage.svelte";
	import AnswerMessage from "./AnswerMessage.svelte";
	import MessageNavigationRail from "./MessageNavigationRail.svelte";
	import AssistantMessage from "./AssistantMessage.svelte";
	import PageCard from "./PageCard.svelte";
	import TurnActivity, { type RunLabel } from "./TurnActivity.svelte";
	import { createTurnPanel } from "../../stores/turn-panel.svelte.js";
	import { serverNow } from "../../stores/clock.svelte.js";
	import { messageSurfacing, sessionJevEnabled } from "../../stores/message-surfacing.svelte.js";
	import TurnOpening from "./TurnOpening.svelte";
	import LaunchRail from "./LaunchRail.svelte";
	import { launchRail } from "../../utils/launch-rail.js";
	import { projectState } from "../../stores/project-state.svelte.js";
	import { insertComposerReference } from "../input/composer-reference.svelte.js";
	import TurnEconomics from "./TurnEconomics.svelte";
	import SystemMessage from "./SystemMessage.svelte";
	import PermissionCard from "../permissions/PermissionCard.svelte";
	import QuestionCard from "./QuestionCard.svelte";
	import HistoryLoader from "./HistoryLoader.svelte";
	import ConduitMark from "../ui/ConduitMark.svelte";
	import TextButton from "../ui/TextButton.svelte";
	import TranscriptDivider from "../ui/TranscriptDivider.svelte";
	import ContinuationDivider from "./ContinuationDivider.svelte";
	import WorktreeClosureDivider from "./WorktreeClosureDivider.svelte";
	import { getInstanceById } from "../../stores/instance.svelte.js";
	import type { HeadFork } from "../../stores/head-moves.svelte.js";
	import { cancelMessageMove, messageMove } from "../../stores/message-move.svelte.js";
	import { formatSnoozeTime } from "../../utils/format.js";
	import { retryFeedsNow } from "../../transport/supervise.js";
	import { primaryTranscript, transcriptFeed, type TranscriptView } from "../../stores/transcript.svelte.js";

	const END_OF_TRANSCRIPT = "end";
	let messagesEl: HTMLDivElement | undefined = $state();
	let { topClearance = 0, sessionId, view = primaryTranscript }: {
		topClearance?: number;
		sessionId?: string;
		view?: TranscriptView;
	} = $props();
	const instanceId = $props.id();
	const primary = $derived(sessionId === undefined);
	const viewedSessionId = $derived(sessionId ?? sessionState.currentId);
	const messagesId = $derived(primary ? "messages" : `messages-${instanceId}`);
	const chat = $derived(view.chat);
	const processing = $derived(
		primary ? isProcessing() : isLlmActive(getSessionPhase(viewedSessionId ?? ""), chat.loadLifecycle),
	);
	let sentinelEl: HTMLElement | undefined = $state();
	const runs = $derived(sessionRuns(viewedSessionId ?? ""));

	const scrollCtrl = createScrollController(
		() => chat.loadLifecycle,
		() => ({
			historical: view.window.kind === "historical",
			busy: view.navigation !== null,
			topClearance,
			identity: view.generation,
		}),
		{ onReaderFollow: () => { if (primary) noteScrollGesture("down"); } },
	);
	let paneWidth = $state(0);
	let forkCollapsed = $state(true);
	$effect(() => {
		const id = viewedSessionId;
		try { forkCollapsed = sessionStorage.getItem(`fork-collapsed-${id ?? ""}`) !== "false"; }
		catch { forkCollapsed = true; }
	});
	function persistFork(collapsed: boolean) {
		try { sessionStorage.setItem(`fork-collapsed-${viewedSessionId ?? ""}`, String(collapsed)); }
		catch { /* Private browsing may disable storage. */ }
	}
	$effect(() => {
		const request = view.navigation;
		if (!messagesEl || request?.phase !== "placing") return;
		const target = request.target;
		if (target !== "latest" && view.prompts.some((prompt) => prompt.id === target.messageId && prompt.isInherited)) {
			forkCollapsed = false;
			persistFork(false);
		}
		let cancelled = false;
		void tick().then(() => {
			if (cancelled || view.navigation?.id !== request.id) return;
			view.acknowledgePlacement(request.id, scrollCtrl.place(request.target));
		});
		return () => { cancelled = true; };
	});

	let handledFollowRequest = sessionViewState.followRequest;
	$effect(() => {
		if (!primary) return;
		const request = sessionViewState.followRequest;
		if (request === handledFollowRequest) return;
		handledFollowRequest = request;
		untrack(() => view.latest());
	});

	// Attach/detach the controller to the scroll container
	$effect(() => {
		if (messagesEl) {
			const renderedView = view;
			scrollCtrl.attach(messagesEl);
			renderedView.reposition = scrollCtrl.reposition;
			return () => {
				renderedView.reposition = undefined;
				scrollCtrl.detach();
			};
		}
		return undefined;
	});

	// Reset scroll state on session switch
	$effect(() => {
		const id = viewedSessionId;
		untrack(() => scrollCtrl.resetForSession());
		if (primary) untrack(() => noteSessionChanged(id));
	});

	// The bar follows the reader's gesture, not scrollTop: the bar's own resize
	// moves scrollTop (see topClearance below), so reading direction off scroll
	// events would let each toggle trigger the next.
	$effect(() => {
		const scroller = messagesEl;
		if (!scroller || !primary) return;
		const note = (delta: number) => {
			if (scroller.scrollHeight > scroller.clientHeight) noteScrollGesture(delta > 0 ? "down" : "up");
		};
		let touchY: number | undefined;
		const onWheel = (event: WheelEvent) => {
			if (event.deltaY !== 0) note(event.deltaY);
		};
		const onTouchStart = (event: TouchEvent) => {
			touchY = event.touches[0]?.clientY;
		};
		// A small dead zone keeps a tap or a wobbling thumb from toggling the bar.
		const onTouchMove = (event: TouchEvent) => {
			const y = event.touches[0]?.clientY;
			if (touchY === undefined || y === undefined || Math.abs(touchY - y) < 10) return;
			note(touchY - y);
			touchY = y;
		};
		scroller.addEventListener("wheel", onWheel, { passive: true });
		scroller.addEventListener("touchstart", onTouchStart, { passive: true });
		scroller.addEventListener("touchmove", onTouchMove, { passive: true });
		return () => {
			scroller.removeEventListener("wheel", onWheel);
			scroller.removeEventListener("touchstart", onTouchStart);
			scroller.removeEventListener("touchmove", onTouchMove);
		};
	});

	// Container resizes can change the bottom gap without a scroll event.
	// Border box, because the default content box also shrinks when the top
	// clearance padding grows, and that is handled below without a snap.
	$effect(() => {
		const scroller = messagesEl;
		if (!scroller) return;
		const observer = new ResizeObserver(() => scrollCtrl.onContainerResize());
		observer.observe(scroller, { box: "border-box" });
		return () => observer.disconnect();
	});

	// The transcript's top padding follows topClearance (ChatLayout sets the
	// CSS variable). Chromium does not scroll-anchor on a scroller's own padding
	// change, so keep the reading position in place by hand. Only a reader at
	// the very bottom stays pinned there (shifting would double-count, as the
	// browser already clamps scrollTop when the padding shrinks). A reader just
	// above the bottom still counts as following, but the bar resizing is not
	// new content to follow, so they are shifted, not snapped. Svelte runs this
	// after the DOM update and before paint, so it lands in the same frame.
	let appliedClearance: number | undefined;
	$effect(() => {
		const scroller = messagesEl;
		if (!scroller) return;
		const delta = appliedClearance === undefined ? 0 : topClearance - appliedClearance;
		appliedClearance = topClearance;
		if (delta === 0) return;
		untrack(() => scrollCtrl.onClearanceChange(delta));
	});

	// Scroll to bottom when the transcript becomes ready.
	$effect(() => {
		if (chat.loadLifecycle === "ready") {
			scrollCtrl.onNewContent();
		}
	});

	// Auto-scroll when content changes (messages, permissions).
	// Guards:
	// - Skip during prepend (scroll preservation handles that case).
	// - Only auto-scroll when the reader was parked at the very bottom, the
	//   session is actively producing content (processing), or an explicit
	//   scroll request was made (e.g. error messages set this before the row's
	//   activity goes idle and drops the isProcessing guard). On inactive sessions, a
	//   reader sitting just above the bottom must NOT be snapped down by
	//   background events (another tab's message, permission state).
	// NOTE: processing and consumeScrollRequest() are checked via
	// untrack() so they act as guards (checked but not tracked). The effect
	// only re-runs when actual content changes — not on every toggle.
	$effect(() => {
		const _len = chat.messages.length;
		// A detail upsert can grow the final bubble without changing the count.
		const _latest = chat.messages.at(-1);
		const _localLen = localSends.length;
		const _rowNotices = rowNotices;
		const _permLen = primary ? permissionsState.pendingPermissions.length : localPermissions.length;
		const _questionLen = primary ? 0 : orphanQuestions.length;
		const isActive = untrack(() => processing);
		const scrollRequested = untrack(() => primary && consumeScrollRequest());
		if (!awaitingPrepend && (isActive || scrollRequested || scrollCtrl.isPinned)) {
			scrollCtrl.onNewContent();
		}
	});

	// Flag to suppress auto-scroll during prepend — MUST be $state for $effect tracking
	let awaitingPrepend = $state(false);
	let prevScrollHeight = 0;
	let prevScrollTop = 0;

	// Window replacement and prepend have different placement semantics.
	// The transcript owner identifies the transition before DOM updates.
	let previousTransition: number | undefined;
	$effect.pre(() => {
		const transition = view.transition;
		if (!transition || transition.id === previousTransition) return;
		previousTransition = transition.id;
		awaitingPrepend = transition.kind === "prepend" && !!messagesEl;
		if (awaitingPrepend && messagesEl) {
			prevScrollHeight = messagesEl.scrollHeight;
			prevScrollTop = messagesEl.scrollTop;
		}
	});
	$effect(() => {
		if (awaitingPrepend && messagesEl) {
			scrollCtrl.onPrepend(prevScrollHeight, prevScrollTop);
			awaitingPrepend = false;
		}
	});

	const showJump = $derived(scrollCtrl.isDetached || view.window.kind === "historical");

	// Keep finished turns' props stable when only a later part changes.
	function turnProjection() {
		let previous = new Map<string, Turn>();
		const same = (a: readonly ChatMessage[], b: readonly ChatMessage[]) =>
			a.length === b.length && a.every((item, i) => item === b[i]);
		return (messages: ChatMessage[], processing: boolean): Turn[] => {
			const next = segmentTurns(messages, processing).map((turn) => {
				const held = previous.get(turn.id);
				return held && held.conduitInput === turn.conduitInput && held.user === turn.user && held.live === turn.live && held.opening === turn.opening &&
					same(held.preface, turn.preface) &&
					same(held.notices, turn.notices) &&
					held.segments.length === turn.segments.length &&
					turn.segments.every((segment, i) => {
						const old = held.segments[i];
						return old && old.end === segment.end && old.handBack === segment.handBack &&
							same(old.activity, segment.activity) && same(old.reply, segment.reply);
					}) ? held : turn;
			});
			previous = new Map(next.map((turn) => [turn.id, turn]));
			return next;
		};
	}
	const projectTurns = turnProjection();
	const projectInheritedTurns = turnProjection();
	const projectCurrentTurns = turnProjection();
	const windowProcessing = $derived(processing && view.window.kind === "latest");
	const activeSession = $derived(findSession(viewedSessionId ?? ""));
	// The session row owns a compaction or provider retry in progress; the live
	// end of the transcript shows it as a notice for as long as the row does.
	const rowCompacting = $derived(view.window.kind === "latest" ? activeSession?.compacting : undefined);
	const rowRetrying = $derived(view.window.kind === "latest" ? activeSession?.retrying : undefined);
	const rowNotices = $derived.by(() => {
		const notices: SystemMessageType[] = [];
		if (rowCompacting !== undefined) notices.push({ type: "system", uuid: "row-compacting", text: rowCompacting, variant: "info", compaction: "started" });
		if (rowRetrying !== undefined) notices.push({ type: "system", uuid: "row-retrying", text: rowRetrying, variant: "info", retry: true });
		return notices;
	});
	// Sends show from the click until the server places them. A draft's first
	// send starts the pane, so it is not empty and never skeletons over it.
	const localSends = $derived(primary && view.window.kind === "latest" ? localSendsIn(sessionState.currentId) : []);
	// A new-worktree launch shows its steps under the first message until the server
	// hands it to the agent. That needs the session's start loaded, so its first turn is the launch.
	const launch = $derived(primary && view.window.kind === "latest" && !chat.historyHasMore && activeSession?.launch?.kind === "new-worktree" ? activeSession.launch : undefined);
	const launchSend = $derived(localSends.find((send) => send.worktreeLaunch));
	// The rail shows the setup script, so its notice leaves the transcript once the rail has a message to sit under.
	const setupNotice = $derived(
		launch && (launchSend || chat.messages.some((message) => message.type === "user"))
			? chat.messages.find((message): message is SystemMessageType => message.type === "system" && message.setup !== undefined)
			: undefined,
	);
	const turns = $derived(projectTurns([...(setupNotice ? chat.messages.filter((message) => message !== setupNotice) : chat.messages), ...rowNotices], windowProcessing));
	const launchTurn = $derived(launch ? turns.find((turn) => turn.user) : undefined);
	// The agent the launch hands to; a draft has no session to name it yet.
	const launchDriver = $derived(getInstanceById(launchSend?.worktreeLaunch?.accountId ?? activeSession?.accountId ?? "")?.driver);
	// A preparing session holds its first message in the queue, so after a reload the rail stands alone.
	const preparing = $derived(launch !== undefined && launch.readyAt === undefined);
	const launchState = $derived.by(() => {
		const startedAt = launch?.startedAt ?? launchSend?.message.createdAt;
		if (startedAt === undefined || (!launchTurn && !launchSend && !preparing)) return undefined;
		const script = setupNotice?.setup?.source === "daemon"
			? projectState.projects.find((project) => project.slug === activeSession?.projectSlug)?.setupScript?.trim().split("\n")[0]
			: undefined;
		return launchRail({
			startedAt,
			readyAt: launch?.readyAt,
			branch: activeSession?.git?.branch ?? launch?.branch,
			agent: launchDriver === "opencode" ? "OpenCode" : "Claude",
			gitSteps: activeSession?.launchSteps,
			setup: setupNotice,
			script: script || undefined,
			// The server places the launching message as it hands the turn to the agent.
			handoffAt: launchTurn?.user?.createdAt,
		});
	});
	// Where the conversation branched, by the message each fork starts at (82tn.51); refetched when
	// the user messages change, which every head move does. Only the primary transcript moves its
	// Head; a drawer's child session does not.
	let forks = $state<ReadonlyMap<string, HeadFork>>(new Map());
	const userMessageIds = $derived(turns.map((turn) => turn.user?.messageId ?? "").join(" "));
	$effect(() => {
		const sessionId = viewedSessionId;
		if (!primary || !sessionId || !userMessageIds.trim()) return;
		let current = true;
		rpc("GetHeadBranches", { sessionId })
			.then((result) => { if (current) forks = new Map(result.forks.map((fork) => [fork.messageId, fork])); })
			.catch(toastFailure("Could not load the conversation's branches."));
		return () => { current = false; };
	});
	$effect(() => {
		const turn = turns.at(-1);
		if (!windowProcessing || chat.loadLifecycle !== "ready" || !turn || turn.user) return;
		const sessionId = viewedSessionId;
		if (!sessionId) return;
		const key = JSON.stringify([sessionId, turn.id]);
		if (reportedMissingPrompts.has(key)) return;
		reportedMissingPrompts.add(key);
		const last = chat.messages.at(-1);
		console.error("[turn-clock] Working session has no prompt to time from", {
			sessionId,
			messageCount: chat.messages.length,
			lastMessageRole: last?.type ?? null,
			lastMessageId: (last && "messageId" in last ? last.messageId ?? last.uuid : last?.uuid) ?? null,
		});
	});
	// An edit moves its message's turn and every later one to a branch; the rest of that turn and
	// the later turns dim behind a cut line.
	const editedTurn = $derived.by(() => {
		const move = primary && messageMove.current?.kind === "edit" ? messageMove.current : undefined;
		const index = move?.sessionId === viewedSessionId ? turns.findIndex((turn) => turn.user?.messageId === move?.messageId) : -1;
		return index < 0 ? undefined : {
			id: turns[index]?.id,
			moving: turns.length - index,
			later: new Set(turns.slice(index + 1).map((turn) => turn.id)),
		};
	});
	// The edit ends with its session, and when another device moves the Head off its message.
	// The shown window can leave out a message still on the Head, so it must be gone from the
	// prompt index too.
	$effect(() => {
		const move = primary ? messageMove.current : undefined;
		if (!move) return;
		if (move.sessionId !== viewedSessionId) return cancelMessageMove();
		if (move.sending || feed !== "live" || editedTurn || view.prompts.some((prompt) => prompt.id === move.messageId)) return;
		cancelMessageMove("The conversation moved on another device, so the edit was cancelled.");
	});
	const localPermissions = $derived(getLocalPermissions(viewedSessionId));
	const transcriptToolIds = $derived.by(() => {
		const ids = new Set<string>();
		for (const message of chat.messages) {
			if (message.type === "tool") ids.add(approvalKey(message.id,viewedSessionId));
		}
		return ids;
	});
	// Pending questions outlive session switches so family replays survive;
	// only the viewed family's belong in this transcript, and a secondary pane
	// owns only its child's orphan cards, not the family's. The primary pane's
	// docked question shows in the Question dock instead.
	const orphanQuestions = $derived(
		dockedRequests(viewedSessionId, primary ? "family" : "session").filter(
			(question) =>
				!(primary && docks(question)) &&
				!transcriptToolIds.has(question.toolId) &&
				(!question.toolUseId || !transcriptToolIds.has(question.toolUseId)),
		),
	);

	// Fork context: detect if current session is a user fork
	// 8.4: a stuck Stop names the tasks closing would end; 8.3: a Run the provider started by
	// itself names its waking task on the live turn's head.
	const headLabel = $derived.by((): RunLabel | undefined => {
		const ask = activeSession?.stopConfirm;
		if (activeSession && ask) return { kind: ask.step ? "closing" : "stopping", stuck: { tasks: tasksClosingEnds(heldRoot(activeSession.id), activeSession.id) } };
		const wake = activeSession?.wakeRun;
		return wake && { kind: "woken", ...(wake.task ? { task: wake.task } : {}) };
	});
	const providerId = $derived(getInstanceById(activeSession?.accountId ?? "")?.driver);
	const forkMessageId = $derived(activeSession?.forkPointMessageId ?? activeSession?.forkMessageId ?? (primary ? sessionState.currentFork?.forkMessageId : undefined));
	const forkPointTimestamp = $derived(activeSession?.forkPointTimestamp ?? (primary ? sessionState.currentFork?.forkPointTimestamp : undefined));
	const isFork = $derived(!!forkMessageId || !!forkPointTimestamp);
	const cutOffMessageId = $derived(activeSession?.limitRecovery?.cutOffMessageId);
	// The tag leaves when the server clears the cut-off; nothing is hidden locally.
	function dismissCutOff(): void {
		const sessionId = activeSession?.id;
		const projectSlug = activeSession?.projectSlug;
		if (!sessionId || !projectSlug) return;
		rpc("DismissCutOff", { sessionId, originId: getBrowserClientId() })
			.catch(toastFailure("Couldn't dismiss the cut-off"));
	}
	const forkSplit = $derived(
		isFork
			? splitAtForkPoint(
					chat.messages,
					forkMessageId,
					forkPointTimestamp,
					viewedSessionId ?? undefined,
				)
			: null,
	);
	// The fork point and lineage arrive together, so a row with a fork point
	// and no lineage outlived its Source; until then the announcement stands in.
	const forkedFrom = $derived(
		activeSession?.forkPointMessageId || activeSession?.forkMessageId || activeSession?.forkPointTimestamp
			? activeSession?.forkedFrom
			: primary ? sessionState.currentFork?.forkedFrom : undefined,
	);
	const sourceSession = $derived(forkedFrom ? findSession(forkedFrom) : null);
	// A fork renders two transcripts; only the current half can be live.
	const inheritedTurns = $derived(
		projectInheritedTurns(forkSplit?.inherited ?? [], false),
	);
	const currentTurns = $derived(
		projectCurrentTurns([...(forkSplit?.current ?? []), ...rowNotices], windowProcessing),
	);
	// The live New worktree shows on the closure that made it.
	const latestClosure = $derived(activeSession?.worktreeMarkers?.filter((marker) => marker.kind === "closed").at(-1));
	// A continuation or Worktree Closure belongs before the next reply-side part,
	// inside the log when that part is activity, or at the transcript end until work arrives.
	const resumeDividers = $derived.by(() => {
		const dividers = new Map<string, TranscriptMark[]>();
		const resumes: TranscriptMark[] = [...(activeSession?.resumes ?? []), ...(activeSession?.worktreeMarkers ?? [])].sort((a, b) => a.at - b.at);
		if (resumes.length === 0) return dividers;
		const slots = (forkSplit ? [...inheritedTurns, ...currentTurns] : turns).flatMap((turn) => {
			const { segment } = turnLog(turn);
			return [...segment.activity, ...segment.reply];
		});
		for (const resume of resumes) {
			const key = slots.find((part) => (part.createdAt ?? -Infinity) >= resume.at)?.uuid ?? END_OF_TRANSCRIPT;
			dividers.set(key, [...(dividers.get(key) ?? []), resume]);
		}
		return dividers;
	});
	const goal = $derived(
		!primary || discoveryState.currentTraits?.supportsGoalState ? activeSession?.goalState?.goal : null,
	);
	const goalNoticeTurnId = $derived.by(() => {
		if (!goal) return null;
		const visibleTurns = forkSplit ? currentTurns : turns;
		const latestFirst = [...visibleTurns].reverse();
		// The set fact follows its user prompt. Persisted timestamps keep that
		// position when later turns arrive or this transcript is loaded again.
		const anchor = latestFirst.find((turn) => turn.user?.text.trim() === `/goal ${goal.condition}` && (turn.user.createdAt === undefined || turn.user.createdAt <= goal.setAt))
			?? latestFirst.find((turn) => turn.user?.createdAt !== undefined && turn.user.createdAt <= goal.setAt);
		if (anchor) return anchor.id;
		// An older goal must not acquire the newest turn as its start. Wait
		// until paging reaches its prompt, or the transcript's actual beginning.
		return chat.transcript && chat.transcript.hwm !== null && !chat.historyHasMore ? null : undefined;
	});
	const transcript = $derived(chat.transcript);
	const feed = $derived(transcriptFeed(transcript));
	const hasRows = $derived((transcript?.rows.length ?? 0) > 0);
	// Turns render from chat.messages, which can still hold items from before the
	// transcript reset. A cold open shows only the skeleton, never those leftovers.
	const coldOpen = $derived(feed === "catchingUp" && !hasRows);
	const firstSend = $derived(localSends.some((send) => send.opensSession));
	// A cold pane has not heard from the feed, so it cannot yet claim the start.
	const startConfirmed = $derived(transcript != null && transcript.hwm !== null);

	// A touch on the view marks the session seen only while this turn's end is
	// on screen (utils/attention.ts).
	const newestEndedTurnId = $derived(
		(forkSplit && forkSplit.inherited.length > 0 ? [...inheritedTurns, ...currentTurns] : turns)
			.filter((turn) => !turn.live).at(-1)?.id,
	);
	// When each turn's successor started, which closes the time its own tasks opened in.
	const turnEnds = $derived.by(() => {
		const shown = forkSplit ? [...inheritedTurns, ...currentTurns] : turns;
		return new Map(shown.map((turn, index) => [turn.id, turnStart(shown[index + 1]) ?? Number.POSITIVE_INFINITY]));
	});
	const latestTurnId = $derived((forkSplit ? currentTurns.at(-1) ?? inheritedTurns.at(-1) : turns.at(-1))?.id);
	// A Codex follow-up that answers an async question reads as its Answer message.
	const answeredQuestions = $derived(asyncAnsweredQuestions(forkSplit ? [...inheritedTurns, ...currentTurns] : turns));
	const railVisible = $derived(view.prompts.length > 1 && !coldOpen);

</script>

<!-- Focusable so keyboard users can scroll it and `u` can target the open session. -->
<div class="relative flex flex-1 min-h-0 min-w-0">
<!-- break-words is inherited, so a long path or URL in any row wraps instead of
     widening the transcript. Unwrapped text (a truncate that lost its min-w-0)
     can still overflow, and overflow-y-auto alone would let it scroll the whole
     transcript sideways, so overflow-x-hidden clips it at the edge instead.
     scrollWidth still reports the overflow, so width tests keep catching it. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
	id={messagesId}
	data-session-id={viewedSessionId}
	role="region"
	aria-label="Transcript"
	tabindex="0"
	class="flex-1 overflow-y-auto overflow-x-hidden pt-5 pb-3 relative break-words"
	class:with-message-rail={railVisible}
	style="-webkit-overflow-scrolling: touch;"
	bind:this={messagesEl}
	bind:clientWidth={paneWidth}
>
	<!-- History sentinel (triggers lazy-loading of older messages) -->
	<div id={primary ? "history-sentinel" : `${messagesId}-history-sentinel`} class="h-1" bind:this={sentinelEl}></div>

	<!-- Headless loader (no visual output) -->
	<!-- Older pages of a fork are all inherited. Collapsed, they add no height,
	     so the sentinel never leaves view and every page would load in turn. -->
	<HistoryLoader
		{sentinelEl}
		{view}
		scrollRoot={primary ? undefined : messagesEl}
		paused={!!forkSplit?.inherited.length && forkCollapsed}
	/>

	<!-- Zero-height sticky rail so the pill floats over the transcript without
	     pushing it down; the lift parks it in the top padding so at rest
	     it clears the first row. The pill fades in late, so fast switches never show it. -->
	{#if (feed === "catchingUp" || feed === "failing") && (hasRows || feed === "failing")}
		<div class="sticky top-4 z-10 h-0 flex items-start justify-center">
			<div
				class="feed-pill -translate-y-3 flex items-center gap-2 bg-bg-alt border border-border rounded-full px-3 py-0.5 text-xs text-text-secondary font-sans shadow-sm"
				class:feed-pill-delayed={feed !== "failing"}
				role="status"
				data-testid="transcript-feed-pill"
			>
				{#if feed === "failing"}
					<span>Couldn't refresh</span>
					<span aria-hidden="true" class="text-text-dimmer">·</span>
					<TextButton tone="accent" onclick={retryFeedsNow}>Retry</TextButton>
				{:else}
					<span>Catching up</span>
				{/if}
			</div>
		</div>
	{/if}

	{#if view.navigation?.phase === "loading" || view.pageError}
		<div class="sticky top-4 z-10 h-0 flex justify-center pointer-events-none">
			<span role={view.pageError ? "alert" : "status"} class="max-w-[90%] rounded-full bg-bg-alt border border-border px-3 py-1 text-xs text-text-secondary shadow-sm">
				{view.pageError ? "Couldn’t load messages. Select a marker to try again." : "Loading message…"}
			</span>
		</div>
	{/if}
	{#if view.window.kind === "historical" && view.window.hasEarlier}
		<div class="flex justify-center py-3"><TextButton touchTarget disabled={view.navigation !== null} onclick={() => { void view.loadOlder().catch(() => {}); }}>Load earlier messages</TextButton></div>
	{/if}

	<!-- Beginning of session marker (was in HistoryView) -->
	{#if (startConfirmed || firstSend) && !chat.historyHasMore && !chat.historyLoading && !isFork}
		<div class="history-beginning flex flex-col items-center py-4 text-text-dimmer text-xs">
			<div class="w-8 h-px bg-border mb-2"></div>
			<span>Beginning of session</span>
		</div>
	{/if}

	<!-- Loading indicator (was in HistoryView) -->
	{#if chat.historyLoading}
		<div class="history-loading flex items-center justify-center py-3 text-text-dimmer text-xs gap-2">
			<ConduitMark size={16} variant="running" />
			<span>Loading history...</span>
		</div>
	{/if}

	<!-- Turn rendering snippet (shared between fork and normal paths) -->
	{#snippet turnItem(turn: Turn)}
		{@const log = turnLog(turn, resumeDividers)}
		{@const segment = log.segment}
		{@const launched = turnTasks(turn, runs, turnEnds.get(turn.id) ?? Number.POSITIVE_INFINITY)}
		<!-- A task no call launched, such as a backgrounded main session, is work of a turn that only replied. -->
		{@const hasActivity = log.entries.length > 0 || hasTasks(launched)}
		<!-- The reply follows the last Continuation's row, or its Answer message when it did no work. -->
		{@const lastContinuation = log.continuations.at(-1)}
		{@const replyFollowsWork = lastContinuation ? lastContinuation.entries.length > 0 : hasActivity}
		<!-- A live row status (compaction in progress, provider retry) reports
		     what is happening now, so it follows the reply instead of preceding it. -->
		{@const rowStatus = turn.notices.filter((notice) => notice.compaction === "started" || notice.retry)}
		{@const pages = transcript ? segmentPageIds(segment).flatMap((pageId) => transcript.pages.get(pageId) ?? []) : []}
		{@const answeredQuestion = answeredQuestions.get(turn.id)}
		<div data-turn-item data-live-turn={turn.live ? "" : undefined} class:opacity-40={editedTurn?.later.has(turn.id)}>
		{#if turn.conduitInput}
			{@render systemNotice(turn.conduitInput)}
		{/if}
		{#if turn.user && answeredQuestion}
			<div class="msg-container"><AnswerMessage tool={answeredQuestion} followUp={turn.user} /></div>
		{:else if turn.user}
			<div class="msg-container">
				<UserMessage project={transcript?.project} message={turn.user} sessionId={primary ? viewedSessionId ?? undefined : undefined} fork={turn.user.messageId ? forks.get(turn.user.messageId) : undefined} onDismissCutOff={turn.user.messageId !== undefined && turn.user.messageId === cutOffMessageId ? dismissCutOff : undefined} />
			</div>
			{#if editedTurn && turn.id === editedTurn.id}
				<div data-testid="edit-cut" class="edit-cut mx-auto -mt-[6px] mb-[20px] flex max-w-[820px] items-center gap-[6px] px-[14px] text-[12.5px] text-text-muted md:pr-[32px] md:pl-[74px]">
					<Icon name="git-branch" size={13} class="shrink-0" />
					<span>{editedTurn.moving === 1 ? "1 later turn moves" : `${editedTurn.moving} later turns move`} to a branch when you send.</span>
				</div>
			{/if}
		{/if}
		{#if launchState && turn.id === launchTurn?.id}
			<LaunchRail rail={launchState} providerId={launchDriver} />
		{/if}
		{#if goal && turn.id === goalNoticeTurnId}
			{@render goalNotice()}
		{/if}
		{#each turn.preface as part (part.uuid)}
			<TurnOpening {part} />
		{/each}
		<!-- The panel's head says "Working" too; only a compaction still needs its own line. -->
		{#if turn.opening && (!hasActivity || turn.opening === "compacting")}
			<TurnOpening opening={turn.opening} {providerId} />
		{/if}
		{#if hasActivity}
			{@const reply = segment.reply[0]}
			{@const panel = createTurnPanel({
				get viewId() { return view.id; },
				get sessionId() { return viewedSessionId ?? undefined; },
				get turn() { return turn; },
				get jev() { return sessionJevEnabled(findSession(viewedSessionId ?? ""), messageSurfacing.status); },
				get processing() { return windowProcessing; },
				get latestTurn() { return turn.id === latestTurnId; },
				get newestSettledTurn() { return turn.id === newestEndedTurnId; },
				get status() { return messageSurfacing.status; },
				get categorySet() { return messageSurfacing.categorySet; },
				get hasTasks() { return hasTasks(launched); },
			})}
			<TurnActivity {panel} {view} scrollRoot={messagesEl} runLabel={turn.id === latestTurnId ? headLabel : undefined} latestTurn={turn.id === latestTurnId} newestSettledTurn={turn.id === newestEndedTurnId} {turn} {segment} final={true} entries={log.entries} continuations={log.continuations} renderResume={resumeDivider} tasks={launched} sessionId={viewedSessionId ?? undefined} {providerId}
				onreposition={scrollCtrl.reposition}
				onReplyToAsk={(reference, text) => { if (viewedSessionId) insertComposerReference(reference, viewedSessionId); if (text) insertInputDraft(text); }}
				forkMessageId={reply ? forkMessageIdAtReply(turn, reply) : undefined}
				modelExecution={turn.user?.modelExecution} turnUser={primary ? turn.user : undefined} />
		{/if}
		<!-- Notices sit between the final work and reply: they are lifted out of
		     the activity log so a failure is never hidden behind a collapsed panel. -->
		{#each turn.notices.filter((notice) => !rowStatus.includes(notice)) as notice (notice.uuid)}
			{@render systemNotice(notice)}
		{/each}
		<!-- Pages stay outside the collapsed activity, in tool call order. With no
		     reply they take its place, so they keep its bottom margin. -->
		{#if pages.length > 0 && transcript}
			<div class="mx-auto max-w-[820px] px-[14px] md:px-[32px] {segment.reply.length > 0 ? 'mb-[14px]' : 'mb-[26px]'}">
				<div class="flex flex-col gap-[14px] md:ml-[42px]">
					{#each pages as page (page.pageId)}
						<PageCard {page} project={transcript.project} sessionId={viewedSessionId ?? undefined} />
					{/each}
				</div>
			</div>
		{/if}
		{#each segment.reply as reply (reply.uuid)}
			{#if !log.resumedParts.has(reply.uuid)}{@render resumed(reply.uuid)}{/if}
			<div class="msg-container">
				<AssistantMessage {sessionId} {providerId} message={reply} forkMessageId={forkMessageIdAtReply(turn, reply)}
					hideHeader={reply === segment.reply[0] && replyFollowsWork} turnUser={primary ? turn.user : undefined}
					modelExecution={turn.user?.modelExecution} />
			</div>
		{/each}
		{#each rowStatus as notice (notice.uuid)}
			{@render systemNotice(notice)}
		{/each}
		<!-- A turn that did work carries its bill on the strip. A text-only
		     turn has no ledger, so it renders the same bill on its own line —
		     one formatter for both, rather than a second dialect of the same facts.
		     .result-bar is an E2E selector; .turn-meta rides on TurnEconomics. -->
		{#if lastResult(turn) && !hasActivity}
			<!-- `now` only matters for a live turn, and this branch needs a result. -->
			{@const bill = economics(turn, serverNow())}
			<div class="msg-container">
				<!-- Same query container as the ledger, so the bill sheds the gauge and
				     the token counts in the same order rather than overflowing. -->
				<div class="max-w-[820px] mx-auto px-[14px] md:px-[32px]">
					<div class="result-bar @container md:ml-[42px] -mt-[18px] mb-[26px]">
						<TurnEconomics economics={bill} showDuration />
					</div>
				</div>
			</div>
		{/if}
		{#if turn.id === newestEndedTurnId}
			<div data-turn-end aria-hidden="true"></div>
		{/if}
		</div>
	{/snippet}

	{#snippet systemNotice(notice: SystemMessageType)}
		<div class="msg-container">
			<SystemMessage message={notice} driver={viewedSessionId ? getSessionDriver(viewedSessionId) : undefined} accountId={activeSession?.accountId ?? undefined} />
		</div>
	{/snippet}

	{#snippet resumed(key: string)}
		{#each resumeDividers.get(key) ?? [] as resume, i (i)}
			{@render resumeDivider(resume)}
		{/each}
	{/snippet}

	{#snippet resumeDivider(resume: TranscriptMark)}
		{#if "kind" in resume}
			{#if activeSession}
				<WorktreeClosureDivider marker={resume} newWorktree={resume === latestClosure ? activeSession.newWorktree : undefined} sessionId={activeSession.id} accountId={activeSession.accountId} />
			{/if}
		{:else if resume.from !== undefined && resume.from !== resume.instanceId && activeSession}
			<ContinuationDivider {resume} sessionId={activeSession.id} />
		{:else}
			<TranscriptDivider data-testid="transcript-divider" class="max-w-[760px] mx-auto px-5">
				↻ Resumed on <b>{getInstanceById(resume.instanceId)?.name ?? resume.instanceId}</b>{resume.reason === "user" ? " · retried by you" : resume.reason === "reset" ? ` after reset · ${formatSnoozeTime(resume.at, serverNow())}` : ""}
			</TranscriptDivider>
		{/if}
	{/snippet}

	{#snippet goalNotice()}
		{#if goal}
			<div data-testid="session-goal-notice" class="max-w-[760px] mx-auto mb-3 px-5 flex items-start gap-1.5 text-[11px] text-status-goal">
				<Icon name="target" size={12} class="shrink-0 mt-[2px]" />
				<span class="whitespace-pre-wrap break-words min-w-0">Goal set · {goal.condition}</span>
			</div>
		{/if}
	{/snippet}

	{#key viewedSessionId}
	<!-- Inert until synchronized: answering, forking or rewinding against a
	     transcript that is still catching up would act on stale content. -->
	<div inert={feed !== "live"} hidden={coldOpen}>
	{#if goal && goalNoticeTurnId === null}
		{@render goalNotice()}
	{/if}
	{#if forkSplit && forkSplit.inherited.length > 0}
		<ForkContextBlock bind:collapsed={forkCollapsed} onCollapsedChange={persistFork}>
			{#each inheritedTurns as turn (turn.id)}
				{@render turnItem(turn)}
			{/each}
		</ForkContextBlock>

		<ForkDivider
			sourceTitle={sourceSession?.title ?? "parent session"}
			sourceId={forkedFrom}
		/>

		{#each currentTurns as turn (turn.id)}
			{@render turnItem(turn)}
		{/each}
	{:else}
		{#each turns as turn (turn.id)}
			{@render turnItem(turn)}
		{/each}
	{/if}
	{@render resumed(END_OF_TRANSCRIPT)}
	</div>
	{#each localSends as send (send.message.uuid)}
		<div class="msg-container">
			<UserMessage message={send.message} />
		</div>
		{#if send === launchSend && launchState}
			<LaunchRail rail={launchState} providerId={launchDriver} />
		{/if}
	{/each}
	{#if launchState && !launchTurn && !launchSend}
		<LaunchRail rail={launchState} providerId={launchDriver} />
	{/if}
	{#if !launchState && (localSends.length > 0 || (windowProcessing && chat.loadLifecycle === "ready" && turns.length === 0))}
		<TurnOpening opening="sending" {providerId} />
	{/if}
	{/key}

	<!-- Cold open: turn-shaped placeholders fill the pane, bottom-anchored where
	     the newest messages land; extra turns clip off the top. -->
	{#if coldOpen && !firstSend}
		<div
			class="transcript-skeleton absolute inset-x-0 top-5 bottom-3 overflow-hidden max-w-[760px] mx-auto px-5 flex flex-col justify-end gap-6"
			aria-hidden="true"
			data-testid="transcript-skeleton"
		>
			<!-- Enough turns to cover a tall monitor; varied line widths read as prose. -->
			{#each { length: 12 }, i}
				<div class="flex flex-col gap-3 shrink-0">
					<div class="h-14 rounded-lg border border-border bg-bg-alt motion-safe:animate-pulse"></div>
					{#each [["w-4/5", "w-3/5"], ["w-11/12", "w-4/5", "w-2/5"], ["w-3/4", "w-1/2"]][i % 3] as width}
						<div class="h-4 {width} rounded-md bg-border motion-safe:animate-pulse"></div>
					{/each}
				</div>
			{/each}
		</div>
	{/if}

	<!-- Pending permission requests for the viewed session. -->
	{#each localPermissions as perm (perm.id)}
		{#if perm.toolName !== "ExitPlanMode" || !perm.toolUseId || !transcriptToolIds.has(perm.toolUseId)}
		<div class="max-w-[760px] mx-auto mb-3 px-5">
			<PermissionCard request={perm} />
		</div>
		{/if}
	{/each}

	<!-- Keep questions answerable when their tool message has not reached the transcript. -->
	{#each orphanQuestions as question (question.toolId)}
		<div class="max-w-[760px] mx-auto mb-3 px-5">
			<QuestionCard request={question} />
		</div>
	{/each}

	{#if view.window.kind === "historical" && view.window.hasLater}
		<div class="flex justify-center py-3"><TextButton touchTarget disabled={view.navigation !== null} onclick={() => { void view.loadNewer().catch(() => {}); }}>Load later messages</TextButton></div>
	{/if}

	<!-- Zero-height rail keeps the floating action out of transcript geometry.
	     On phones its 44px tap target hangs 8px below the 28px button, so the
	     rail starts 8px early: showing it must not lengthen the transcript. -->
	<div class="sticky bottom-[10px] h-0 flex justify-center z-5 max-md:-mt-[8px]" hidden={!showJump}>
		<TranscriptJump
			id={primary ? "scroll-btn" : `${messagesId}-scroll-btn`}
			data-testid={processing ? "jump-to-live" : "jump-to-latest"}
			live={processing}
			class="-translate-y-full"
			title={view.window.kind === "historical" ? "Jump to latest" : processing ? "Jump to live" : "Scroll to bottom"}
			onclick={() => view.latest()}
		/>
	</div>
</div>
{#key viewedSessionId}
	{#if railVisible}
		<MessageNavigationRail prompts={view.prompts} activeId={scrollCtrl.activeMessageId} pending={view.navigation !== null} {paneWidth} {topClearance} onnavigate={view.navigate} />
	{/if}
{/key}
</div>

<style>
	.with-message-rail { padding-left: 32px; }
	/* The edited message's own reply moves to the branch with the later turns. */
	.edit-cut ~ :global(*) { opacity: 0.4; }
	/* The delays are the whole point: a switch that synchronizes first never
	   shows either element. 250ms for a warm pane's pill, 150ms for a cold
	   pane's skeleton, per the switching-visuals decision (3A). */
	.feed-pill-delayed {
		animation: session-fade-in 150ms ease-out 250ms both;
	}
	.transcript-skeleton {
		animation: session-fade-in 150ms ease-out 150ms both;
		/* Softens the turn clipped at the top edge. */
		mask-image: linear-gradient(to bottom, transparent, black 4rem);
	}
</style>
