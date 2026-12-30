<!-- One step in the expanded log: icon · verb · subject · how long it took.      -->
<!-- Click to see foreground output or open a background agent's task.            -->
<script lang="ts">
	import ConduitMark from "../ui/ConduitMark.svelte";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import {
		type ActivityPart,
		firstLine,
		isHandBack,
		fmtDuration,
		plural,
		thinkingVerb,
		toolCommand,
		toolPageId,
		skillName,
		toolSubject,
		toolTags,
		toolVerb,
	} from "../../utils/turns.js";
	import { isSubagentToolName, subagentSessionId } from "../../utils/subagent-tools.js";
	import { clock } from "../../stores/clock.svelte.js";
	import { getDescendantSessionIds, permissionsState } from "../../stores/permissions.svelte.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { getProviderDriver } from "../../../contracts/provider-instance.js";
	import { selection } from "../../stores/selection.svelte.js";
	import { openTask } from "../session/background-tasks.svelte.js";
	import { ENDED_BY_LABEL, elapsed, launchMeta, launchStatus, launchUsage, NO_TASKS, type TurnTasks } from "../../utils/turn-tasks.js";
	import { activeTasks } from "../../../root-tasks.js";
	import { partStyle, segmentAppearance } from "./activity-style.js";
	import { ensureCanonical } from "../../utils/tool-summarizers/ensure-canonical.js";
	import SkillDoc from "./SkillDoc.svelte";
	import CompactionRule from "./CompactionRule.svelte";
	import ToolFullDetail from "./ToolFullDetail.svelte";
	import ToolItem from "./ToolItem.svelte";
	import ShellToolDetail from "./ShellToolDetail.svelte";
	import TextButton from "../ui/TextButton.svelte";
	import ToolDiff from "../diff/ToolDiff.svelte";
	import PreviewToolDetail, { previewChips } from "./PreviewToolDetail.svelte";
	import type { PagePreview } from "../../stores/chat.svelte.js";

	let {
		part,
		tasks = NO_TASKS,
		duration,
		messageNumber,
		messageCategory,
		onmessage,
		onhandback,
		live = false,
		sessionId,
		turnLive = false,
		onturndiff,
		preview,
		project,
	}: {
		part: ActivityPart;
		onhandback?: (() => void) | undefined;
		/** The turn's tasks, read once by the turn card so every row shares one snapshot. */
		tasks?: TurnTasks;
		duration?: number | undefined;
		messageNumber?: number | undefined;
		messageCategory?: { glyph: string; colour: string | undefined } | undefined;
		onmessage?: (() => void) | undefined;
		live?: boolean;
		/** Lets a file-writing step open its own diff. */
		sessionId?: string | undefined;
		/** The step's turn is still running, so its run capture has not settled. */
		turnLive?: boolean;
		/** Opens the turn's diff; a shell step has no diff of its own. */
		onturndiff?: (() => void) | undefined;
		/** An html_preview step's stored preview, which its chips and detail read. */
		preview?: PagePreview | undefined;
		project?: string | undefined;
	} = $props();

	let expanded = $state(false);
	let diffOpen = $state(false);

	// A step that launched or resumed a task shows that run's description and
	// state, not the call's own. A shell the agent waits on is no task.
	const launch = $derived(part.type === "tool" ? tasks.byCall.get(part.id) : undefined);
	// A background task's row opens the task; every other row expands to its call.
	const expands = $derived(!launch?.backgrounded);
	const style = $derived(partStyle(part));
	const iconTone = $derived(segmentAppearance(part, live, launch?.state).tone);
	const iconColor = $derived(iconTone === "fail" ? "text-seg-fail" : iconTone === "live" ? "text-accent" : style.text);
	const meta = $derived(duration === undefined ? "" : fmtDuration(duration));
	const chips = $derived(preview ? previewChips(preview) : []);
	const nestedRunning = $derived(launch ? activeTasks(launch.nested).length : 0);
	const launchTime = $derived(launch && elapsed(launch, clock.now));
	const launchTone = $derived(
		launch?.state.kind === "running"
			? "text-success"
			: launch?.state.kind === "finished"
				? { completed: "text-success", failed: "text-error", interrupted: "text-warning" }[launch.state.outcome]
				: "text-text-dimmer", // paused
	);
	const childSession = $derived(
		launch?.childSessionId ?? (part.type === "tool" && isSubagentToolName(part.name) ? subagentSessionId(part) : null),
	);
	// The subagent's child session and its descendants, whose asks hold this step.
	const childFamily = $derived(childSession ? getDescendantSessionIds(childSession).add(childSession) : undefined);
	// A running step counts on the server's clock from its row's start. It reads
	// quiet after a minute with no progress, only where its provider streams
	// output: otherwise quiet would just repeat its time. A subagent's own
	// progress is pings, so it reads quiet from its family's newest step's
	// progress, once the server has named one. A step held on a pending
	// permission ask waits on the user, not its output, so it reads waiting; so
	// does a subagent whose child session, or any of its descendants, is held.
	// (A question is a hand-back row, drawn by ToolItem, not here.)
	const runningClock = $derived.by(() => {
		if (part.type !== "tool" || !expands || part.createdAt === undefined) return undefined;
		if (launch ? launch.state.kind !== "running" : part.status !== "running") return undefined;
		const now = clock.now;
		const quietSince = isSubagentToolName(part.name)
			? part.latestStep && part.progressAt
			: getProviderDriver(getSessionDriver(sessionId ?? ""))?.toolOutput === "streams"
				? (part.progressAt ?? part.createdAt)
				: undefined;
		const quiet = quietSince === undefined ? 0 : Math.floor((now - quietSince) / 60_000);
		// It ticks in whole seconds, so a step just started reads 0s, not 0ms.
		const seconds = (since: number) => (now - since < 1000 ? "0s" : fmtDuration(now - since));
		const step = part.latestStep;
		return {
			elapsed: seconds(launch?.timing.startedAt ?? part.createdAt),
			waiting: permissionsState.pendingPermissions.some(
				(ask) => ask.toolUseId === part.id || childFamily?.has(ask.sessionId) === true,
			),
			quietMinutes: quiet >= 1 ? quiet : undefined,
			step: step && { label: `${toolVerb(step, "present")} ${toolSubject(step)}`.trim(), age: seconds(step.createdAt ?? now) },
		};
	});

	function openChildSession(description: string) {
		if (!childSession) return;
		if (!launch?.backgrounded) return selection.open(childSession);
		openTask({ id: launch.taskId, sessionId: childSession, description }, launch.stepRef);
	}

	/** An html_render row links to its page's card in the same turn. */
	function showPage(row: EventTarget | null, pageId: string) {
		if (!(row instanceof Element)) return;
		row.closest("[data-turn-item]")?.querySelector(`[data-page-card="${pageId}"]`)?.scrollIntoView({ block: "start" });
	}

	function hasRowSelection(event: MouseEvent) {
		const selection = window.getSelection();
		const row = event.currentTarget;
		if (!selection || selection.isCollapsed || !(row instanceof Node)) return false;
		for (let index = 0; index < selection.rangeCount; index++) {
			if (selection.getRangeAt(index).intersectsNode(row)) return true;
		}
		return false;
	}

