<!--
  The session's one list of background tasks, nested tasks indented under the
  agent that started them. The pull-down and the desktop task drawer both show
  it. A task with a Child Session opens it. Optional stop buttons are separate
  from navigation; a stopped task stays, reading stopping, until its run ends.
  An agent its caller waits on has none, since its turn's Stop ends it, and a
  task still being checked may be gone already.
-->
<script lang="ts">
	import type { RootTaskRun } from "../../../contracts/root-tasks.js";
	import { runKey } from "../../../root-tasks.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import { nestTasks, openTask, taskAge, taskChildSession } from "./background-tasks.svelte.js";
	import { clock } from "../../stores/clock.svelte.js";
	import { taskKind } from "../../utils/task-kinds.js";

	let { tasks, selected, onstop }: { tasks: readonly RootTaskRun[]; selected?: string | undefined; onstop?: ((taskId: string) => void) | undefined } = $props();

	const rowClass = "grid min-w-0 flex-1 grid-cols-[16px_minmax(0,1fr)_auto_12px] items-center gap-2 py-1.5 text-left";
</script>

<ul data-testid="background-tasks-list" class="m-0 mt-2 list-none p-0">
	{#each nestTasks(tasks) as { task, depth } (runKey(task.key))}
		{@const taskId = task.key.taskId}
		{@const sessionId = taskChildSession(task)}
		{@const stopping = task.state === "stopping"}
		<!-- A nested task indents under the agent that started it, on a tool-blue rule. -->
		<li data-testid="background-task" data-depth={depth} aria-current={taskId === selected ? "true" : undefined} style:margin-left={depth ? `${depth * 18}px` : undefined} class="flex items-center gap-2 border-t border-border-subtle text-text {depth ? 'border-l-2 border-l-tool/35 pl-2' : ''} {taskId === selected ? 'bg-tool/10' : ''} {task.checking ? 'opacity-50 grayscale' : ''}">
			{#snippet row()}
				<Icon name={taskKind(task).icon} size={14} class="text-tool" />
				<span class="flex min-w-0 flex-col">
					<span data-testid="background-task-description" class="truncate">{task.description}</span>
					<small class="flex min-w-0 items-center gap-1 text-[11px] text-text-muted">
						<span data-testid="background-task-kind" class="shrink-0">{taskKind(task).label}</span>
						{#if stopping}
							<span aria-hidden="true" class="shrink-0">·</span>
							<span data-testid="background-task-stopping" class="shrink-0">stopping</span>
						{/if}
						{#if task.detail}
							<span aria-hidden="true" class="shrink-0">·</span>
							<span data-testid="background-task-detail" title={task.detail} class="min-w-0 truncate {task.taskType === 'local_bash' ? 'font-mono' : ''}">{task.detail}</span>
						{/if}
					</small>
				</span>
				<span data-testid="background-task-age" class="text-[11px] text-text-muted">{taskAge(task.openedAt, clock.now)}</span>
			{/snippet}
			{#if sessionId}
				<Button variant="ghost" size="content" layout="flow" tone="inherit" hoverFill="overlay" data-testid="background-task-open" class="{rowClass} rounded-[6px]" ariaLabel="Open {task.description}" onclick={() => openTask({ id: taskId, sessionId, description: task.description })}>
					{@render row()}
					<Icon name="arrow-right" size={12} class="text-text-dimmer" />
				</Button>
			{:else}
				<div class={rowClass}>{@render row()}</div>
			{/if}
			{#if onstop && (stopping || (task.backgrounded && !task.checking))}
				<Button variant="secondary" size="content" tone="inherit" icon="square" iconSize={9} iconOnly loading={stopping} class="h-7 w-7 shrink-0 rounded-[8px] text-status-red" data-testid="background-task-stop" ariaLabel="{stopping ? 'Stopping' : 'Stop'} background task {task.description}" onclick={() => onstop?.(taskId)} />
			{/if}
		</li>
	{/each}
</ul>
