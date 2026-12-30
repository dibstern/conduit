<!--
  A turn's Tasks tab: the tasks it launched that have not finished, grouped by kind; the finished ones wait behind a toggle. The
  arrow opens a task. Stop ends the task and the tasks it started; the row
  reads stopping until the run ends. Tapping a row opens it in
  place, one at a time: its usage, prompt, what it is doing now and the tasks
  it started, each with its own Stop.
-->
<script lang="ts">
	import { clock } from "../../stores/clock.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { landTurnTarget, type PendingReveal } from "../../stores/turn-panel.svelte.js";
	import { runKey } from "../../../root-tasks.js";
	import { TASK_GROUP_LOOKS, taskKind } from "../../utils/task-kinds.js";
	import { elapsed, launchMeta, launchStatus, type TurnTask, type TurnTasks } from "../../utils/turn-tasks.js";
	import { fmtDuration, fmtTokens } from "../../utils/turns.js";
	import { openTask, stopBackgroundTasks } from "../session/background-tasks.svelte.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import TaskPrompt from "./TaskPrompt.svelte";

	let { tasks, sessionId, canStop, finished, onfinished, opened, onopen, pending, onland, onreveal }: {
		tasks: TurnTasks;
		sessionId: string | undefined;
		canStop: boolean;
		/** Whether Finished is open; the Turn panel keeps it with the pick. */
		finished: boolean;
		onfinished: (open: boolean) => void;
		/** The open row's id, its run's key; the Turn panel keeps it with the pick too. */
		opened: string | null;
		onopen: (id: string | null) => void;
		/** A reveal of one of the turn's tasks lands on its row, as a step's lands on its log row. */
		pending: PendingReveal | null;
		onland: (seq: number) => void;
		onreveal: (node: HTMLElement) => void;
	} = $props();

	const OUTCOME_TONE = { completed: "text-success", failed: "text-error", interrupted: "text-warning" };

	// An open row stays in view when its task finishes, so Finished shows with
	// it, and closing that row keeps Finished open rather than hiding the list.
	const openFinished = $derived(tasks.finished.some((task) => task.id === opened));
	const showFinished = $derived(finished || openFinished);

	/** What the second line leads with: the agent's type, or the kind. */
	const kindText = (task: TurnTask) =>
		task.kind.group === "subagent" && task.detail ? `${task.detail} agent` : task.kind.label;

	/** An open row's usage facts, the ones known. The SDK gives no subagent model. */
	const usage = (task: TurnTask, time: number | undefined) =>
		([
			["time", time === undefined ? "" : fmtDuration(time)],
			["tool calls", task.toolCalls === undefined ? "" : String(task.toolCalls)],
			["tokens", task.tokens === undefined ? "" : fmtTokens(task.tokens)],
		] as const).filter(([, value]) => value);

	const open = (task: TurnTask) => {
		const childSessionId = task.childSessionId;
		if (!childSessionId) return;
		// On phones, Back returns to this row: the task names it, the step finds its turn.
		// Kept open, the row stays mounted under Finished if the task ends meanwhile.
		if (sessionViewState.compact) onopen(task.id);
		openTask({ id: task.taskId, sessionId: childSessionId, description: task.title }, task.stepRef && { ...task.stepRef, task: task.id });
	};
</script>

