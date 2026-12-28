<!-- Auto-expanding textarea with send/stop button, attach menu, agent/model pills. -->
<!-- Command menu triggered by "/" prefix. -->

<script lang="ts">
	import { Option, Schema } from "effect";
	import { AttachmentRefSchema } from "../../../contracts/attachment-ref.js";
	import ComposerFrame from "../ui/ComposerFrame.svelte";
	import ComposerStrip from "../ui/ComposerStrip.svelte";
	import ComposerSendGroup from "../ui/ComposerSendGroup.svelte";
	import { AccountIdSchema, getProviderDriver } from "../../../contracts/provider-instance.js";
	import { accountLimit } from "../../../contracts/account-limit.js";
	import { tick, untrack } from "svelte";
	import { failureLine, isPromptSettled, toastFailure } from "../../transport/rpc-errors.js";
	import { refreshInputDraftAttachments } from "../../stores/input-draft.js";
	import { dismiss } from "../../actions/use-dismiss.svelte.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import ConduitMark from "../ui/ConduitMark.svelte";
	import Disclosure from "../ui/Disclosure.svelte";
	import HarnessLogo from "../model/HarnessLogo.svelte";
	import Menu from "../ui/Menu.svelte";
	import MenuItem from "../ui/MenuItem.svelte";
	import Textarea from "../ui/Textarea.svelte";
	// biome-ignore lint/style/useImportType: FilePicker is rendered in the template and used by bind:this
	import FilePicker from "../ui/FilePicker.svelte";
	import TwoRowComposerLayout from "../ui/TwoRowComposerLayout.svelte";
	import EditComposer from "./EditComposer.svelte";
	import AnswerComposer from "./AnswerComposer.svelte";
	import QuestionDock from "./QuestionDock.svelte";
	import { answerState, dockedRequests } from "../../stores/answering.svelte.js";
	import { docks } from "../../utils/question-outcome.js";
	import AttachMenu from "./AttachMenu.svelte";
	// biome-ignore lint/style/useImportType: CommandMenu is used as a value for bind:this
	import CommandMenu from "./CommandMenu.svelte";
	// biome-ignore lint/style/useImportType: FileMenu is used as a value for bind:this
	import FileMenu from "./FileMenu.svelte";
	import NewSessionContext from "./NewSessionContext.svelte";
	import UsageLimitStrip from "./UsageLimitStrip.svelte";
	import UsageWarningStrip from "./UsageWarningStrip.svelte";
	import InstanceModelPicker from "../model/InstanceModelPicker.svelte";
	import GitIdentity from "../session/GitIdentity.svelte";
	import PermissionModeSelector from "./PermissionModeSelector.svelte";
	import SkillHighlightBackdrop from "./SkillHighlightBackdrop.svelte";
	import { projectReferences, serializeReferences } from "../../../composer-references.js";
	import { referenceEditing } from "./reference-editing.js";
	import { provideComposerDraft } from "./composer-reference.svelte.js";
	import { sessionJevEnabled } from "../../stores/message-surfacing.svelte.js";
	// biome-ignore lint/style/useImportType: SubagentBackBar is used as a value for bind:this
	import SubagentBackBar from "../chat/SubagentBackBar.svelte";
	import PastePreview from "../chat/PastePreview.svelte";
	import PendingInputTray from "./PendingInputTray.svelte";
	import { openSideThreads } from "../session/side-threads.svelte.js";
	import { currentChat, getSessionPhase, isProcessing, launchErrors, registerInputDraft } from "../../stores/chat.svelte.js";
	import { send, stop, turn as readTurn } from "../../stores/turn.svelte.js";
	import { usageClock } from "../../stores/usage.svelte.js";
 const clock=$derived(usageClock());
	import { approvals } from "../../stores/composer-settings.svelte.js";
	import { getClaudeAccounts } from "../../stores/claude-accounts.svelte.js";
	import { dismissGoalMet, goalDetails, goalView, isGoalMetDismissed, type GoalComposerAction } from "../../stores/goal.svelte.js";
	import {
		conduitCommands,
		discoveryState,
		extractCommandQuery,
		filterCommands,
		getAvailableInstances,
		getEffectiveInstanceId,
		getDraftPick,
		getSessionPick,
		getModelDisplayName,
		restoreDraftPick,
		toProviderCommands,
	} from "../../stores/discovery.svelte.js";
	import {
		buildMentionInsertion,
		extractAtQuery,
		fileTreeState,
		filterFiles,
	} from "../../stores/file-tree.svelte.js";
	import { fetchFileContent, fetchDirectoryListing, prepareFileAttachment } from "./input-utils.js";
	import { findSession, isSessionSnoozed, sessionState } from "../../stores/session.svelte.js";
	import { messageMove } from "../../stores/message-move.svelte.js";
	import { selection } from "../../stores/selection.svelte.js";
	import { answerKey } from "../../stores/permissions.svelte.js";
	import { getCurrentRoute, getCurrentSessionId, routeMachine } from "../../stores/router.svelte.js";
	import { connectionState } from "../../transport/connection-status.svelte.js";
	import { createComposerDraft, draftReturns } from "../../stores/composer-draft/runner.svelte.js";
	import { draftKeyId } from "../../stores/composer-draft/state.js";
	import { fade } from "svelte/transition";
	import { getDraftProject, composerProjects } from "../../stores/project-state.svelte.js";
	import { getDriverTraits, getInstanceById, composerAccounts } from "../../stores/instance.svelte.js";
	import { requestTranscriptFollow, sessionViewState, setKeyboardHandoff } from "../../stores/session-view.svelte.js";
	import { hasInlineComposer, hasOneRowComposer } from "../../utils/duo-pose.js";
	import { prepareHandoff } from "../../utils/composer-handoff.js";
	import { showToast, uiState } from "../../stores/ui.svelte.js";
	import { composerAccountId, viewedUsage } from "../../stores/usage.svelte.js";
 const usageState=$derived(viewedUsage());
	import { getBrowserClientId } from "../../stores/client-identity.js";
	import { composerPreferences, isContextWarning } from "../../stores/composer-preferences.svelte.js";
	import { composerPickerState } from "../../stores/composer-picker.svelte.js";
	import { composerModelSelectionTarget as modelTarget } from "../model/composer-model-selection-target.svelte.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { effectiveWorkingDirectory, workspacePlacement } from "../../../session/session-workspace.js";
	import { buildAttachedMessage, parseAtReferences } from "../../utils/file-attach.js";
	import { requestDraftPreWarm, requestSessionPreWarm } from "../../utils/session-prewarm.js";
	import { planUsageWindows, usageForecastTime, usageWarning } from "../../utils/continuation.js";
	import { switchSessionAccount } from "../../utils/account-switch.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import { plural } from "../../utils/turns.js";
	import type { FileAttachment } from "../../utils/file-attach.js";
	import type { QuestionRequest, SessionPermissionMode } from "../../types.js";
	import type { InputDelivery, SteerBlocker } from "../../../contracts/stored-event.js";
	import type { ResumePlan } from "../../transport/ws-rpc.js";
	import type { WorktreeInfo } from "../../../shared-types.js";

	const inputAreaId = $props.id();
	const fileListboxId = `${inputAreaId}-file-listbox`;
	const commandListboxId = `${inputAreaId}-command-listbox`;
	let composerWrapperEl: HTMLDivElement | undefined = $state();

	const composerDraft = createComposerDraft({
		key: () => {
			const route = getCurrentRoute();
			return route.page !== "chat" ? null : route.sessionId ? { session: route.sessionId } : route.draftId ? { draft: route.draftId } : null;
		},
		projectSlug: getDraftProject,
	});
	let draftWorktree = $state<WorktreeInfo | null>(null);
	let draftNewWorktree = $state(false);
	let draftWorktreeBase = $state<string | null>(null);
	let draftWorktreeFromOrigin = $state(false);
	let draftModeChosen = $state(false);
	let draftSessionMode = $state<Awaited<ReturnType<typeof rpc<"ResolveSessionMode">>> | undefined>();
	let pendingDraftSessionMode: Promise<void> | undefined;
	const draftRoute = $derived(getCurrentRoute());
	const draftId = $derived(draftRoute.page === "chat" ? draftRoute.draftId : undefined);
	const draftContext = $derived(`${getDraftProject() ?? ""}:${sessionState.currentId ?? ""}:${draftId ?? "session"}`);
	const sessionModeContext = $derived(`${draftContext}:${sessionState.currentId ? "" : getEffectiveInstanceId()}`);
	$effect(() => {
		draftContext;
		draftWorktree = null;
		draftNewWorktree = false;
		draftWorktreeBase = null;
		draftWorktreeFromOrigin = false;
		draftModeChosen = false;
	});
	/** How each new worktree launch this browser sent was starting, by draft. */
	const launchedDrafts = new Map<string, { pick: NonNullable<ReturnType<typeof getDraftPick>>; worktreeBase: string | null; worktreeFromOrigin: boolean }>();
	$effect(() => {
		const returned = draftReturns.last;
		const launched = returned && launchedDrafts.get(returned.draftId);
		if (!returned || !launched) return;
		launchedDrafts.delete(returned.draftId);
		// A failed launch hands its draft back; once the view has moved there, it starts as it was sent.
		void tick().then(() => {
			if (draftId !== returned.draftId || sessionState.currentId) return;
			draftModeChosen = true;
			draftNewWorktree = true;
			draftWorktreeBase = launched.worktreeBase;
			draftWorktreeFromOrigin = launched.worktreeFromOrigin;
			restoreDraftPick(launched.pick);
		});
	});
	$effect(() => {
		sessionModeContext;
		const route = untrack(getCurrentRoute);
		const projectSlug = untrack(getDraftProject);
		draftSessionMode = undefined;
		pendingDraftSessionMode = undefined;
		if (route.page !== "chat" || !route.draft || !projectSlug || untrack(() => sessionState.currentId)) return;
		let current = true;
		pendingDraftSessionMode = rpc("ResolveSessionMode", { projectSlug })
			.then((resolution) => { if (current) draftSessionMode = resolution; })
			.catch((error) => { if (current) toastFailure("Couldn't load default session mode")(error); });
		return () => { current = false; };
	});
	const supportsGoal = $derived(discoveryState.currentTraits?.supportsGoalState === true);
	const isGoalCommand = $derived(supportsGoal && /^[/$]goal(?:\s|$)/.test(composerDraft.text));
	let textareaEl: HTMLTextAreaElement | undefined = $state();
	let cameraPicker: FilePicker | undefined = $state();
	let photosPicker: FilePicker | undefined = $state();
	let filesPicker: FilePicker | undefined = $state();
	const referenceEditor = referenceEditing({ read: () => composerDraft.text, write: (text) => { composerDraft.text = text; }, context: () => draftContext, element: () => textareaEl, changed: handleInput });
	const referenceView = $derived(projectReferences(composerDraft.text));
	$effect(() => provideComposerDraft({ sessionId: () => sessionState.currentId, draft: () => composerDraft.text, insert: (reference) => { if (!readOnlySubagent) referenceEditor.insert(reference); }, remove: referenceEditor.remove }));
	let fieldScroller: HTMLDivElement | undefined = $state();
	let composerFocused = $state(false);
	const draftAttachments = $derived(composerDraft.attachments);
	const decodeAttachmentRef = Schema.decodeUnknownOption(AttachmentRefSchema);
	// A send shows its attachments in the sent message from the click, so the composer
	// hides them meanwhile; a failed send shows them here again.
	let sendingAttachmentIds = $state<readonly string[]>([]);
	const shownDraftAttachments = $derived(draftAttachments.filter(({ id }) => !sendingAttachmentIds.includes(id)));
	let readingAttachments = $state(0);
	let attachmentError = $state("");
	$effect(() => {
		getCurrentRoute();
		attachmentError = "";
	});
	let commandMenuRef: CommandMenu | undefined = $state();
	let fileMenuRef: FileMenu | undefined = $state();
	let commandMenuActiveIndex = $state(0);
	let fileMenuActiveIndex = $state(0);
	let subagentBackBarRef: SubagentBackBar | undefined = $state();
	let cursorPos = $state(0);
	let composing = $state(false);
	const currentSession = $derived(findSession(sessionState.currentId ?? ""));
	const goalFacts = $derived(discoveryState.currentTraits?.supportsGoalState ? currentSession?.goalState : undefined);
	const nativeGoals = $derived(discoveryState.currentTraits?.nativeGoalActions === true);
	const goalPhase = $derived(nativeGoals ? currentSession?.goalPhase : undefined);
	/** The pending or failed action, when it is one the composer can send again. */
	const goalPhaseAction = $derived.by(() => {
		const action = goalPhase?.tag === "Pending" ? goalPhase.action : goalPhase?.failed?.action;
		return action?.kind === "set" ? action : action ? { kind: action.kind } : undefined;
	});
	let dismissedGoalFailure = $state<string | null>(null);
	const goalFailureKey = $derived(goalPhase?.tag === "Confirmed" ? `${sessionState.currentId}:${JSON.stringify(goalPhase.failed)}` : null);
	const goal = $derived(goalView(goalFacts, isProcessing()));
	let undoneClearKey = $state<string | null>(null);
	const clearKey = $derived(goalFacts ? `${goalFacts.sessionId}:${goalFacts.endedAt}` : null);
	const showClearedGoal = $derived(goal.phase === "cleared" && !goalFacts?.turnFinishing && goalFacts?.endedAt !== undefined && clearKey !== undoneClearKey && clock.now - goalFacts.endedAt < 10_000);
	const turnControl = $derived(readTurn());
	const working = $derived(turnControl.working);
	const turnSelections = $state<Record<string, { selection: string; agent: string | null | undefined }>>({});
	const composerSelection = $derived(JSON.stringify([
		discoveryState.currentProviderId,
		discoveryState.currentModelId,
		discoveryState.currentContextWindow,
		discoveryState.currentVariant,
		discoveryState.permissionMode,
	]));
	$effect.pre(() => {
		const id = sessionState.currentId;
		const running = working;
		const selection = composerSelection;
		const loaded = id !== null && getSessionPick(id) !== undefined;
		const agentLoaded = discoveryState.agentProviderScope !== null;
		const agent = discoveryState.activeAgentId;
		const ended = untrack(() => Object.keys(turnSelections)).filter((saved) => saved !== id && getSessionPhase(saved) === "idle");
		untrack(() => {
			for (const saved of ended) delete turnSelections[saved];
			if (!id) return;
			if (!running) delete turnSelections[id];
			else if (loaded) {
				// Model and agent catalogues arrive independently. Their first read
				// establishes the baseline; hydration is not a selection change.
				const start = turnSelections[id];
				if (!start) turnSelections[id] = { selection, agent: agentLoaded ? agent : undefined };
				else if (start.agent === undefined && agentLoaded) start.agent = agent;
			}
		});
	});
	const nextTurnChanged = $derived(working && sessionState.currentId !== null &&
		getSessionPick(sessionState.currentId) !== undefined &&
		turnSelections[sessionState.currentId] !== undefined &&
		(turnSelections[sessionState.currentId]?.selection !== composerSelection ||
			(turnSelections[sessionState.currentId]?.agent !== undefined && discoveryState.agentProviderScope !== null &&
				turnSelections[sessionState.currentId]?.agent !== discoveryState.activeAgentId)));
	$effect(() => {
		requestSessionPreWarm(readOnlySubagent ? null : sessionState.currentId);
		return () => requestSessionPreWarm(null);
	});
	function draftSessionPayload(projectSlug: string | null) {
		const displayed = getDraftPick();
		if (!projectSlug || !displayed || !draftId) return undefined;
		return {
			projectSlug,
			originId: getBrowserClientId(),
			draftId,
			...displayed,
			instanceId: AccountIdSchema.make(displayed.instanceId),
			...(draftWorktree ? { worktreePath: draftWorktree.path } : {}),
			...(draftNewWorktree && draftWorktreeBase ? { worktreeBase: draftWorktreeBase } : {}),
			...(draftNewWorktree && draftWorktreeFromOrigin ? { worktreeFromOrigin: true } : {}),
		};
	}
	$effect(() => {
		requestDraftPreWarm(
			composerFocused && draftRoute.page === "chat" && draftRoute.draft &&
			!sessionState.currentId && !draftNewWorktree && (draftModeChosen || draftSessionMode !== undefined)
				? draftSessionPayload(getDraftProject()) : undefined,
		);
		return () => requestDraftPreWarm();
	});
	const composerProjectSlug = $derived(currentSession ? currentSession.projectSlug : getDraftProject() ?? "");
	const composerProject = $derived(composerProjects().find((project) => project.slug === composerProjectSlug));
	const composerDirectory = $derived(composerProject ? effectiveWorkingDirectory(composerProject.folders[0], workspacePlacement(currentSession)) : undefined);
	const accountId = $derived(composerAccountId(currentSession));
	const composerInstance = $derived(getAvailableInstances().find((instance) => instance.id === accountId));
	// Wait for accounts and session placement before showing settings. Catalog
	// loading belongs to the picker, which must stay available to switch accounts.
	const offline = $derived(routeMachine() ? routeMachine()?.phase !== "Online" : ["connecting", "disconnected", "error"].includes(connectionState.status));
	const routeSessionId = $derived(getCurrentSessionId());
	const settingsPending = $derived(
		offline || (!sessionState.currentId && !composerAccounts().loaded) || (routeSessionId !== null && sessionState.currentId !== routeSessionId),
	);
	const composerDriver = $derived(composerInstance?.driver);
	const composerTraits = $derived(getDriverTraits(composerDriver));
	const claudeAccounts = $derived(getClaudeAccounts(composerProjectSlug, composerTraits?.usageHarness === "codex" ? "codex" : "claude"));
	const composerPresentation = $derived(getProviderPresentation(composerDriver));
	const readOnlySubagent = $derived(
		getProviderDriver(composerDriver)?.readOnlySubagents === true && !!sessionState.currentParentId &&
		!currentSession?.sideThread,
	);
	// An edit of a sent message takes the composer over; this composer and its draft wait underneath.
	const edit = $derived(messageMove.current?.kind === "edit" && messageMove.current.sessionId === sessionState.currentId ? messageMove.current : undefined);
	// A question asked alone docks above the composer. A blocking one takes the composer over
	// to answer it; an async one waits in strip form over the normal composer until expanded.
	const dock = $derived(dockedRequests(sessionState.currentId).filter(docks));
	const docked = $derived(dock[0]);
	const answering = $derived(docked && (docked.delivery !== "async" || answerState(docked).form === "expanded") ? docked : undefined);
	const dockAsker = $derived(docked && docked.sessionId !== sessionState.currentId ? findSession(docked.sessionId)?.title : undefined);
	// The dock's last failed send, shown until the next one.
	let answerError = $state<{ key: string; message: string } | null>(null);
	function reportAnswer(key: string, sending: Promise<void>, fallback: string) {
		answerError = null;
		void sending.catch((error) => {
			// A settled ask leaves the dock, taking any inline error with it.
			if (isPromptSettled(error)) return toastFailure("Answer not sent")(error);
			answerError = { key, message: failureLine(error, fallback) };
		});
	}
	const composerNotices: Partial<Record<SessionPermissionMode, string>> | undefined = $derived(composerPresentation?.composerNotice);
	const composerNotice = $derived(composerNotices?.[approvals.current?.mode ?? "ask"]);
	const supportsWorktree = $derived(composerInstance?.capabilities?.supportsWorktree ?? composerAccounts().providerCapabilities[composerDriver ?? ""]?.supportsWorktree);
	const usageReading = $derived(claudeAccounts.readingOf(accountId));
	const usageWindows = $derived(usageReading?.harness === "codex" ? usageReading.windows : usageReading ? planUsageWindows(usageReading) : []);
	let sendMenuOpen = $state(false);
	let switchingAccount = $state(false);
	const hasOtherClaudeAccount = $derived(claudeAccounts.hasAlternative(accountId));
	const sendAccounts = $derived(currentSession ? claudeAccounts.sendOptions(accountId) : []);
	const sendsAt = $derived.by(() => {
		const recovery = currentSession?.limitRecovery;
		if (recovery && !recovery.switched && !recovery.continued && recovery.scheduledAt !== undefined)
			return recovery.scheduledAt * 1000;
		const limit = accountLimit({
			asker: "user",
			modelId: currentSession?.model?.model,
			...(usageReading ? { reading: usageReading } : {}),
			...(recovery && !recovery.switched ? { recovery } : {}),
			now: clock.now,
		});
		return limit.kind === "wait-until" ? limit.until : undefined;
	});
	const sendPick = $derived.by(() => {
		const pick = composerDraft.sendPick;
		if (settingsPending || sendsAt === undefined || !hasOtherClaudeAccount) return undefined;
		if (pick?.mode === "at-reset" && pick.accountId === accountId) return pick;
		if (pick?.mode === "switch" && sendAccounts.some((account) => account.id === pick.accountId)) return pick;
		return undefined;
	});
	$effect(() => {
		if (!settingsPending && composerDraft.sendPick && !sendPick) composerDraft.sendPick = undefined;
	});
	const switchTarget = $derived(sendPick?.mode === "switch"
		? sendAccounts.find((account) => account.id === sendPick.accountId)
		: sendAccounts.find((account) => account.usageEligible && !account.usageUnknown));
	const sendMode = $derived.by(() => {
		if (sendsAt !== undefined) return sendPick?.mode ?? (usageState.limits.autoSwitch && switchTarget ? "switch" : "at-reset");
		if (composerTraits?.usageHarness === "codex") {
			const warnAt = usageState.limits.warnAt;
			return usageReading?.status === "available" && warnAt !== "off" &&
				usageWindows.some((window) => window.utilization >= warnAt && window.utilization < 100)
				? "warning" : "normal";
		}
		return usageWarning(usageReading, usageState.limits.warnAt, claudeAccounts.nameOf(accountId), hasOtherClaudeAccount, clock.now)
			? "warning" : "normal";
	});
	const sendAtTime = $derived(usageForecastTime(sendsAt, clock.now));
	const hasSendMenu = $derived((sendMode === "at-reset" || sendMode === "switch") && hasOtherClaudeAccount);
	$effect(() => {
		if (sendsAt === undefined || !hasOtherClaudeAccount) sendMenuOpen = false;
	});
	const placeholder = $derived(
		sendsAt !== undefined
			? `Message${composerPresentation ? ` ${composerPresentation.label}` : ""}… sends at ${sendAtTime}`
			: currentSession?.settledAt != null ? "Message to un-settle…" :
			currentSession && isSessionSnoozed(currentSession, sessionState.now) ? "Message to wake…" :
			currentSession?.sideThread && sessionState.currentParentId ? "Ask a side question…" :
			sessionViewState.compact ? "Reply…" :
			sessionJevEnabled(currentSession) ? "Reply… (↩ Reply on a message drops a reference here)" :
			composerPresentation ? `Reply to ${composerPresentation.label}…` : "Reply…",
	);

	// + opens a draft ready to type into.
	$effect(() => {
		const route = getCurrentRoute();
		if (route.page === "chat" && route.draft) untrack(() => textareaEl?.focus());
	});

	$effect(() => registerInputDraft(addToDraft));

	const commandMatch = $derived(extractCommandQuery(composerDraft.text, cursorPos));
	// An edit takes the composer over; these menus would write the draft waiting underneath.
	const commandMenuVisible = $derived(!edit && !answering && commandMatch !== null);
	const commandQuery = $derived(commandMatch?.query ?? "");
	const conduitCommandNames = new Set<string>(
		conduitCommands.flatMap((command) => [command.name, ...command.aliases]),
	);
	const availableCommands = $derived([
		...(supportsGoal ? [{ name: "goal", description: "Keep working until something is true", builtin: true }] : []),
		...(!currentSession?.sideThread
			? conduitCommands.flatMap((command) =>
				[command.name, ...command.aliases].map((name) => ({
					name,
					description: command.description,
					builtin: true,
				})),
			)
			: []),
		...discoveryState.commands.filter((command) =>
			(!command.builtin || !conduitCommandNames.has(command.name)) && !(supportsGoal && command.name === "goal"),
		),
	]);
	/** `$` lists Conduit commands and provider built-ins; `/` lists skills. */
	const menuCommands = $derived(
		commandMatch
			? availableCommands.filter(
					(c) => (c.builtin ?? false) === (commandMatch.trigger === "$"),
				)
			: [],
	);
	const filteredCommands = $derived(filterCommands(menuCommands, commandQuery));
	const commandListboxVisible = $derived(filteredCommands.length > 0);
	// The preview prepares the text exactly as sending does, attached file
	// contents included, so it only runs while open. The last result stays up
	// while the next one loads.
	let previewOpen = $state(false);
	let preview = $state<string>();
	$effect(() => {
		if (!previewOpen || !referenceView.references.length) return;
		let current = true;
		void withReferences(toProviderCommands(composerDraft.text.trim(), providerBuiltinNameSet), composerProjectSlug).then((text) => {
			if (current) preview = serializeReferences(text);
		});
		return () => {
			current = false;
		};
	});

	/** Known `/skill` and `$builtin` names, for inline recognition in the composer. */
	const commandNameSet = $derived(
		new Set([...discoveryState.commands.filter((c) => !c.builtin).map((c) => c.name), ...(supportsGoal ? ["goal"] : [])]),
	);
	const builtinNameSet = $derived(
		new Set(availableCommands.filter((c) => c.builtin).map((c) => c.name)),
	);
	const providerBuiltinNameSet = $derived(
		new Set([...discoveryState.commands.filter((c) => c.builtin && !conduitCommandNames.has(c.name)).map((c) => c.name), ...(supportsGoal ? ["goal"] : [])]),
	);

	const atQuery = $derived(extractAtQuery(composerDraft.text, cursorPos));
	const fileMenuVisible = $derived(
		!edit && !answering && !commandMenuVisible && atQuery !== null,
	);
	const fileQuery = $derived(atQuery?.query ?? "");
	const filteredFiles = $derived(
		fileMenuVisible
			? filterFiles(fileTreeState.entries, fileQuery)
			: { entries: [], dividerAt: 0 },
	);
	const fileListboxVisible = $derived(
		fileMenuVisible && (filteredFiles.entries.length > 0 || fileTreeState.loading),
	);
	const activeListboxId = $derived(
		commandListboxVisible
			? commandListboxId
			: fileListboxVisible
				? fileListboxId
				: undefined,
	);
	const activeOptionId = $derived(
		commandListboxVisible
			? `${commandListboxId}-option-${commandMenuActiveIndex}`
			: fileListboxVisible && filteredFiles.entries.length > 0
				? `${fileListboxId}-option-${fileMenuActiveIndex}`
				: undefined,
	);

	/**
	 * Spoken announcement for the mention menus. The composer is a plain textarea,
	 * not a combobox (option 3C), so there is no `aria-expanded`
	 * for a screen reader to read the opened state off. This live region carries
	 * that signal instead. Empty string when nothing is open, so closing is silent.
	 */
	const listboxStatusText = $derived.by(() => {
		if (commandListboxVisible) {
			const commandCount = filteredCommands.length;
			return `${commandCount} command${commandCount === 1 ? "" : "s"} available`;
		}
		if (fileListboxVisible) {
			if (filteredFiles.entries.length === 0) return "Loading files";
			const fileCount = filteredFiles.entries.length;
			return `${fileCount} file${fileCount === 1 ? "" : "s"} available`;
		}
		return "";
	});

	// Pasting a log dump means the composer holds far more text than it can show.
	// Past this size the highlight mirror stops earning its keep: it would lay the
	// whole draft out a second time, which costs ~300ms per megabyte. Fall back to
	// the textarea's own (unhighlighted) text, exactly as during IME composition.
	const HIGHLIGHT_MAX_CHARS = 20_000;
	const plainText = $derived(!referenceView.references.length && referenceView.text.length > HIGHLIGHT_MAX_CHARS);
	// Set when the draft crosses into plain text; revealCaret() consumes it.
	let enteredPlainText = false;
	$effect(() => {
		if (plainText) enteredPlainText = true;
	});

	const canSend = $derived(!composerDraft.sending && readingAttachments === 0 && composerDraft.attachmentsReady && !readOnlySubagent && turnControl.ready && (composerDraft.text.trim().length > 0 || draftAttachments.length > 0));
	const sendButtonLabel = $derived(
		sendMode === "at-reset"
			? `Send at ${sendAtTime}`
			: sendMode === "switch" && switchTarget
				? `Send on ${switchTarget.name}`
			: working
				? "Queue message"
				: "Send",
	);
	/** Whether a send could steer the running turn, from the server's inbox arm:
	 *  hidden (undefined) when idle or the provider can't steer, disabled while a
	 *  prompt is open. Draft-dependent refusals only come back from a steer. */
	const steer = $derived.by(() => {
		const reason = currentChat().transcript?.steer;
		if (!isProcessing() || reason === undefined || reason === "no_steering") return undefined;
		return reason ?? "ready";
	});
	const sendButtonTitle = $derived(
		isGoalCommand ? "Set goal"
		: steer === "ready" ? `${sendButtonLabel} · ⌘/Ctrl+Enter or ⌘/Ctrl+click to steer`
		: steer === "prompt_open" ? `${sendButtonLabel} · Answer the open prompt before steering`
		: sendButtonLabel,
	);
	const steerPending = $derived(currentChat().transcript?.pending.some((input) => input.state === "steering") ?? false);
	/** The last steer the server refused, shown beside the input box until the draft changes. */
	let steerRefusal = $state<{ sessionId: string; reason: SteerBlocker } | null>(null);
	let dismissedRefusal = $state.raw<typeof turnControl.refusal>(null);
	const visibleRefusal = $derived(
		steerRefusal?.sessionId === sessionState.currentId ? steerRefusal
			: turnControl.refusal !== dismissedRefusal ? turnControl.refusal : null,
	);
	const STEER_REFUSALS: Record<SteerBlocker, string> = {
		no_steering: "This provider can't steer.",
		prompt_open: "Answer the open prompt first.",
		model_differs: "The running turn uses a different model.",
		agent_differs: "The running turn uses a different agent.",
		variant_differs: "The running turn uses a different effort.",
		slash_command: "Commands can't steer; they queue.",
	};
	const contextWarning = $derived(isContextWarning(currentChat().contextPercent, composerPreferences.contextWarning));
	// 82tn.52: how the next send continues, read again when the transcript or the account changes
	// (every head move and provider switch does) and once a Run ends.
	let resumePlan = $state<ResumePlan>("current");
	const transcriptIds = $derived(currentChat().messages.map((message) => message.uuid).join(" "));
	$effect(() => {
		const sessionId = sessionState.currentId;
		void [transcriptIds, accountId];
		resumePlan = "current";
		if (!sessionId || isProcessing()) return;
		let current = true;
		rpc("GetResumePlan", { sessionId })
			.then(({ plan }) => { if (current) resumePlan = plan; })
			.catch((error) => { if (current) toastFailure("Couldn't load how the next message continues")(error); });
		return () => { current = false; };
	});
	const resumeCopy: Record<Exclude<ResumePlan, "current">, string> = {
		native: "resumes its own session from here.",
		catch_up: "resumes its session and is caught up on the turns it missed.",
		handoff: "starts a new session, handed this conversation.",
		refused: "can't continue from here. Switch back to the branch it last saw.",
	};
	const foldedDuo = $derived(sessionViewState.pose === "duo-folded-portrait");
	const unfoldedLandscape = $derived(sessionViewState.pose === "duo27-unfolded-landscape");
	const oneRow = $derived(hasOneRowComposer(sessionViewState.pose));
	/** The strip's rail and the 27.2 one-row composer: icon controls, a context hairline, and a keyboard handoff to the full composer. */
	const duoComposer = $derived(foldedDuo || oneRow);
	/** Every control on the field's row, keyboard or not, with no handoff. */
	const inlineComposer = $derived(hasInlineComposer(sessionViewState.pose));
	/** The one-row composer's expand button opens the keyboard's two-row composer without the keyboard; send, Escape or a tap outside folds it back. */
	let controlsOpen = $state(false);
	// An open question keeps the composer expanded.
	const collapsedRow = $derived(oneRow && !sessionViewState.keyboardOpen && !controlsOpen && !answering);
	/** Field and controls on one row, however long the draft: the one-row composer until it opens, the inline one always. */
	const singleIconRow = $derived(collapsedRow || inlineComposer);
	// The Duo composers, and unfolded landscape's one-row composer while the
	// keyboard is up, hold the icon controls whatever the saved preference. An
	// open picker's search moves the keyboard, so while one is open the controls
	// that opened it stay mounted: the settings button's, or the Words row's.
	const pickerOpener = $derived(composerPickerState.request?.opener);
	const k2 = $derived(pickerOpener ? pickerOpener.closest("#input-bottom") != null : sessionViewState.keyboardOpen);
	const composerControls = $derived(duoComposer || inlineComposer || (unfoldedLandscape && k2) ? "icons" : composerPreferences.controls);
	let inputAreaEl: HTMLDivElement | undefined = $state();
	// The keyboard hands the rail's controls to the full composer and back. A tap
	// on a control must not blur the field: that would close the keyboard and send
	// the controls back to the rail mid-tap, or move unfolded landscape's settings
	// button. Menus that take focus still close it.
	$effect(() => {
		const root = inputAreaEl;
		if (!(duoComposer || unfoldedLandscape) || !root) return;
		const keepKeyboardOpen = (event: MouseEvent) => {
			if (sessionViewState.keyboardOpen && event.target instanceof Element && event.target.closest("button")) event.preventDefault();
		};
		root.addEventListener("mousedown", keepKeyboardOpen);
		const endHandoff = duoComposer ? setKeyboardHandoff((open) => prepareHandoff(root, open)) : undefined;
		return () => {
			root.removeEventListener("mousedown", keepKeyboardOpen);
			endHandoff?.();
		};
	});
	function openControls(open: boolean) {
		if (open === controlsOpen) return;
		// The controls glide between the closed and open rows as on the keyboard's flip.
		const play = oneRow && !sessionViewState.keyboardOpen && inputAreaEl ? prepareHandoff(inputAreaEl, open) : undefined;
		controlsOpen = open;
		void tick().then(play);
	}
	// A control's own sheet or menu finishing folds the open composer too.
	let attachMenuOpen = $state(false);
	const controlMenuOpen = $derived(composerPickerState.request !== null || attachMenuOpen);
	let menuWasOpen = false;
	$effect(() => {
		if (menuWasOpen && !controlMenuOpen) untrack(() => openControls(false));
		menuWasOpen = controlMenuOpen;
	});
	// The keyboard takes over the open composer, so closing it folds back to one row.
	$effect(() => {
		if (sessionViewState.keyboardOpen) untrack(() => (controlsOpen = false));
	});
	let contextDismissed = $state(false);
	let clearedGoalDismissed = $state(false);
	const contextDismissalKey = $derived(`conduit:context-warning-dismissed:${sessionState.currentId ?? "draft"}`);
	$effect(() => {
		const key = contextDismissalKey;
		try { contextDismissed = localStorage.getItem(key) === "true"; } catch { contextDismissed = false; }
	});
	$effect(() => {
		if (contextWarning || currentChat().loadLifecycle !== "ready") return;
		contextDismissed = false;
		try { localStorage.removeItem(contextDismissalKey); } catch { /* The current tab still rearms. */ }
	});
	$effect(() => {
		const key = clearKey;
		try { clearedGoalDismissed = key !== null && localStorage.getItem(`conduit:goal-cleared-dismissed:${key}`) === "true"; }
		catch { clearedGoalDismissed = false; }
	});
	function dismissClearedGoal() {
		clearedGoalDismissed = true;
		try { if (clearKey) localStorage.setItem(`conduit:goal-cleared-dismissed:${clearKey}`, "true"); }
		catch { /* Keep the in-memory dismissal. */ }
	}
	function dismissContextWarning() {
		contextDismissed = true;
		try { localStorage.setItem(contextDismissalKey, "true"); } catch { /* Keep the in-memory dismissal. */ }
	}
	const compacting = $derived(currentSession?.compacting !== undefined);
	/** Drift is only reportable with complete mismatch evidence. */
	const modelDrift = $derived.by(() => {
		const execution = discoveryState.modelExecution;
		return execution?.drifted === true &&
			execution.requestedModel &&
			execution.expectedModel &&
			execution.actualModel
			? {
					actualModel: execution.actualModel,
					requestedModel: execution.requestedModel,
				}
			: null;
	});

	// On mobile, Enter inserts a newline (default textarea behavior) and the
	// user taps the Send button. On desktop, Enter sends the message.

	function isMobile(): boolean {
		return (
			/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
			(navigator.maxTouchPoints > 0 && sessionViewState.compact)
		);
	}

	function handleInput() {
		if (textareaEl) {
			cursorPos = referenceEditor.selection().start;
		}
		composerDraft.edited();
		void tick().then(revealCaret);
		steerRefusal = null;
		dismissedRefusal = turnControl.refusal;
	}

	/**
	 * Bring the caret's line into the composer's scroll window. The browser does
	 * this itself as part of an edit, but for some edits (IME commits, dictation,
	 * `insertText`) it does so before the mirror has grown the row to fit the new
	 * text, while the scroller is still too short to reach the caret, and nothing
	 * scrolls again once the row grows. So once the mirror has caught up, measure
	 * the caret with a probe laid out exactly like both layers and scroll to it.
	 * Past HIGHLIGHT_MAX_CHARS the textarea is its own scroller and the browser
	 * keeps the caret in it, so only the edit that crosses the limit needs help:
	 * it swaps scrollers, and the new one comes up at the top. A probe there lays
	 * the whole draft out once, so a caret at the end just takes the bottom.
	 */
	function revealCaret() {
		if (!textareaEl || (plainText && !enteredPlainText)) return;
		enteredPlainText = false;
		const { value, selectionEnd, clientWidth } = textareaEl;
		if (plainText && selectionEnd === value.length) {
			textareaEl.scrollTop = textareaEl.scrollHeight;
			return;
		}
		const scroller = plainText ? textareaEl : fieldScroller;
		if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return;
		const probe = document.createElement("div");
		probe.className = "composer-text-metrics";
		probe.style.cssText = `position: absolute; inset: 0 auto auto 0; width: ${clientWidth}px; box-sizing: border-box; visibility: hidden`;
		// The whole draft, so text after the caret wraps the caret's word as it does
		// in the field; an empty marker adds no break opportunity of its own.
		const caret = document.createElement("span");
		probe.append(value.slice(0, selectionEnd), caret, value.slice(selectionEnd));
		textareaEl.after(probe);
		const { lineHeight, paddingTop } = getComputedStyle(probe);
		// An empty marker's box is the line's top edge, or its glyph box inside text.
		const top = caret.getBoundingClientRect().top - (plainText ? textareaEl.scrollTop : 0);
		probe.remove();
		// The field's own padding as margin, so the caret's line never sits on the clip edge.
		const margin = parseFloat(paddingTop);
		const view = scroller.getBoundingClientRect();
		const below = top + parseFloat(lineHeight) + margin - view.bottom;
		const above = view.top - (top - margin);
		if (below > 0) scroller.scrollTop += below;
		else if (above > 0) scroller.scrollTop -= above;
	}

	function handleKeyup() {
		referenceEditor.select();
		if (textareaEl) {
			cursorPos = referenceEditor.selection().start;
		}
	}

	function handleClick() {
		referenceEditor.select();
		if (textareaEl) {
			cursorPos = referenceEditor.selection().start;
		}
	}

	// During IME composition the textarea holds pre-commit text the backdrop has not
	// seen, so its decorations would sit under the wrong glyphs: hide them until it ends.
	function handleCompositionStart() {
		composing = true;
	}

	function handleCompositionEnd() {
		composing = false;
	}

	function handleKeydown(e: KeyboardEvent) {
		if (referenceEditor.keydown(e)) return;
		if (e.key === "Escape" && isGoalCommand) {
			e.preventDefault();
			composerDraft.text = composerDraft.text.replace(/^[/$]goal\s*/, "");
			handleInput();
			cursorPos = composerDraft.text.length;
			return;
		}
		// Forward keyboard events to CommandMenu when visible
		if (commandMenuVisible && commandMenuRef) {
			const handled = commandMenuRef.handleKeydown(e);
			if (handled) return;
		}
		// Forward keyboard events to FileMenu when visible
		if (fileMenuVisible && fileMenuRef) {
			const handled = fileMenuRef.handleKeydown(e);
			if (handled) return;
		}
		if (commandMenuVisible && e.key === "Escape") {
			e.preventDefault();
			handleCommandClose();
			return;
		}
		if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			sendComposer(steer ? "steer" : "queue");
			return;
		}
		if (e.key === "Enter" && !e.shiftKey) {
			if (isMobile()) {
				// Mobile: Enter inserts newline (default textarea behavior).
				// User taps Send button to send.
				return;
			}
			e.preventDefault();
			sendComposer();
		}
	}

	async function sendOnAccount(instanceId: string, delivery: InputDelivery = "queue"): Promise<boolean> {
		const sessionId = sessionState.currentId;
		const projectSlug = composerProjectSlug;
		const expectedInstanceId = accountId;
		if (!sessionId || !projectSlug || !expectedInstanceId || !canSend || switchingAccount) return false;
		const draft = composerDraft.text;
		const attachmentIds = draftAttachments.map(({ id }) => id).join();
		switchingAccount = true;
		try {
			if (!(await switchSessionAccount({ sessionId, instanceId, expectedInstanceId }))) return false;
			await tick();
			// Navigation or edits during the handoff leave the draft for its owner.
			if (sessionState.currentId !== sessionId || composerProjectSlug !== projectSlug || composerDraft.text !== draft || draftAttachments.map(({ id }) => id).join() !== attachmentIds) return false;
			return await sendMessage(undefined, delivery);
		} finally {
			switchingAccount = false;
		}
	}

	function sendComposer(delivery: InputDelivery = "queue"): Promise<boolean> {
		openControls(false);
		if (switchingAccount) return Promise.resolve(false);
		return sendMode === "switch" && switchTarget ? sendOnAccount(switchTarget.id, delivery) : sendMessage(undefined, delivery);
	}

	// One create per draft; another draft may start its own meanwhile.
	const creatingDrafts = new Set<string | undefined>();
	let startingSideThread = false;
	// A retry of the same draft reuses its input id, so a reply lost to a
	// dropped socket returns the Side Thread it made instead of a second one.
	let sideThreadAttempt: { draft: string; inputId: string } | undefined;

	async function startSideThread(question: string | undefined): Promise<boolean> {
		if (startingSideThread || composerDraft.sending || !composerDraft.attachmentsReady) return false;
		const from = selection.scope;
		const parentSessionId = sessionState.currentId;
		const projectSlug = parentSessionId ? findSession(parentSessionId)?.projectSlug ?? selection.scope?.project ?? null : null;
		if (!parentSessionId) {
			showToast("Open a session to start a Side Thread", { variant: "error" });
			return false;
		}
		// A bare command asks for the list rather than a new Side Thread.
		if (!question) {
			openSideThreads();
			clearComposer();
			return false;
		}
		const draftText = composerDraft.text;
		const sourceKey = composerDraft.key;
		const attachmentIds = draftAttachments.map(({ id }) => id);
		if (!(await composerDraft.flush())) return false;
		if (!composerDraft.key || !("session" in composerDraft.key) || composerDraft.key.session !== parentSessionId || composerDraft.text !== draftText) return false;
		const draft = JSON.stringify([parentSessionId, draftText, attachmentIds]);
		if (sideThreadAttempt?.draft !== draft) sideThreadAttempt = { draft, inputId: crypto.randomUUID() };
		const { inputId } = sideThreadAttempt;
		startingSideThread = true;
		const unsentDraft = composerDraft.sendStarted(false);
		try {
			const messageText = serializeReferences(await withReferences(toProviderCommands(question, providerBuiltinNameSet), projectSlug));
			const outcome = await send({
				from,
				sideThread: { sessionId: parentSessionId, title: question },
				delivery: "queue",
				inputId,
				text: messageText,
				draftKey: sourceKey ?? { session: parentSessionId },
				draftText,
				attachmentIds,
				onCreated: () => {
					sideThreadAttempt = undefined;
					if (sourceKey) composerDraft.attachmentsAccepted(sourceKey, attachmentIds);
					const cleared = composerDraft.sideThreadSent(parentSessionId, draftText, true);
					if (cleared.cleared) {
						if (cleared.active) cursorPos = 0;
					}
				},
			});
			const accepted = outcome.kind === "started" || outcome.kind === "waiting";
			if (!accepted) composerDraft.sendFailed(unsentDraft, parentSessionId, false);
			if (outcome.kind === "failed" && outcome.draftAttachmentMissing && sourceKey && projectSlug)
				await recoverMissingDraftAttachment(outcome.draftAttachmentMissing, projectSlug, sourceKey);
			if (accepted) attachmentError = "";
			return accepted;
		} finally {
			startingSideThread = false;
		}
	}

	async function recoverMissingDraftAttachment(message: string, project: string, key: NonNullable<typeof composerDraft.key>) {
		if (composerDraft.key && draftKeyId(composerDraft.key) === draftKeyId(key)) attachmentError = message;
		try {
			await refreshInputDraftAttachments(project, key);
		} catch (error) {
			if (composerDraft.key && draftKeyId(composerDraft.key) === draftKeyId(key))
				attachmentError = `${message}\n${failureLine(error, "Could not refresh attachments. Reconnect to try again.")}`;
		}
	}

	/** The text with each @reference's file or directory contents attached. */
	async function withReferences(text: string, projectSlug: string | null): Promise<string> {
		const refs = parseAtReferences(text);
		if (refs.length === 0) return text;
		const attachments: FileAttachment[] = [];
		for (const ref of refs) {
			try {
				if (ref.endsWith("/")) {
					const content = await fetchDirectoryListing(ref, projectSlug);
					attachments.push({ path: ref, type: "directory", content });
				} else {
					const result = await fetchFileContent(ref, projectSlug);
					attachments.push(result.binary ? { path: ref, type: "binary" } : { path: ref, type: "file", content: result.content });
				}
			} catch {
				// Skip files that fail to load
			}
		}
		return buildAttachedMessage(text, attachments);
	}

	async function sendMessage(textOverride?: string, delivery: InputDelivery = "queue"): Promise<boolean> {
		if (composerDraft.sending || readingAttachments > 0 || !composerDraft.attachmentsReady || readOnlySubagent || !turnControl.ready) return false;
		if (textOverride === undefined && draftAttachments.some((attachment) => !attachment.mime.startsWith("image/") && !attachment.review) && !getProviderDriver(composerDriver)?.supportsFileAttachments) {
			attachmentError = "File attachments are available with Claude and OpenCode. Choose one of those harnesses before sending these files.";
			return false;
		}
		let text = textOverride ?? composerDraft.text.trim();
		if (!text && (textOverride !== undefined || draftAttachments.length === 0)) return false;
		// A draft has no session to address a goal action to, so its /goal goes as its first message.
		const goalCondition = nativeGoals && sessionState.currentId && textOverride === undefined && draftAttachments.length === 0 ? text.match(/^[/$]goal\s+([\s\S]+)$/)?.[1]?.trim() : undefined;
		if (goalCondition && sessionState.currentId) {
			const sent = await sendGoalAction(sessionState.currentId, goalCondition === "clear" ? { kind: "clear" } : { kind: "set", condition: goalCondition });
			if (sent) clearComposer();
			return sent;
		}
		if (textOverride === undefined) {
			const match = text.match(/^\$(\S+)(?:\s+([\s\S]*))?$/);
			const command = conduitCommands.find((command) =>
				[command.name, ...command.aliases].some((name) => name === match?.[1]),
			);
			if (command?.handler === "startSideThread") return startSideThread(match?.[2]?.trim());
			text = toProviderCommands(text, providerBuiltinNameSet);
		}

		const sourceKey = composerDraft.key;
		const draftText = composerDraft.text;
		const sourceId = sourceKey && draftKeyId(sourceKey);
		const attachmentIds = textOverride === undefined ? draftAttachments.map(({ id }) => id) : [];
		if (textOverride === undefined && !(await composerDraft.flush())) return false;
		const currentKey = composerDraft.key;
		if (sourceId !== (currentKey && draftKeyId(currentKey)) || composerDraft.text !== draftText) return false;
		const messageText = textOverride === undefined ? serializeReferences(await withReferences(text, composerProjectSlug)) : text;
		const preparedKey = composerDraft.key;
		if (sourceId !== (preparedKey && draftKeyId(preparedKey)) || composerDraft.text !== draftText) return false;

		const sentFromSessionId = sessionState.currentId;
		const projectSlug = sentFromSessionId ? findSession(sentFromSessionId)?.projectSlug ?? selection.scope?.project ?? null : getDraftProject();
		const draftId = selection.scope?.draftId;
		if (!sentFromSessionId && creatingDrafts.has(draftId)) return false;
		if (!sentFromSessionId) creatingDrafts.add(draftId);
		try {
			let draft: (Parameters<typeof rpc<"CreateSession">>[1] & { readonly draftId: string }) | undefined;
			if (!sentFromSessionId) {
				if (!projectSlug) {
					showToast("No active project", { variant: "error" });
					return false;
				}
				const context = sessionModeContext;
				const resolution = pendingDraftSessionMode;
				if (!draftModeChosen) {
					await resolution;
					await tick();
				}
				if (context !== sessionModeContext || resolution !== pendingDraftSessionMode || sessionState.currentId) return false;
				if (!getEffectiveInstanceId()) {
					const presentation = getProviderPresentation(discoveryState.defaultProviderId);
					showToast({
						title: "No account available",
						variant: "error",
						body: getDriverTraits(discoveryState.defaultProviderId)?.accountKind === "config-directory" && presentation
							? `Add a ${presentation.label} account in Settings before sending.`
							: "Add an account in Settings before sending.",
					});
					return false;
				}
				const payload = draftSessionPayload(projectSlug);
				if (!payload) {
					showToast("Select model", { variant: "error" });
					return false;
				}
				draft = { ...payload, draftText: composerDraft.text, ...(draftNewWorktree ? { newWorktree: true } : {}) };
				requestDraftPreWarm();
			}
			let createdSessionId: string | null = null;
			// Sending asks to see the reply, so bring back a reader who drifted up.
			requestTranscriptFollow();
			steerRefusal = null;
			dismissedRefusal = null;
			const sendingKey = composerDraft.key;
			if (composerDraft.sending || sourceId !== (sendingKey && draftKeyId(sendingKey)) || composerDraft.text !== draftText) return false;
			const clearOnSend = textOverride === undefined && delivery !== "steer";
			const unsentDraft = composerDraft.sendStarted(clearOnSend);
			if (clearOnSend) {
				cursorPos = 0;
				sendingAttachmentIds = attachmentIds;
			}
			const pick = getDraftPick();
			if (draft?.newWorktree && pick) launchedDrafts.set(draft.draftId, { pick, worktreeBase: draft.worktreeBase ?? null, worktreeFromOrigin: draft.worktreeFromOrigin === true });
			const destination = draft ? {
				draft,
				onCreated: (sessionId: string) => {
					createdSessionId = sessionId;
				},
			} : sentFromSessionId ? { sessionId: sentFromSessionId } : undefined;
			if (!destination) return false;
			const outcome = await send({
				text: messageText,
				delivery,
				...(sourceKey ? { draftKey: sourceKey } : {}),
				...(textOverride === undefined ? { draftText } : {}),
				attachmentIds,
				attachments: draftAttachments.flatMap(({ id, name, mime, size, hash }) =>
					attachmentIds.includes(id) ? Option.toArray(decodeAttachmentRef({ attachmentHash: hash, mime, name })).map((source) => ({ id, name, mime, size, source })) : []),
				...destination,
			});
			const sentToSessionId = sentFromSessionId ?? createdSessionId;
			if (outcome.kind === "failed" || outcome.kind === "refused") {
				// No session was made, so the draft never left this view.
				if (draft?.draftId && !createdSessionId) launchedDrafts.delete(draft.draftId);
				if (composerDraft.sendFailed(unsentDraft, sentToSessionId, textOverride === undefined, outcome.kind === "failed" && outcome.alreadySent === true)) {
					cursorPos = composerDraft.text.length;
				}
				if (outcome.kind === "failed" && outcome.draftAttachmentMissing && projectSlug) {
					const key = sentToSessionId ? { session: sentToSessionId } : sourceKey;
					if (key) await recoverMissingDraftAttachment(outcome.draftAttachmentMissing, projectSlug, key);
				}
				return false;
			}
			attachmentError = "";
			if (sourceKey) composerDraft.attachmentsAccepted(sourceKey, attachmentIds);
			if (composerDraft.sendSucceeded(sentToSessionId, delivery === "steer", textOverride === undefined, unsentDraft)) {
				cursorPos = 0;
			}
			return true;
		} finally {
			if (!sentFromSessionId) creatingDrafts.delete(draftId);
			sendingAttachmentIds = [];
		}
	}

	function clearComposer() {
		attachmentError = "";
		composerDraft.clear();
		cursorPos = 0;
	}

	/** 8.6: a native goal action is a browser action, never a chat message; each attempt has its own id. */
	async function sendGoalAction(sessionId: string, action: { kind: "set"; condition: string } | { kind: "clear" | "pause" | "resume" }): Promise<boolean> {
		const commandId = crypto.randomUUID();
		try {
			await (action.kind === "set" ? rpc("SetGoal", { sessionId, commandId, condition: action.condition })
				: action.kind === "clear" ? rpc("ClearGoal", { sessionId, commandId })
				: action.kind === "pause" ? rpc("PauseGoal", { sessionId, commandId })
				: rpc("ResumeGoal", { sessionId, commandId }));
			return true;
		} catch (error) {
			toastFailure(`Couldn't ${action.kind} the goal`)(error);
			return false;
		}
	}

	async function undoGoalClear() {
		const facts = goalFacts;
		const key = clearKey;
		if (facts?.ended !== "cleared" || !facts.endedGoal || facts.sessionId !== sessionState.currentId) return;
		const sent = nativeGoals ? await sendGoalAction(facts.sessionId, { kind: "set", condition: facts.endedGoal.condition }) : await sendMessage(`/goal ${facts.endedGoal.condition}`);
		if (sent) undoneClearKey = key;
	}

	// A send from idle starts a turn, and Stop then takes Send's slot, so a repeat tap on
	// Send would land on Stop. Mid-turn, Stop is already showing and nothing moves.
	// performance.now, not Date.now: acceptance pins Date.
	let idleSendClickedAt = -Infinity;

	function handleStopClick() {
		if (sessionState.currentId && performance.now() - idleSendClickedAt >= 1500) void stop(sessionState.currentId);
	}

	function handleSendClick(e: MouseEvent) {
		idleSendClickedAt = working ? -Infinity : performance.now();
		sendComposer(steer && (e.metaKey || e.ctrlKey) ? "steer" : "queue");
	}

	function handleAttachCamera() {
		cameraPicker?.open();
	}

	function handleAttachPhotos() {
		photosPicker?.open();
	}

	/** A pasted image takes the Add Photos path. A clipboard carrying text (an
	 *  Office copy also carries a rendered image) pastes as text, as before. */
	function handlePaste(event: ClipboardEvent) {
		if (!event.clipboardData || event.clipboardData.types.includes("text/plain")) return;
		const images = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
		if (images.length === 0) return;
		event.preventDefault();
		void processSelectedFiles(images);
	}

	function handleAttachFiles() {
		if (!getProviderDriver(composerDriver)?.supportsFileAttachments) {
			attachmentError = "File attachments are available with Claude and OpenCode. Choose one of those harnesses before attaching files.";
			return;
		}
		filesPicker?.open();
	}

	function handleAttachSetGoal(condition = "") {
		if (!discoveryState.currentTraits?.supportsGoalState) return;
		composerDraft.text = `$goal ${condition}`;
		cursorPos = composerDraft.text.length;
		requestAnimationFrame(() => {
			textareaEl?.focus();
			textareaEl?.setSelectionRange(composerDraft.text.length, composerDraft.text.length);
			handleInput();
		});
	}

	$effect(() => {
		function handleGoalAction(event: CustomEvent<GoalComposerAction>) {
			const { action, sessionId, condition } = event.detail;
			if (!discoveryState.currentTraits?.supportsGoalState || sessionId !== sessionState.currentId) return;
			switch (action) {
				// 8.6: a native Resume sends status active only, never a host turn.
				case "pause": if (discoveryState.currentTraits?.nativeGoalPause) void sendGoalAction(sessionId, { kind: "pause" }); break;
				case "resume": void (discoveryState.currentTraits?.nativeGoalPause ? sendGoalAction(sessionId, { kind: "resume" }) : nativeGoals ? undefined : sendMessage("Continue.")); break;
				case "clear": void (nativeGoals ? sendGoalAction(sessionId, { kind: "clear" }) : sendMessage("/goal clear", "steer")); break;
				case "edit": handleAttachSetGoal(condition); break;
				case "new": handleAttachSetGoal(); break;
			}
		}
		window.addEventListener("composer:goal", handleGoalAction);
		return () => window.removeEventListener("composer:goal", handleGoalAction);
	});

	// Files dropped anywhere in the window join the draft. Without this the
	// browser's default drop navigates away to the file itself.
	$effect(() => {
		const fileTransfer = (event: DragEvent) => event.defaultPrevented || !event.dataTransfer?.types.includes("Files") ? undefined : event.dataTransfer;
		function handleDragOver(event: DragEvent) {
			const transfer = fileTransfer(event);
			if (!transfer) return;
			event.preventDefault();
			transfer.dropEffect = readOnlySubagent ? "none" : "copy";
		}
		function handleDrop(event: DragEvent) {
			const transfer = fileTransfer(event);
			if (!transfer) return;
			event.preventDefault();
			if (readOnlySubagent) return;
			const files = [...transfer.files];
			const accepted = getProviderDriver(composerDriver)?.supportsFileAttachments ? files : files.filter((file) => file.type.startsWith("image/"));
			if (accepted.length > 0) void processSelectedFiles(accepted);
			if (accepted.length < files.length) attachmentError = "File attachments are available with Claude and OpenCode. Choose one of those harnesses before attaching files.";
		}
		window.addEventListener("dragover", handleDragOver);
		window.addEventListener("drop", handleDrop);
		return () => {
			window.removeEventListener("dragover", handleDragOver);
			window.removeEventListener("drop", handleDrop);
		};
	});

	/** All picker entries share one attachment row and one send path. */
	async function processSelectedFiles(files: File[]) {
		const key = composerDraft.key;
		const projectSlug = composerProjectSlug;
		if (!key) return;
		attachmentError = "";
		readingAttachments++;
		try {
			for (const file of files) {
				try {
					const { dataUrl, resized } = await prepareFileAttachment(file);
					composerDraft.addAttachment(key, {
						id: crypto.randomUUID(),
						dataUrl,
						...(projectSlug ? { projectSlug } : {}),
						mime: dataUrl.slice(5).split(/[;,]/)[0] ?? file.type,
						name: file.name,
						size: file.size,
					});
					if (resized) {
						showToast(`"${file.name}" was resized to fit the 5 MB encoded size limit`, { variant: "warn" });
					}
				} catch (err) {
					const message = err instanceof Error ? err.message : "Could not read the file.";
					attachmentError += `${attachmentError ? "\n" : ""}"${file.name}" could not be attached. ${message}`;
				}
			}
		} finally {
			readingAttachments--;
		}
	}

	/** Ask replies and queued edits use the same unsent composer draft. */
	function addToDraft(text: string) {
		composerDraft.text = composerDraft.text.trim() ? `${composerDraft.text.trimEnd()}\n\n${text}` : text;
		handleInput();
		cursorPos = composerDraft.text.length;
		textareaEl?.focus();
	}

	function removeDraftAttachment(id: string) {
		composerDraft.removeAttachment(id);
	}

	function handleCommandSelect(command: string) {
		// Replace the query region with the selected command text (e.g. "/skill " or "$compact ").
		// User can then type arguments and press Enter to send.
		let newCursorPos: number;
		if (commandMatch) {
			const before = composerDraft.text.slice(0, commandMatch.start);
			const after = composerDraft.text.slice(commandMatch.end);
			newCursorPos = commandMatch.start + command.length;
			composerDraft.text = before + command + after;
		} else {
			composerDraft.text = command;
			newCursorPos = command.length;
		}
		// Move cursor to end of inserted command and focus the textarea. tick, not a
		// frame: keys typed before the next frame would land before the moved caret.
		if (textareaEl) {
			textareaEl.focus();
			void tick().then(() => {
				if (textareaEl) {
					referenceEditor.focusRaw(newCursorPos);
					cursorPos = newCursorPos;
				}
			});
		}
	}

	function handleCommandClose() {
		if (commandMatch) {
			const before = composerDraft.text.slice(0, commandMatch.start);
			const after = composerDraft.text.slice(commandMatch.end);
			composerDraft.text = before + after;
		} else {
			composerDraft.text = "";
		}
	}

	function handleFileSelect(path: string) {
		if (!atQuery || !textareaEl) return;

		const before = composerDraft.text.slice(0, atQuery.start);
		const after = composerDraft.text.slice(atQuery.end);
		const insertion = buildMentionInsertion(path);
		composerDraft.text = before + insertion + after;

		// Move cursor to after the inserted path
		const newCursorPos = atQuery.start + insertion.length;
		requestAnimationFrame(() => {
			if (textareaEl) {
				textareaEl.focus();
				referenceEditor.focusRaw(newCursorPos);
				cursorPos = newCursorPos;
			}
		});
	}

	function handleFileMenuClose() {
		// Remove the @ trigger character
		if (atQuery) {
			const before = composerDraft.text.slice(0, atQuery.start);
			const after = composerDraft.text.slice(atQuery.end);
			composerDraft.text = before + after;
		}
	}

	// Navigate to parent session on ESC — works regardless of focus
	$effect(() => {
		function handleGlobalEsc(e: KeyboardEvent) {
			if (
				e.key === "Escape" &&
				!composerDraft.text.trim() &&
				!commandMenuVisible &&
				!fileMenuVisible &&
				subagentBackBarRef
			) {
				const handled = subagentBackBarRef.triggerNavigateBack();
				if (handled) {
					e.preventDefault();
				}
			}
		}
		document.addEventListener("keydown", handleGlobalEsc);
		return () => document.removeEventListener("keydown", handleGlobalEsc);
	});