</script>

{#if part.type === "tool" && isHandBack(part)}
	<div data-part={part.uuid}><ToolItem message={part} presentation="log" onopen={onhandback} /></div>
{:else if part.type === "tool"}
	{@const stopped = part.status === "stopped"}
	<!-- Ended with no outcome of its own: what ended it is all there is to say. -->
	{@const endedLabel = part.endedBy && part.status === "ended" ? ENDED_BY_LABEL[part.endedBy] : undefined}
	{@const running = launch ? launch.state.kind === "running" : part.status === "running"}
	{@const failed = part.status === "error"}
	{@const movedToBackground = part.metadata?.['movedToBackground'] === true}
	{@const isSkill = part.name === "Skill"}
	{@const verb = isSkill ? "Skill" : movedToBackground ? "Moved to background" : running && expands ? "Running" : toolVerb(part, running ? "present" : "past")}
	{@const command = toolCommand(part)}
	{@const subject = launch ? launch.title : part.name === "Skill" ? skillName(part) : toolSubject(part)}
	<!-- A titled preview keeps its width in view: the same page previewed at two widths differs only there. -->
	{@const widthSuffix = part.name === "html_preview" ? subject.match(/ · \d+ px$/)?.[0] : undefined}
	<!-- A row that names its subagent's newest step below does not name it twice. -->
	{@const step = runningClock?.step ? undefined : launch?.step}
	{@const tag = toolTags(part)[0]}
	{@const pageId = toolPageId(part)}
	{@const hasLiveOutput = typeof part.metadata?.['output'] === "string"}
	{@const cursorDetail = typeof part.metadata?.['cursorToolType'] === "string" && (part.fileChanges?.length || part.metadata['plan'] || part.metadata['computerUse'] || part.metadata['media'] || part.metadata['output'] !== undefined || ensureCanonical(part.name, part.input).tool === "Unknown")}
	<!-- A compact row is still this tool's rendering, so it answers to the same
	     .tool-item / data-tool-status hooks the expanded card used to. -->
	<div
		class="tool-item relative"
		data-part={part.uuid}
		data-tool-id={part.id}
		data-tool-status={part.status}
		data-tool-ended-by={part.endedBy}
		data-launch-state={launch?.state.kind === "finished" ? launch.state.outcome : launch?.state.kind}
	>
		<div class="flex items-center gap-[6px]">
			<Button
				variant="ghost" size="transcript" layout="flow" tone="inherit" hoverFill="activity" disabledStyle="undimmed"
				class={launch ? "@container" : ""}
				disabled={!expands && !childSession}
				aria-expanded={!expands || pageId ? undefined : expanded}
				ariaLabel={launch
					? [
							`${verb} ${subject}`,
							launchStatus(launch.state),
							step,
							launchTime === undefined ? undefined : fmtDuration(launchTime),
							nestedRunning > 0 ? `${plural(nestedRunning, "nested task")} running` : undefined,
						]
							.filter(Boolean)
							.join(", ")
					: `${verb} ${subject}${pageId ? ", go to the page" : ""}${chips.map(({ text }) => `, ${text}`).join("")}${stopped ? ", stopped" : endedLabel ? `, ${endedLabel.toLowerCase()}` : ""}`}
				onclick={(event) => {
					if (hasRowSelection(event)) return;
					if (!expands) return openChildSession(subject);
					if (pageId) return showPage(event.currentTarget, pageId);
					expanded = !expanded;
				}}
			>
				<span class="shrink-0 {iconColor}">
					<Icon name={style.icon} size={14} />
				</span>
				<span class="tool-name shrink-0 font-normal text-text-muted">
					{verb}
				</span>
				{#if tag}
					<!-- Which kind of subagent ran. Worth its own slot: two Task rows
					     differ by this far more than by their descriptions. It truncates
					     so a narrow row's status never spills over the open-task link. -->
					<Badge variant="tag" size="sm" wrap class="min-w-0 font-mono"><span class="truncate">{tag}</span></Badge>
				{/if}
				{#if pageId}
					<span class="tool-desc flex min-w-0 items-center gap-[4px] text-sm font-medium text-accent">
						<span class="truncate">{subject}</span><Icon name="arrow-down" size={12} />
					</span>
				{:else}
					<span class="tool-desc {step ? 'min-w-0 max-w-[50%]' : 'flex-1 min-w-0'} {widthSuffix ? 'flex' : 'truncate'} font-mono text-mono-code {isSkill ? style.text : 'text-text-dimmer'}">
						{#if widthSuffix}<span class="truncate">{subject.slice(0, -widthSuffix.length)}</span><span class="shrink-0 whitespace-pre">{widthSuffix}</span>{:else}{subject}{/if}
					</span>
				{/if}
				{#if typeof part.metadata?.['cursorToolType'] === "string" && part.metadata['truncated'] === true}<span class="shrink-0 text-text-muted">Truncated</span>{/if}
				{#if chips.length > 0}
					<span class="flex shrink-0 gap-[4px]">{#each chips as chip (chip.text)}<Badge variant={chip.variant} size="status">{chip.text}</Badge>{/each}</span>
				{/if}
				{#if launch}
					<!-- One line per task: what it is doing now, how long, and what it
					     used. The outcome's colour carries failed vs stopped too. -->
					{#if step}
						<span class="launch-step flex-1 min-w-0 truncate text-text-dimmer">· {step}</span>
					{/if}
					{#if nestedRunning > 0}
						<Badge variant="tag" size="sm" class="launch-nested shrink-0 font-mono">+{plural(nestedRunning, "task")}</Badge>
					{/if}
				{/if}
				{#if runningClock}
					<!-- The time and quiet time never wrap: the subject truncates first. -->
					<span class="ml-auto flex shrink-0 items-center gap-[6px] whitespace-nowrap font-mono text-mono-time text-text-dimmer">
						<time class="activity-time">{runningClock.elapsed}</time>
						{#if launch && launchStatus(launch.state) === "stopping"}
							<span>·</span><span class="tool-stopping">stopping</span>
						{:else if runningClock.waiting}
							<span>·</span><span class="tool-waiting">waiting</span>
						{:else if runningClock.quietMinutes !== undefined && runningClock.quietMinutes >= 60}
							<Badge variant="warning" size="xs" shape="pill" class="tool-quiet font-mono">quiet {runningClock.quietMinutes}m</Badge>
						{:else if runningClock.quietMinutes !== undefined}
							<span>·</span><span class="tool-quiet">quiet {runningClock.quietMinutes}m</span>
						{/if}
					</span>
				{:else if launch}
					{@const lead = launchMeta(launch, clock.now, expands ? duration : undefined)}
					{@const usage = launchUsage(launch)}
					<!-- Status and time stay whole; a narrow row drops the usage. -->
					<span class="launch-meta ml-auto shrink-0 whitespace-nowrap font-mono text-mono-time"><span class="{launchTone} {launchTone === 'text-text-dimmer' ? 'activity-time' : ''}">{lead}</span>{#if usage}<span class="text-text-dimmer @max-[480px]:hidden">{lead ? " · " : ""}{usage}</span>{/if}</span>
				{:else if !running && meta}<time class="activity-time ml-auto shrink-0 font-mono text-mono-time text-text-dimmer">{meta}</time>{/if}
				{#if launch?.state.kind === "finished"}
					<!-- Its meta already names the end; the icon only marks it. -->
					<span class="shrink-0 {launchTone} [&_.lucide]:w-3 [&_.lucide]:h-3" aria-hidden="true">
						<Icon name={{ completed: "circle-check", failed: "circle-x", interrupted: "circle-stop" }[launch.state.outcome]} size={12} />
					</span>
				{:else if running}
					<span class="running-block shrink-0" role="img" aria-label="Running"></span>
				{:else if failed && !launch}
					<span class="shrink-0 text-error [&_.lucide]:w-3 [&_.lucide]:h-3">
						<Icon name="circle-alert" size={12} />
					</span>
				{:else if (stopped || endedLabel) && !launch}
					<!-- Stopped, or ended before it finished: neutral, as t3code shows an
					     interrupted tool, not failed (82tn.45). -->
					<span class="tool-ended shrink-0 inline-flex items-center gap-[4px] text-text-dimmer [&_.lucide]:w-3 [&_.lucide]:h-3"><Icon name="circle-stop" size={12} />{endedLabel ?? "Stopped"}</span>
				{/if}
			</Button>
			{#if childSession}
				<!-- Foreground rows expand; their arrow opens the child session.
				     Background rows and arrows both open the task. -->
				<Button
					variant="ghost" size="content" tone="muted" hoverFill="surface"
					class="subagent-link min-w-[44px] min-h-[44px] md:min-w-[28px] md:min-h-[28px] shrink-0 self-center"
					title="Open subagent session"
					ariaLabel="Open subagent session"
					onclick={() => openChildSession(subject)}
				>
					<Icon name="arrow-right" size={14} />
				</Button>
			{/if}
		</div>
		{#if childSession && (typeof part.metadata?.['subagentModel'] === "string" || typeof part.metadata?.['subagentMode'] === "string")}
			<div class="subagent-details ml-[22px] mr-[4px] pb-[3px] text-[12px] text-text-muted break-words">
				{[part.metadata?.['subagentModel'], part.metadata?.['subagentMode']].filter((value) => typeof value === "string").join(" · ")}
			</div>
		{/if}
		{#if runningClock?.step}
			<!-- A subagent's newest step anywhere below it, and how long ago it began. -->
			<div class="subagent-step ml-[22px] mr-[4px] pb-[3px] flex min-w-0 items-center gap-[6px] text-[12px] text-text-muted">
				<span class="truncate">{runningClock.step.label}</span> <span class="shrink-0">·</span> <span class="shrink-0 font-mono text-mono-time text-text-dimmer">{runningClock.step.age} ago</span>
			</div>
		{/if}
		{#if expands && expanded && isSkill}
			<div class="ml-[22px] mr-[4px] my-[4px]"><SkillDoc name={subject} /></div>
		{:else if expands && expanded && preview && project !== undefined}
			<PreviewToolDetail {preview} {project} />
		{:else if expands && expanded && (part.result || command || hasLiveOutput || cursorDetail)}
			<ToolFullDetail message={part} showExitCode={ensureCanonical(part.name, part.input).tool !== "Bash"} class="ml-[22px] mr-[4px] mb-[4px]">
				{#snippet children(tool)}
					{@const fullCommand = toolCommand(tool)}
					{#if ensureCanonical(tool.name, tool.input).tool === "Bash"}
						<ShellToolDetail {tool} command={fullCommand ?? ""} />
					{:else}
					<div
						class="tool-result my-[4px] py-[8px] px-[10px] font-mono text-mono-xs leading-[1.6] whitespace-pre-wrap break-all bg-code-bg rounded-[6px] max-h-[300px] overflow-y-auto {tool.status === 'error' ? 'text-error' : 'text-text-secondary'}"
					>{#if fullCommand}<span class="text-text-muted">$ {fullCommand}</span>{#if tool.result}{"\n\n"}{/if}{/if}{tool.result ?? ""}</div>
					{/if}
				{/snippet}
			</ToolFullDetail>
		{/if}
		{#if expands && expanded && sessionId}
			{#if ensureCanonical(part.name, part.input).tool === "Bash"}
				{#if onturndiff}
					<div class="ml-[22px] mr-[4px] mb-[4px]"><TextButton data-testid="tool-turn-diff" class="text-[11.5px]" onclick={onturndiff}>Turn diff</TextButton></div>
				{/if}
			{:else if part.fileChanges?.length}
				<div class="ml-[22px] mr-[4px] mb-[4px]">
					<TextButton data-testid="tool-diff-toggle" aria-expanded={diffOpen} class="text-[11.5px]" onclick={() => (diffOpen = !diffOpen)}>Diff</TextButton>
					<!-- A new view once the run settles, so its capture can check a Write. -->
					{#if diffOpen}{#key turnLive}<ToolDiff {sessionId} toolId={part.id} />{/key}{/if}
				</div>
			{/if}
		{/if}
	</div>
{:else if part.type === "thinking"}
	<div class="thinking-block thinking-item" class:done={part.done} data-part={part.uuid}>
		<Button variant="ghost" size="transcript" layout="flow" tone="inherit" hoverFill="activity" aria-expanded={expanded} onclick={(event) => { if (!hasRowSelection(event)) expanded = !expanded; }}>
			<span class="shrink-0 {style.text}">
				<Icon name={style.icon} size={14} />
			</span>
			<span class="thinking-label shrink-0 font-medium text-text-secondary">{part.done ? "Thought" : thinkingVerb(part)}</span>
			<span class="flex-1 truncate text-text-dimmer italic">{firstLine(part.text, 80)}</span>
			{#if meta}<span class="activity-time thinking-duration shrink-0 font-mono text-mono-time text-text-dimmer">{meta}</span>{/if}
			{#if !part.done}<ConduitMark size={16} variant="running" />{/if}
		</Button>
		{#if expanded && part.text}
			<div
				class="ml-[22px] mr-[4px] my-[4px] py-[8px] px-[10px] font-mono text-mono-xs leading-[1.6] whitespace-pre-wrap break-words text-text-secondary bg-code-bg border border-border-subtle rounded-[6px] max-h-[300px] overflow-y-auto"
			>{part.text}</div>
		{/if}
	</div>
{:else if part.type === "system"}
	<CompactionRule {part} />
{:else}
	<div data-part={part.uuid} data-message-number={messageNumber}>
		<Button variant="ghost" size="transcript" layout="flow" tone="inherit" hoverFill="activity" aria-expanded={onmessage ? undefined : expanded} onclick={(event) => { if (hasRowSelection(event)) return; if (onmessage) onmessage(); else expanded = !expanded; }}>
			{#if messageNumber !== undefined}<span class="flex shrink-0 gap-[8px] font-mono text-mono-xs {style.text}" style:color={messageCategory?.colour}>{#if messageCategory}<span class="w-[14px] text-center" aria-hidden="true">{messageCategory.glyph}</span>{" "}{/if}#{messageNumber}</span>
			{:else}<span class="shrink-0 {style.text}"><Icon name={style.icon} size={14} /></span>{/if}
			<span class="flex-1 truncate italic text-text-secondary">{firstLine(part.rawText, 120)}</span>
			{#if meta}<span class="activity-time shrink-0 font-mono text-mono-time text-text-dimmer">{meta}</span>{/if}
		</Button>
		{#if expanded}
			<div class="ml-[22px] mr-[4px] my-[4px] md-content text-[13px] leading-[1.6] italic text-text-secondary">{@html part.html}</div>
		{/if}
	</div>
{/if}

<style>
	.running-block { width:9px; height:9px; background:repeating-linear-gradient(90deg,var(--color-accent) 0 1.5px,transparent 1.5px 2.5px); animation:running-pulse .6s steps(2) infinite; }
	@keyframes running-pulse { 50% { opacity:.35; } }
</style>