{#snippet row(task: TurnTask)}
	{@const isOpen = opened === task.id}
	{@const ended = task.state.kind === "finished"}
	{@const paused = task.state.kind === "paused"}
	{@const status = launchStatus(task.state)}
	{@const time = elapsed(task, clock.now)}
	{@const stopping = status === "stopping"}
	{@const stoppable = canStop && (paused || stopping || (task.state.kind === "running" && task.backgrounded))}
	{@const stopLabel = stopping ? `Stopping ${task.title}, ${kindText(task)}` : `Stop ${task.title}, ${kindText(task)}, ${status}`}
	<li data-testid="turn-task" data-state={task.state.kind} data-open={isOpen} style:--hue={task.kind.hue} tabindex="-1" use:landTurnTarget={{ pending, target: { kind: "task", id: task.id }, ack: onland, scroll: onreveal }} class="focus:bg-selection focus:outline-none {isOpen ? 'my-[2px] overflow-hidden rounded-[10px] border border-[color-mix(in_srgb,var(--hue)_50%,transparent)]' : 'rounded-[8px]'} {ended ? 'text-text-secondary' : ''}">
		<div class="grid items-center gap-[10px] px-[10px] {isOpen ? 'grid-cols-[16px_minmax(0,1fr)] bg-[color-mix(in_srgb,var(--hue)_9%,transparent)]' : ended ? 'grid-cols-[16px_minmax(0,1fr)_22px]' : 'grid-cols-[16px_minmax(0,1fr)_auto]'}">
			{#if task.state.kind === "finished"}
				<span class={OUTCOME_TONE[task.state.outcome]}><Icon name={TASK_GROUP_LOOKS[task.kind.group].icon.icon} size={12} /></span>
			{:else}
				<i role="img" aria-label={status} class="mx-auto size-[7px] rounded-full bg-current {paused ? 'text-text-dimmer' : 'task-pulse text-accent'}"></i>
			{/if}
			<Button variant="ghost" size="content" layout="flow" tone="inherit" hoverFill="none" class="grid w-full min-w-0 items-center gap-[10px] text-left {ended ? 'min-h-[30px]' : 'min-h-[34px]'} {ended ? (isOpen ? 'grid-cols-[minmax(0,1fr)_auto_13px]' : 'grid-cols-[minmax(0,1fr)_auto]') : isOpen ? 'grid-cols-[minmax(0,1fr)_50px_13px]' : 'grid-cols-[minmax(0,1fr)_50px]'}" data-testid="turn-task-toggle" aria-expanded={isOpen} onclick={() => { if (isOpen && ended) onfinished(true); onopen(isOpen ? null : task.id); }}>
				{#if ended}
					<span data-testid="turn-task-title" class="truncate">{task.title}</span>
					<span data-testid="turn-task-time" class="font-mono text-[11px] text-text-dimmer">{launchMeta(task, clock.now)}</span>
				{:else}
					<span class="flex min-w-0 flex-col gap-px py-[5px]">
						<span data-testid="turn-task-title" class="truncate">{task.title}</span>
						<span data-testid="turn-task-detail" class="truncate text-[11.5px] text-text-dimmer">
							<b class="font-medium" style:color={task.kind.hue}>{kindText(task)}</b>
							{#if task.kind.group === "shell" && task.detail}<code class="font-mono text-[11px] text-text-muted">{task.detail}</code>
							{:else if task.kind.group === "workflow" && task.detail}{task.detail}{/if}
							{#if stopping || paused}· {status}{:else if task.step}· {task.step}{/if}
						</span>
					</span>
					<span data-testid="turn-task-time" class="text-right font-mono text-[11px] text-text-dimmer">{time === undefined ? "" : fmtDuration(time)}</span>
				{/if}
				{#if isOpen}<span class="text-text-dimmer"><Icon name="chevron-down" size={13} /></span>{/if}
			</Button>
			{#if !isOpen}
				<span class="flex items-center gap-[4px]">
					{#if task.childSessionId}
						<Button variant="ghost" size="content" tone="inherit" icon="arrow-right" iconSize={12} iconOnly touchTarget class="size-[22px] rounded-full bg-accent/14 text-accent" data-testid="turn-task-open" ariaLabel="Open {task.title}, {kindText(task)}, {status}" onclick={() => open(task)} />
					{/if}
					{#if stoppable}
						<Button variant="ghost" size="content" tone="inherit" icon="square" iconSize={9} iconOnly touchTarget loading={stopping} class="size-[22px] rounded-full bg-chip text-status-red" data-testid="turn-task-stop" ariaLabel={stopLabel} onclick={() => { void stopBackgroundTasks(sessionId ?? null, task.taskId); }} />
					{/if}
				</span>
			{/if}
		</div>
		{#if isOpen}
			{@const facts = usage(task, time)}
			{@const now = task.step !== undefined || task.nested.length > 0}
			<div data-testid="turn-task-body" class="grid gap-x-[20px] pt-[6px] pr-[12px] pb-[12px] pl-[36px] text-text {now ? 'grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] @max-[480px]:grid-cols-1' : ''}">
				<div class="min-w-0">
					{#if facts.length > 0}
						<dl class="mt-[4px] mb-[8px] flex flex-wrap gap-[18px]">
							{#each facts as [label, value] (label)}
								<div class="flex flex-col gap-px"><dt class="font-mono text-[10px] text-text-dimmer">{label}</dt><dd class="font-mono text-[12px] font-medium">{value}</dd></div>
							{/each}
						</dl>
					{/if}
					<!-- No shell output reaches the browser, so a shell's open row shows its whole command. -->
					{#if task.kind.group === "shell" && task.detail}<code data-testid="turn-task-command" class="mb-[8px] block font-mono text-[11.5px] break-all text-text-muted">{task.detail}</code>{/if}
					{#if task.prompt}<TaskPrompt prompt={task.prompt} hue={task.kind.hue} />{/if}
					{#if task.childSessionId || stoppable}
						<div class="mt-[10px] flex items-center gap-[8px]">
							{#if task.childSessionId}
								<Button variant="primary" size="content" class="h-[24px] gap-[5px] rounded-full pr-[9px] pl-[10px] text-[12px] font-medium" data-testid="turn-task-open" ariaLabel="Open {task.title}, {kindText(task)}, {status}" onclick={() => open(task)}>Open session<Icon name="arrow-right" size={12} /></Button>
							{/if}
							{#if stoppable}
								<Button variant="ghost" size="content" tone="inherit" icon="square" iconSize={9} loading={stopping} class="h-[24px] gap-[5px] rounded-full bg-chip px-[10px] text-[12px] font-medium text-status-red" data-testid="turn-task-stop" ariaLabel={stopLabel} onclick={() => { void stopBackgroundTasks(sessionId ?? null, task.taskId); }}>Stop</Button>
							{/if}
						</div>
					{/if}
				</div>
				{#if now}
					<div class="min-w-0">
						{#if task.step}
							<div class="mt-[8px] mb-[3px] font-mono text-[10.5px] text-text-dimmer">Now</div>
							<div class="flex h-[23px] items-center gap-[7px] text-[12px]"><i class="size-[7px] shrink-0 rounded-full bg-current task-pulse text-accent"></i><span class="truncate">{task.step}</span></div>
						{/if}
						{#if task.nested.length > 0}
							<div class="mt-[8px] mb-[3px] font-mono text-[10.5px] text-text-dimmer">Started</div>
							<ul class="m-0 list-none p-0">
								{#each task.nested as nested (runKey(nested.key))}
									{@const kind = taskKind(nested)}
									{@const nestedStopping = nested.state === "stopping"}
									<li data-testid="turn-task-nested" class="flex h-[26px] min-w-0 items-center gap-[7px] text-[12px]">
										<span class="flex shrink-0" style:color={kind.hue}><Icon name={kind.icon} size={12} /></span>
										<span data-testid="turn-task-nested-title" class="truncate">{nested.description}</span>
										{#if nested.detail}<code class="shrink-3 truncate font-mono text-[11px] text-text-muted">{nested.detail}</code>{/if}
										{#if nestedStopping || nested.paused}<span class="shrink-0 text-text-dimmer">{nestedStopping ? "stopping" : "paused"}</span>{/if}
										{#if canStop}
											<Button variant="ghost" size="content" tone="inherit" icon="square" iconSize={9} iconOnly touchTarget loading={nestedStopping} class="ml-auto size-[22px] shrink-0 rounded-full bg-chip text-status-red" data-testid="turn-task-nested-stop" ariaLabel={nestedStopping ? `Stopping ${nested.description}, ${kind.label}` : `Stop ${nested.description}, ${kind.label}`} onclick={() => { void stopBackgroundTasks(sessionId ?? null, nested.key.taskId); }} />
										{/if}
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				{/if}
			</div>
		{/if}
	</li>
{/snippet}

<div role="region" aria-label="Turn tasks" data-testid="turn-tasks" class="@container border-t border-border px-[12px] py-[8px] text-[12.5px] text-text">
	{#each tasks.groups.filter((group) => group.tasks.length > 0) as group (group.kind)}
		{@const paused = group.tasks.filter((task) => task.state.kind === "paused").length}
		<section data-testid="turn-tasks-group" data-kind={group.kind}>
			<h3 class="flex items-center gap-[7px] px-[6px] pt-[10px] pb-[5px] text-[12px] font-semibold">
				<span style:color={TASK_GROUP_LOOKS[group.kind].icon.hue}><Icon name={TASK_GROUP_LOOKS[group.kind].icon.icon} size={14} /></span>
				{TASK_GROUP_LOOKS[group.kind].name}
				<span class="font-mono text-[11px] font-normal text-text-dimmer">{[group.running && `${group.running} running`, paused && `${paused} paused`].filter(Boolean).join(" · ")}</span>
			</h3>
			<ul class="m-0 list-none p-0">
				{#each group.tasks as task (task.id)}{@render row(task)}{/each}
			</ul>
		</section>
	{/each}
	{#if tasks.finished.length > 0}
		<Button variant="ghost" size="content" tone="inherit" class="mt-[4px] h-[28px] gap-[6px] px-[6px] text-[12px] text-text-dimmer" data-testid="turn-tasks-finished" aria-expanded={showFinished} onclick={() => { onfinished(!showFinished); if (openFinished) onopen(null); }}>
			<Icon name={showFinished ? "chevron-down" : "chevron-right"} size={12} />Finished ({tasks.finished.length})
		</Button>
		{#if showFinished}
			<ul class="m-0 list-none p-0">
				{#each tasks.finished as task (task.id)}{@render row(task)}{/each}
			</ul>
		{/if}
	{/if}
</div>