</script>

{#snippet settingsStatus()}
	<div data-testid="composer-settings-pending" role="status" class="flex items-center gap-2 px-1.5 text-xs text-text-dimmer font-sans whitespace-nowrap">
		<span class="loading-dots" aria-hidden="true"><span></span><span></span><span></span></span>
		{offline && discoveryState.modelsLoaded ? "Reconnecting to daemon" : "Connecting"}
	</div>
{/snippet}

{#snippet questionDock(request: QuestionRequest)}
	<QuestionDock {request} more={dock.length - 1} asker={dockAsker} error={answerError?.key === answerKey(request) ? answerError.message : null} overEdit={Boolean(edit)} onsend={(sending, fallback) => reportAnswer(answerKey(request), sending, fallback)} />
{/snippet}

<!-- File Menu (above input when "@" is typed) -->
{#if fileMenuVisible}
	<div id="file-menu-wrap" class="relative w-full max-w-[760px] mx-auto px-4">
		<FileMenu
			bind:this={fileMenuRef}
			bind:activeIndex={fileMenuActiveIndex}
			listboxId={fileListboxId}
			query={fileQuery}
			visible={fileMenuVisible}
			entries={filteredFiles.entries}
			dividerAt={filteredFiles.dividerAt}
			onSelect={handleFileSelect}
			onClose={handleFileMenuClose}
			loading={fileTreeState.loading}
		/>
	</div>
{/if}

<!-- While the textarea is focused the keyboard covers the home indicator, but iOS
     keeps env(safe-area-inset-bottom) at full size, leaving a dead gap above the
     keyboard. Drop the inset then. Restore it only once the keyboard has slid away:
     tapping a composer button blurs the textarea on mousedown, and restoring the
     inset at once lifts the button out from under the finger before the click.
     Only the phone layout clears the inset. Wide layouts keep desktop's 22px, as
     the session list does: on the unfolded Duo, 34px of inset lifted the composer
     56px off the bottom edge. -->
<div
	id="input-area"
	bind:this={inputAreaEl}
	use:dismiss={{ onDismiss: () => openControls(false), outsidePress: true, enabled: controlsOpen && !controlMenuOpen }}
	data-compact={sessionViewState.compact}
	class="shrink-0 px-[32px] pt-[8px] transition-[padding-bottom] duration-0 delay-250 has-[textarea:focus]:delay-0 pb-[22px] max-md:px-[12px] max-md:pt-[6px] max-md:pb-[calc(env(safe-area-inset-bottom,0px)+8px)] max-md:has-[textarea:focus]:pb-[8px]"
>
	<div id="input-wrapper" bind:this={composerWrapperEl} bind:clientWidth={sessionViewState.composerWidth} class="max-w-[760px] mx-auto relative">
		<!-- The compact command panel stays within the composer's phone gutters. -->
		{#if commandMenuVisible}
			<div id="command-menu-wrap" class="relative w-full">
				<CommandMenu
					bind:this={commandMenuRef}
					bind:activeIndex={commandMenuActiveIndex}
					listboxId={commandListboxId}
					query={commandQuery}
					visible={commandMenuVisible}
					commands={[...menuCommands]}
					contextPercent={currentChat().contextPercent}
					trigger={commandMatch?.trigger ?? "/"}
					onSelect={handleCommandSelect}
					onClose={handleCommandClose}
				/>
			</div>
		{/if}
		<!-- Subagent context bar (above input area) -->
		<SubagentBackBar bind:this={subagentBackBarRef} />
		{#if readOnlySubagent}
			<p data-testid="subagent-readonly-notice" class="px-[6px] pt-2 text-[11px] text-text-muted">{composerPresentation?.subagentNotice}</p>
		{:else if edit}
			{#if docked}{@render questionDock(docked)}{/if}
			<EditComposer move={edit} enterSends={!isMobile()} joined={docked !== undefined} />
		{:else}

		{#if !sessionState.currentId && routeSessionId === null && sessionViewState.compact}
			<div class="pb-1.5"><NewSessionContext bind:worktree={draftWorktree} bind:newWorktree={draftNewWorktree} bind:worktreeBase={draftWorktreeBase} bind:worktreeFromOrigin={draftWorktreeFromOrigin} bind:modeChosen={draftModeChosen} sessionModeDefault={draftSessionMode} focusComposer={() => textareaEl?.focus()} /></div>
		{/if}

		{#if isGoalCommand}
			<ComposerStrip tone="goal" data-testid="composer-goal-hint" class="flex items-center gap-[8px]">
				<Icon name="target" size={16} class="shrink-0 text-status-goal" />
				<div class="min-w-0 flex-1">{composerPresentation?.label ?? "The agent"} keeps working until this is true, and checks after each turn.
					<small class="block text-[12px] text-text-muted">{#if goalFacts?.goal?.judgeModel}{getModelDisplayName(goalFacts.goal.judgeModel)} judges · {/if}Esc to cancel</small>
				</div>
			</ComposerStrip>
		{/if}

		{#if goalFacts?.turnFinishing && sessionState.currentId}
			{@const sessionId = sessionState.currentId}
			<!-- 12A: applied while the turn still runs; the note goes when the turn ends. -->
			<ComposerStrip tone="goal" data-testid="composer-goal-finishing" class="flex items-center gap-[8px]">
				<Icon name={goalFacts.goal ? "pause" : "target"} size={16} class="shrink-0 text-status-goal" />
				<span data-testid="composer-goal-finishing-text" class="min-w-0 flex-1">{goalFacts.goal ? "Goal paused" : "Goal cleared"}. Codex is finishing its current turn.</span>
				<Button variant="secondary" size="composer-chip" onclick={() => void stop(sessionId)}>Stop</Button>
			</ComposerStrip>
		{:else if goalPhase?.tag === "Pending" && goalPhaseAction && sessionState.currentId}
			{@const sessionId = sessionState.currentId}
			{@const clearing = goalPhaseAction.kind === "clear"}
			{@const verb = { set: ["Setting", "Goal"], clear: ["Clearing", "Clear"], pause: ["Pausing", "Pause"], resume: ["Resuming", "Resume"] }[goalPhaseAction.kind]}
			<ComposerStrip tone="goal" data-testid="composer-goal-pending" data-send={goalPhase.send} class="flex items-center gap-[8px]">
				{#if goalPhase.send === "Sent"}<ConduitMark size={13} variant="running" tone="goal" />{:else}<Icon name="target" size={16} class="shrink-0 text-status-goal" />{/if}
				<span data-testid="composer-goal-pending-text" class="min-w-0 flex-1">{goalPhase.send === "Sent" ? `${verb[0]} goal…` : goalPhase.send === "Queued" ? `${clearing ? "Clearing" : "Setting the goal"} after this turn (queued by Claude)` : `${verb[1]} not confirmed`}</span>
				{#if goalPhase.send === "Queued"}
					<!-- 8.6: Stop ends the turn and Claude then runs the clear; Stop itself never clears. -->
					<Button variant="secondary" size="composer-chip" onclick={() => void stop(sessionId)}>Stop</Button>
				{:else if goalPhase.send === "Unconfirmed"}
					<Button variant="secondary" size="composer-chip" onclick={() => void sendGoalAction(sessionId, goalPhaseAction)}>Retry</Button>
				{/if}
			</ComposerStrip>
		{:else if goalPhase?.tag === "Confirmed" && goalPhaseAction && sessionState.currentId && goalFailureKey !== dismissedGoalFailure}
			{@const sessionId = sessionState.currentId}
			<ComposerStrip tone="risk" data-testid="composer-goal-pending" class="flex items-center gap-[8px]">
				<Icon name="circle-alert" size={16} class="shrink-0 text-error" />
				<span data-testid="composer-goal-pending-text" class="min-w-0 flex-1">{`Couldn't ${goalPhaseAction.kind} the goal`}</span>
				<Button variant="secondary" size="composer-chip" onclick={() => void sendGoalAction(sessionId, goalPhaseAction)}>Retry</Button>
				<Button variant="ghost" size="composer-icon" iconOnly icon="x" iconSize={14} ariaLabel="Dismiss" onclick={() => { dismissedGoalFailure = goalFailureKey; }} />
			</ComposerStrip>
		{/if}

		{#if goal.phase === "met" && goalFacts && !isGoalMetDismissed(goalFacts)}
			<ComposerStrip tone="success" data-testid="composer-goal-met" class="flex items-center gap-[8px]">
				<Icon name="circle-check" size={16} class="shrink-0 text-status-green" />
				<div class="min-w-0 flex-1"><b class="font-semibold text-text">Goal met</b> · {goalFacts.endedGoal?.condition ?? goalFacts.endedGoal?.lastReason ?? ""}
					<small class="block text-[12px] text-text-muted">Checked {goalFacts.endedAt === undefined ? "just now" : new Date(goalFacts.endedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}{goalFacts.endedGoal?.turnCount ? ` · ${plural(goalFacts.endedGoal.turnCount, "turn")}` : ""}{goal.subtitle.slice("Goal met".length)}</small>
				</div>
				<Button variant="secondary" size="composer-chip" data-testid="composer-goal-met-details" onclick={() => { goalDetails.open = true; }}>Details</Button>
				<Button variant="ghost" size="composer-icon" iconOnly icon="x" iconSize={14} ariaLabel="Dismiss" onclick={() => { if (goalFacts) dismissGoalMet(goalFacts); }} />
			</ComposerStrip>
		{:else if showClearedGoal && !clearedGoalDismissed}
			<ComposerStrip data-testid="composer-goal-cleared" class="flex items-center gap-[8px]">
				<Icon name="target" size={16} class="shrink-0" />
				<span class="min-w-0 flex-1">Goal cleared</span>
				<Button variant="secondary" size="composer-chip" disabled={!goalFacts?.endedGoal} onclick={undoGoalClear}>Undo</Button>
				<Button variant="ghost" size="composer-icon" iconOnly icon="x" iconSize={14} ariaLabel="Dismiss goal cleared" onclick={dismissClearedGoal} />
			</ComposerStrip>
		{/if}

		<UsageWarningStrip session={currentSession} projectSlug={composerProjectSlug} />

		{#if resumePlan !== "current"}
			<ComposerStrip tone={resumePlan === "refused" ? "risk" : "neutral"} data-testid="composer-resume-plan" data-plan={resumePlan} class="flex items-center gap-[8px]">
				<Icon name={resumePlan === "refused" ? "triangle-alert" : "git-branch"} size={16} class="shrink-0" />
				<span class="min-w-0 flex-1"><b class="font-semibold text-text">Next message:</b> {composerPresentation?.label ?? "The agent"} {resumeCopy[resumePlan]}</span>
			</ComposerStrip>
		{/if}

		{#if contextWarning && !compacting && !contextDismissed}
			<ComposerStrip tone="ask" data-testid="composer-context-warning" class="flex items-center gap-[8px]">
				<Icon name="gauge" size={16} class="shrink-0 text-status-ask" />
				<span class="min-w-0 flex-1"><b class="font-semibold text-text">Context {Math.round(currentChat().contextPercent)}% full.</b> Compact soon to keep replies sharp.</span>
				<Button variant="ask" size="composer-chip" data-testid="composer-context-compact" onclick={() => sendMessage("/compact")}>Compact</Button>
				<Button variant="ghost" size="composer-icon" iconOnly icon="x" iconSize={14} ariaLabel="Dismiss context warning" onclick={dismissContextWarning} />
			</ComposerStrip>
		{/if}

		{#if !currentChat().transcript?.pending.length && currentSession?.limitRecovery && !currentSession.limitRecovery.switched}
			<UsageLimitStrip limitRecovery={currentSession.limitRecovery} sessionId={currentSession.id} projectSlug={currentSession.projectSlug} />
		{/if}

		<PendingInputTray
			inputs={currentChat().transcript?.pending ?? []}
			paused={currentChat().transcript?.paused ?? false}
			{sendsAt}
			limitRecovery={currentSession?.limitRecovery ?? undefined}
			sessionId={currentSession?.id}
			projectSlug={currentSession?.projectSlug}
			{steer}
			onEdit={addToDraft}
			onSteerRefused={(reason) => { if (sessionState.currentId) steerRefusal = { sessionId: sessionState.currentId, reason }; }}
		/>

		{#if visibleRefusal}
			<ComposerStrip tone="ask" data-testid="composer-steer-refused" role="status" class="flex items-center gap-[8px]">
				<Icon name="info" size={14} class="shrink-0 text-status-amber" />
				<span class="flex-1 min-w-0"><b class="font-semibold text-status-amber">Not steered.</b> {STEER_REFUSALS[visibleRefusal.reason]}</span>
				<Button variant="ghost" size="content" tone="muted" hoverFill="none" iconOnly icon="x" iconSize={12} ariaLabel="Dismiss" class="size-5 shrink-0" onclick={() => { steerRefusal = null; dismissedRefusal = turnControl.refusal; }} />
			</ComposerStrip>
		{/if}

		{#if sessionState.currentId === null && draftId && launchErrors.get(draftId)}
			<ComposerStrip tone="risk" role="alert" data-testid="composer-launch-error" class="flex items-center gap-[8px]">
				<Icon name="circle-alert" size={16} class="shrink-0 text-error" />
				<span class="min-w-0 flex-1 [overflow-wrap:anywhere]"><b class="font-semibold text-error">Not started.</b> {launchErrors.get(draftId)}</span>
			</ComposerStrip>
		{/if}

		{#if attachmentError}
			<ComposerStrip tone="risk" role="alert" data-testid="attachment-error">
				<div class="flex items-start gap-2">
					<Icon name="file" size={14} class="shrink-0 text-error" />
					<span class="min-w-0 flex-1 whitespace-pre-line break-words">{attachmentError}</span>
					<Button variant="ghost" size="content" tone="muted" iconOnly icon="x" iconSize={12} ariaLabel="Dismiss attachment error" class="size-5 shrink-0" onclick={() => { attachmentError = ""; }} />
				</div>
			</ComposerStrip>
		{/if}
		{#if answering}
			{@render questionDock(answering)}
			{#key answerKey(answering)}
				<AnswerComposer request={answering} parked={composerDraft.text.trim() !== "" || draftAttachments.length > 0} enterSends={!isMobile()} onsend={(sending, fallback) => reportAnswer(answerKey(answering), sending, fallback)} onmessage={answering.sessionId === sessionState.currentId ? (text) => sendMessage(text) : undefined} />
			{/key}
		{:else}
		{#if docked}{@render questionDock(docked)}{/if}
		<ComposerFrame id="input-row" compact={sessionViewState.compact} words={composerControls === "words"} goal={goal.border} joined={docked !== undefined}>
			{#if shownDraftAttachments.length > 0}
				<PastePreview images={shownDraftAttachments} projectSlug={composerProjectSlug} onRemove={removeDraftAttachment} onRetry={(id) => composerDraft.retryAttachment(id)} />
			{/if}
			<TwoRowComposerLayout id="input-bottom" data-testid="composer-layout" data-collapsed={collapsedRow ? "" : undefined} onfocusin={(e) => {
				// A closing sheet hands focus back to its opener, which the fold has hidden, so Expand takes it.
				if (collapsedRow && e.target instanceof Element && e.target.closest('[data-slot="controls"], #attach-btn') && !e.target.closest("dialog")) inputAreaEl?.querySelector<HTMLElement>("#composer-expand")?.focus({ preventScroll: true });
			}} data-phone-icons={composerControls === "icons" && sessionViewState.composerTier === "phone" ? "" : undefined} splitFooter={composerControls === "icons" && !singleIconRow} singleRow={composerControls === "words" || singleIconRow}>
				{#snippet field()}
					<!-- Textarea row.
					     The composer grows with its text and then scrolls, and both of those
					     are CSS here rather than JS: the mirror sizes the row, this container
					     caps and scrolls it, and the textarea is stretched over the mirror at
					     the full content height so it never scrolls on its own. One scroll
					     position for the whole composer means the caret cannot end up on a
					     different line from the text it sits in. The one JS piece is
					     revealCaret(), for edits the browser reveals before the row grows.
					     `scrollbar-gutter: stable` keeps a scrollbar appearing from narrowing
					     the textarea but not the mirror, which would wrap them differently. -->
					<div class="max-h-[var(--composer-field-max,120px)] overflow-y-auto [scrollbar-gutter:stable] max-md:[scrollbar-width:none]" bind:this={fieldScroller}>
						<!-- Past HIGHLIGHT_MAX_CHARS the mirror renders nothing, so it can no
						     longer size the row: pin the row to the cap and let the textarea
						     scroll itself. Safe only because the mirror is blank in that mode,
						     so there is still just one scroll position in play. -->
						<div class="relative {plainText ? 'h-[120px]' : ''}" style:min-height="max(24px, var(--composer-placeholder-height, 0px))">
							<SkillHighlightBackdrop
								text={plainText ? "" : composerDraft.text}
								onremove={referenceEditor.remove}
								commandNames={commandNameSet}
								builtinNames={builtinNameSet}
								dimmed={composing || plainText}
							/>
							<!--
								`chrome="bare"` + `size="content"`: the affordance is
								`#input-row` above, which owns the border and the focus ring,
								so the field itself paints nothing and sizes itself. Dropped
								from the class list: `bg-transparent` and `border-none`, both
								of which Tailwind v4's preflight already does on a textarea
								and which only squatted on their utility group.
								`outline-none` is load-bearing and now comes from `bare`.

								The textarea paints the visible text, always. The caret is
								placed from the textarea's own layout, so only glyphs from that
								same layout can be guaranteed to sit under it: iOS lays out
								text the backdrop never sees (inline predictions, marked text),
								and any such disagreement used to show up as caret drift. The
								backdrop only paints decorations behind these glyphs; if it
								ever wraps differently, a pill shifts, never the caret.
							-->
							<Textarea
								id="input"
								aria-label="Message"
								aria-autocomplete="list"
								aria-haspopup="listbox"
								aria-controls={activeListboxId}
								aria-activedescendant={activeOptionId}
								chrome="bare"
								size="content"
								{placeholder}
								autocomplete="off"
								enterkeyhint={isMobile() ? "enter" : "send"}
								class="composer-text-metrics absolute inset-0 z-10 text-text caret-[var(--color-text)] resize-none placeholder:text-text-dimmer {plainText
									? 'overflow-y-auto'
									: 'overflow-hidden'}"
								bind:value={() => referenceView.text, referenceEditor.input}
								bind:element={textareaEl}
								onbeforeinput={referenceEditor.beforeInput}
								onselect={referenceEditor.select}
								onfocus={() => {
									composerFocused = true;
									requestSessionPreWarm(sessionState.currentId);
								}}
								onblur={() => { composerFocused = false; }}
								onkeydown={handleKeydown}
								onkeyup={handleKeyup}
								onpaste={handlePaste}
								onclick={handleClick}
								oncompositionstart={handleCompositionStart}
								oncompositionend={handleCompositionEnd}
							/>
							<div class="sr-only" role="status" data-testid="composer-menu-status">
								{listboxStatusText}
							</div>
						</div>
					</div>

					{#if referenceView.references.length}
						<div data-testid="surfacing-ref-preview">
							<Disclosure look="preview" density="tight" expanded={previewOpen} onToggle={() => (previewOpen = !previewOpen)}>What {composerPresentation?.label ?? "the agent"} receives</Disclosure>
							{#if previewOpen && preview !== undefined}
								{@const lines = preview.split("\n")}
								<!-- Reference lines lead, one each; their `Re …:` prefix is bold. -->
								<pre class="mx-[12px] mb-[8px] whitespace-pre-wrap break-words font-mono text-[12.5px] leading-[1.6] text-text-secondary">{#each lines as line, index (index)}{#if index < referenceView.references.length}<b class="font-semibold text-text">{line.slice(0, line.indexOf(': "') + 1)}</b>{line.slice(line.indexOf(': "') + 1)}{:else}{line}{/if}{index < lines.length - 1 ? "\n" : ""}{/each}</pre>
							{/if}
						</div>
					{/if}

					<!-- Model drift notice: own row, so it never crowds the controls below -->
					{#if modelDrift}
						<div
							data-testid="current-model-drift"
							class="mx-1 mb-1 rounded-lg border border-warning/30 bg-warning-bg px-2 py-1 text-[11px] leading-[1.3] font-medium text-warning"
						>
							⚠ Running {getModelDisplayName(modelDrift.actualModel)} — you selected {getModelDisplayName(modelDrift.requestedModel)}
						</div>
					{/if}

				{/snippet}
				{#snippet leading()}
					<div
						id="input-bottom-left"
						class="flex items-center gap-1 min-w-0"
					>
						{#if collapsedRow}
							<Button variant="ghost" size="composer-icon" tone="secondary" hoverFill="surface" touchTarget id="composer-expand" type="button" ariaLabel="Show controls" onclick={() => openControls(true)}>
								{#if modelTarget.pick.driver}
									<HarnessLogo driver={modelTarget.pick.driver} instanceId={modelTarget.pick.account} size={26} />
									<span class="expand-badge" aria-hidden="true"><Icon name="plus" size={9} /></span>
								{:else}<Icon name="plus" size={16} />{/if}
							</Button>
						{/if}
						<!-- Attach button + menu -->
						<AttachMenu bind:open={attachMenuOpen} onCamera={handleAttachCamera} onPhotos={handleAttachPhotos} onFiles={handleAttachFiles} onSetGoal={() => handleAttachSetGoal()} />
					</div>
				{/snippet}
				{#snippet controls()}
					{#if composerControls === "icons" && settingsPending}
						{@render settingsStatus()}
					{:else if composerControls === "icons"}
						<div
							in:fade={{ duration: 180 }}
							id="input-bottom-right"
							data-testid="composer-icons-left"
							class="flex w-full items-center min-w-0 gap-[2px]"
						>
							<!-- Harness instance + model picker -->
							<InstanceModelPicker />

							<!-- Approvals (permission mode) selector -->
							<PermissionModeSelector />
							<span class="grow"></span>
							{#if !settingsPending && currentSession && composerDirectory}
								{@const session = currentSession}
								{#key session.id}
									<GitIdentity
										presentation="control"
										compact={sessionViewState.composerTier === "phone"}
									/>
								{/key}
							{/if}
						</div>
					{/if}
				{/snippet}
				{#snippet send()}
					{#snippet sendAtLabel()}
						{#if !sessionViewState.compact}<span data-testid="composer-send-at-label">Send at {sendAtTime}</span>{/if}
					{/snippet}
					<!-- Send / Stop buttons. While working, send only shows once there is
					     something to steer with; otherwise stop stands alone. -->
					{#if !working || canSend}
					{#if hasSendMenu}
					<ComposerSendGroup>
						<Button
							variant="ghost"
							size="content"
							tone="inherit"
							hoverFill="none"
							disabledStyle="undimmed"
							icon={sendMode === "switch" ? "arrow-up" : "clock"}
							iconSize={13}
							id="send"
							data-goal={isGoalCommand ? "true" : "false"}
							data-send-mode={sendMode}
							type="button"
							class="send-btn h-full gap-[6px] px-[12px] text-[13px] font-semibold touch-manipulation"
							disabled={!canSend || switchingAccount}
							title={sendButtonTitle}
							ariaLabel={sendButtonLabel}
							onclick={handleSendClick}
						>
							{#if sendMode === "switch" && switchTarget}
								{#if !sessionViewState.compact}<span data-testid="composer-send-switch-prefix">Send on</span>{/if}
								<HarnessLogo driver={getInstanceById(switchTarget.id)?.driver ?? composerTraits?.usageHarness ?? "claude"} instanceId={switchTarget.id} size={15} data-testid="account-logo" />
								<span data-testid="composer-send-switch-label">{switchTarget.name}</span>
							{:else}
								{@render sendAtLabel()}
							{/if}
						</Button>
						<Menu
							bind:open={sendMenuOpen}
							onopenchange={(open) => {
								if (open) void claudeAccounts.readUsage();
							}}
							presentation={sessionViewState.compact ? "sheet" : "popover"}
							side="top"
							align="end"
							ariaLabel="Send options"
							class={sessionViewState.compact ? "px-[14px]" : "w-[250px] p-[5px]"}
							data-testid="composer-send-menu"
						>
							{#snippet trigger({ props })}
								<Button {...props} variant="ghost" size="content" tone="inherit" hoverFill="none" iconOnly icon="chevron-down" iconSize={11} ariaLabel="Send options" data-testid="composer-send-menu-trigger" disabled={switchingAccount} class="h-full shrink-0 touch-manipulation" />
							{/snippet}
							<MenuItem density="compact" data-testid="composer-send-menu-reset" data-selected={sendMode === "at-reset" ? "true" : undefined} disabled={switchingAccount} class="rounded-[7px] {sendMode === 'at-reset' ? 'bg-border-chip' : ''}" onselect={() => { if (accountId) composerDraft.sendPick = { mode: "at-reset", accountId }; }}>
								<Icon name="clock" size={13} class="shrink-0 text-status-red" />
								<span class="flex-1">Send at {sendAtTime}</span>
								<span class="font-mono text-[10.5px] text-text-dimmer">{claudeAccounts.nameOf(accountId)}</span>
							</MenuItem>
							{#each sendAccounts as option (option.id)}
								<MenuItem density="compact" data-testid="composer-send-menu-account" data-account={option.id} data-selected={sendMode === "switch" && switchTarget?.id === option.id ? "true" : undefined} disabled={switchingAccount} class="rounded-[7px] {sendMode === 'switch' && switchTarget?.id === option.id ? 'bg-border-chip' : ''}" onselect={() => { composerDraft.sendPick = { mode: "switch", accountId: option.id }; }}>
									<HarnessLogo driver={getInstanceById(option.id)?.driver ?? composerTraits?.usageHarness ?? "claude"} instanceId={option.id} size={15} aligned data-testid="account-logo" />
									<span class="min-w-0 flex-1 truncate">Send now on {option.name}</span>
									<span class="font-mono text-[10.5px] text-text-dimmer">{#if option.usageUnknown}usage unknown{:else if option.fullest}{composerTraits?.usageHarness === "codex" ? option.fullest.label ?? "usage" : option.fullest.kind === "five_hour" ? "5h" : "wk"} {Math.round(option.fullest.utilization)}%{/if}</span>
								</MenuItem>
							{/each}
							<div data-testid="composer-send-menu-note" class="mt-[3px] border-t border-border px-[6px] pt-[5px] pb-[3px] font-mono text-[10.5px] text-text-dimmer whitespace-normal">Another account takes over the session, as Switch account does.</div>
						</Menu>
					</ComposerSendGroup>
					{:else}
					{#if sendMode === "at-reset" && sessionViewState.compact}
						<Button variant="inverse" size="composer-action" iconOnly icon="clock" iconSize={16} id="send" data-goal={isGoalCommand ? "true" : "false"} data-send-mode={sendMode} disabled={!canSend} title={sendButtonTitle} ariaLabel={sendButtonLabel} onclick={handleSendClick} touchTarget class="send-btn" />
					{:else if sendMode === "at-reset"}
						<Button variant="inverse" size="composer-action" icon="clock" iconSize={16} id="send" data-goal={isGoalCommand ? "true" : "false"} data-send-mode={sendMode} disabled={!canSend} title={sendButtonTitle} ariaLabel={sendButtonLabel} onclick={handleSendClick} touchTarget class="send-btn">
							{@render sendAtLabel()}
						</Button>
					{:else if isGoalCommand && sessionViewState.pose === "duo-folded-portrait"}
						<Button variant="goal" size="composer-action" iconOnly icon="target" iconSize={16} id="send" data-goal="true" data-send-mode={sendMode} disabled={!canSend} title={sendButtonTitle} ariaLabel="Set goal" onclick={handleSendClick} touchTarget class="send-btn" />
					{:else if isGoalCommand}
						<Button variant="goal" size="composer-action" icon="target" iconSize={16} id="send" data-goal="true" data-send-mode={sendMode} disabled={!canSend} title={sendButtonTitle} ariaLabel="Set goal" onclick={handleSendClick} touchTarget class="send-btn">Set goal</Button>
					{:else}
						<Button variant="inverse" size="composer-action" iconOnly icon="arrow-up" iconSize={17} id="send" data-goal="false" data-send-mode={sendMode} disabled={!canSend} title={sendButtonTitle} ariaLabel={sendButtonLabel} onclick={handleSendClick} touchTarget class="send-btn" />
					{/if}
					{/if}
					{/if}
					{#if working}
						<Button variant="inverse" size="composer-action" id="stop" title={steerPending ? "Stop generating · A pending steer still runs" : "Stop generating"} ariaLabel="Stop generating" onclick={handleStopClick} touchTarget class="ml-[3px]">
							<i data-testid="stop-square" class="block size-[10px] rounded-[2px] bg-current"></i>
						</Button>
					{/if}
				{/snippet}
			</TwoRowComposerLayout>
		</ComposerFrame>
		{#if (duoComposer || inlineComposer) && currentChat().contextPercent > 0}
			<!-- Amber from 80% always: the hairline is a meter, not the configurable warning. -->
			<div data-testid="context-hairline" data-warning={currentChat().contextPercent >= 80 ? "true" : undefined} class="context-hairline">
				<span><i style:width="{Math.min(100, currentChat().contextPercent)}%"></i></span>
				<b>{Math.round(currentChat().contextPercent)}% context</b>
			</div>
		{/if}
		{#if composerControls === "words"}
			<div
				data-testid="composer-words-row"
				class="flex items-center justify-between gap-[12px] px-[14px] pt-[9px] text-[12px] text-text-dimmer whitespace-nowrap"
			>
				{#if settingsPending}
					{@render settingsStatus()}
				{:else}
				<div in:fade={{ duration: 180 }} data-testid="composer-words-left" class="inline-flex min-w-0 items-center gap-[5px]" class:flex-1={sessionViewState.composerTier === "phone"}>
					<InstanceModelPicker variant="words">
						{#snippet phoneMode()}<PermissionModeSelector variant="summary" />{/snippet}
					</InstanceModelPicker>
					{#if sessionViewState.composerTier !== "phone" && (composerTraits?.composerModeControl ?? "permission-mode") === "permission-mode"}
						<span aria-hidden="true" class="text-text-dimmer">·</span>
						<PermissionModeSelector variant="words" />
					{/if}
				</div>
				{#if !sessionViewState.compact || (currentSession && composerDirectory)}<div in:fade={{ duration: 180 }} data-testid="composer-words-right" class="inline-flex {sessionViewState.composerTier === 'phone' ? 'min-w-[66px]' : 'min-w-[56px]'} flex-[0_1000000_auto] items-center justify-end gap-[5px]">
					{#if currentSession}
						{@const session = currentSession}
						{#if composerDirectory}
							{#key session.id}
								<GitIdentity
									presentation="word"
									compact={sessionViewState.composerTier === "phone"}
								/>
							{/key}
						{/if}
						{#if sessionViewState.composerTier !== "phone" && currentChat().contextPercent > 0}
							{#if composerDirectory}<span aria-hidden="true" class="text-text-dimmer">·</span>{/if}
							<span data-testid="composer-word-context-usage" data-warning={contextWarning ? "true" : undefined} class:text-status-amber={contextWarning} class="shrink-0">{Math.round(currentChat().contextPercent)}%</span>
						{/if}
					{/if}
				</div>{/if}
				{/if}
			</div>
		{/if}
		{#if nextTurnChanged}
			<p data-testid="composer-next-turn-note" class="px-[16px] pt-[8px] text-[12px] text-text-dimmer">Model and mode changes apply from the <span class="font-medium text-text-secondary">next turn</span>.</p>
		{/if}
		{#if composerNotice}
			<p data-testid="composer-provider-notice" class="px-[6px] pt-2 text-[11px] text-text-muted">{composerNotice}</p>
		{/if}
		{#if !sessionState.currentId && routeSessionId === null && !sessionViewState.compact}
			<div class="pt-2"><NewSessionContext bind:worktree={draftWorktree} bind:newWorktree={draftNewWorktree} bind:worktreeBase={draftWorktreeBase} bind:worktreeFromOrigin={draftWorktreeFromOrigin} bind:modeChosen={draftModeChosen} sessionModeDefault={draftSessionMode} focusComposer={() => textareaEl?.focus()} /></div>
		{/if}
		{/if}
		{/if}
	</div>
	<FilePicker bind:this={cameraPicker} accept="image/*" capture="environment" onpick={processSelectedFiles} />
	<FilePicker bind:this={photosPicker} accept="image/*" multiple onpick={processSelectedFiles} />
	<FilePicker bind:this={filesPicker} multiple onpick={processSelectedFiles} />
</div>

<style>
	#input-area[data-compact="true"] { padding: 0 12px calc(env(safe-area-inset-bottom, 0px) + 8px); }
	#input-area[data-compact="true"]:has(:global(textarea:focus)) { padding-bottom: 8px; }
	/* The folded Duo's context reading: a hairline under the field, 8pt above the home indicator. */
	.context-hairline { position: absolute; top: calc(100% + 6px); inset-inline: 12px; height: 12px; display: flex; align-items: center; gap: 8px; pointer-events: none; color: var(--color-text-secondary); }
	.context-hairline[data-warning] { color: var(--color-status-amber); }
	.context-hairline > span { position: relative; flex: 1; height: 2px; border-radius: 2px; overflow: hidden; background: var(--color-border); }
	.context-hairline i { position: absolute; inset-block: 0; left: 0; border-radius: 2px; background: currentColor; }
	.expand-badge { position: absolute; top: -1px; right: -1px; width: 13px; height: 13px; border-radius: 50%; display: grid; place-items: center; background: var(--color-text); color: var(--color-bg-surface); box-shadow: 0 0 0 2px var(--color-bg-surface); }
	.context-hairline b { font-size: 11px; line-height: 1; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
</style>
