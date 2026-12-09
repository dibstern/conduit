<!--
  A turn's Tasks tab: the tasks it launched that still run, or that the server
  is re-checking, grouped by kind; the finished ones wait behind a toggle. The
  arrow opens a task. Stop ends the task and the tasks it started; the row
  stays until the provider's next snapshot drops it.
-->
<script lang="ts">
	import { clock } from "../../stores/clock.svelte.js";
	import { taskKind } from "../../utils/task-kinds.js";
	import { elapsed, launchMeta, launchStatus, type TurnTask, type TurnTasks } from "../../utils/turn-tasks.js";
	import { fmtDuration } from "../../utils/turns.js";
	import { openTask, stopBackgroundTasks, stoppingTasks } from "../session/background-tasks.svelte.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	let { tasks, sessionId, canStop, finished, onfinished }: {
		tasks: TurnTasks;
		sessionId: string | undefined;
		canStop: boolean;
		/** Whether Finished is open; the Turn panel keeps it with the pick. */
		finished: boolean;
		onfinished: (open: boolean) => void;
	} = $props();

	const GROUPS = {
		subagent: { name: "Subagents", icon: taskKind({ type: "local_agent" }) },
		shell: { name: "Shells", icon: taskKind({ type: "local_bash" }) },
		workflow: { name: "Workflows", icon: taskKind({ type: "local_workflow" }) },
		other: { name: "Other", icon: taskKind({}) },
	};
	const OUTCOME_TONE = { completed: "text-success", failed: "text-error", stopped: "text-warning" };

	/** What the second line leads with: the agent's type, or the kind. */
	const kindText = (task: TurnTask) =>
		task.kind.group === "subagent" && task.detail ? `${task.detail} agent` : task.kind.label;
</script>

<div role="region" aria-label="Turn tasks" data-testid="turn-tasks" class="border-t border-border px-[12px] py-[8px] text-[12.5px] text-text">
	{#each tasks.groups as group (group.kind)}
		{@const running = group.tasks.filter((task) => task.state.kind !== "unknown").length}
		{@const checks = group.tasks.length - running}
		<section data-testid="turn-tasks-group" data-kind={group.kind}>
			<h3 class="flex items-center gap-[7px] px-[6px] pt-[10px] pb-[5px] text-[12px] font-semibold">
				<span style:color={GROUPS[group.kind].icon.hue}><Icon name={GROUPS[group.kind].icon.icon} size={14} /></span>
				{GROUPS[group.kind].name}
				<span class="font-mono text-[11px] font-normal text-text-dimmer">{[running ? `${running} running` : "", checks ? `${checks} checking` : ""].filter(Boolean).join(" · ")}</span>
			</h3>
			<ul class="m-0 list-none p-0">
				{#each group.tasks as task (task.id)}
					{@const checking = task.state.kind === "unknown"}
					{@const status = launchStatus(task.state)}
					{@const time = checking ? undefined : elapsed(task, clock.now)}
					{@const stopping = stoppingTasks.has(task.id)}
					<li data-testid="turn-task" data-state={task.state.kind} class="grid min-h-[34px] grid-cols-[16px_minmax(0,1fr)_50px_auto] items-center gap-[10px] rounded-[8px] px-[10px] {checking ? 'opacity-50 grayscale' : ''}">
						<i role="img" aria-label={stopping ? "stopping" : status} class="mx-auto size-[7px] rounded-full bg-current {checking ? 'text-text-dimmer' : 'task-pulse text-accent'}"></i>
						<span class="flex min-w-0 flex-col gap-px py-[5px]">
							<span data-testid="turn-task-title" class="truncate">{task.title}</span>
							<span data-testid="turn-task-detail" class="truncate text-[11.5px] text-text-dimmer">
								<b class="font-medium" style:color={task.kind.hue}>{kindText(task)}</b>
								{#if checking}· checking
								{:else if task.kind.group === "shell" && task.detail}<code class="font-mono text-[11px] text-text-muted">{task.detail}</code>
								{:else if task.kind.group === "workflow" && task.detail}{task.detail}{/if}
								{#if !checking && task.step}· {task.step}{/if}
							</span>
						</span>
						<span data-testid="turn-task-time" class="text-right font-mono text-[11px] text-text-dimmer">{time === undefined ? "" : fmtDuration(time)}</span>
						<span class="flex items-center gap-[4px]">
							{#if task.childSessionId}
								{@const childSessionId = task.childSessionId}
								<Button variant="ghost" size="content" tone="inherit" icon="arrow-right" iconSize={12} iconOnly touchTarget class="size-[22px] rounded-full bg-accent/14 text-accent" data-testid="turn-task-open" ariaLabel="Open {task.title}, {kindText(task)}, {status}" onclick={() => openTask({ id: task.id, sessionId: childSessionId, description: task.title }, task.stepRef)} />
							{/if}
							{#if canStop && task.state.kind === "running"}
								<Button variant="ghost" size="content" tone="inherit" icon="square" iconSize={9} iconOnly touchTarget loading={stopping} class="size-[22px] rounded-full bg-chip text-status-red" data-testid="turn-task-stop" ariaLabel={stopping ? `Stopping ${task.title}, ${kindText(task)}` : `Stop ${task.title}, ${kindText(task)}, ${status}`} onclick={() => { void stopBackgroundTasks(sessionId ?? null, task.id); }} />
							{/if}
						</span>
					</li>
				{/each}
			</ul>
		</section>
	{/each}
	{#if tasks.finished.length > 0}
		<Button variant="ghost" size="content" tone="inherit" class="mt-[4px] h-[28px] gap-[6px] px-[6px] text-[12px] text-text-dimmer" data-testid="turn-tasks-finished" aria-expanded={finished} onclick={() => onfinished(!finished)}>
			<Icon name={finished ? "chevron-down" : "chevron-right"} size={12} />Finished ({tasks.finished.length})
		</Button>
		{#if finished}
			<ul class="m-0 list-none p-0">
				{#each tasks.finished as task (task.id)}
					<li data-testid="turn-task" data-state={task.state.kind} class="grid min-h-[30px] grid-cols-[16px_minmax(0,1fr)_auto_22px] items-center gap-[10px] px-[10px] text-text-secondary">
						<span class={task.state.kind === "finished" ? OUTCOME_TONE[task.state.outcome] : "text-text-dimmer"}><Icon name={GROUPS[task.kind.group].icon.icon} size={12} /></span>
						<span class="truncate">{task.title}</span>
						<span data-testid="turn-task-time" class="font-mono text-[11px] text-text-dimmer">{launchMeta(task, clock.now)}</span>
						{#if task.childSessionId}
							{@const childSessionId = task.childSessionId}
							<Button variant="ghost" size="content" tone="inherit" icon="arrow-right" iconSize={12} iconOnly touchTarget class="size-[22px] rounded-full bg-accent/14 text-accent" data-testid="turn-task-open" ariaLabel="Open {task.title}, {kindText(task)}, {launchStatus(task.state)}" onclick={() => openTask({ id: task.id, sessionId: childSessionId, description: task.title }, task.stepRef)} />
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
</div>
