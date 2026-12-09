<script lang="ts">
	import { clock } from "../../stores/clock.svelte.js";
	import type { LaunchRail, LaunchStep } from "../../utils/launch-rail.js";
	import { fmtDuration } from "../../utils/turns.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	let { rail }: { rail: LaunchRail } = $props();

	const stepsId = $props.id();
	let expanded = $state(false);
	// Only a running step reads the clock, so a settled rail never re-renders on the tick.
	const live = $derived(rail.steps.some((step) => step.status === "running"));
	const now = $derived(live ? clock.now : 0);

	// Settled times keep a decimal so short steps don't all read "0s"; live ones tick in whole seconds.
	function seconds(ms: number, settled: boolean): string {
		const clamped = Math.max(0, ms);
		if (clamped >= 60_000) return fmtDuration(clamped);
		return settled
			? `${(clamped / 1000).toFixed(1)}s`
			: `${Math.floor(clamped / 1000)}s`;
	}

	function elapsed(step: LaunchStep): string | undefined {
		if (step.startedAt === undefined) return undefined;
		if (step.status === "running") return seconds(now - step.startedAt, false);
		return step.endedAt === undefined
			? undefined
			: seconds(step.endedAt - step.startedAt, true);
	}
</script>

<div
	data-testid="launch-rail"
	data-state={rail.done ? "done" : "live"}
	class="max-w-[820px] mx-auto px-[14px] md:px-[32px] mt-[6px] mb-[14px]"
>
	<div class="md:ml-[42px] max-w-[520px]">
		{#if rail.done}
			<Button
				variant="ghost"
				size="content"
				layout="flow"
				tone="inherit"
				hoverFill="surface"
				class="flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg py-1.5 px-2 -mx-2 text-left text-sm text-text-secondary"
				data-testid="launch-rail-summary"
				aria-expanded={expanded}
				aria-controls={stepsId}
				onclick={() => (expanded = !expanded)}
			>
				<Icon
					name={rail.done.setupFailed ? "triangle-alert" : "circle-check"}
					size={15}
					class={rail.done.setupFailed ? "text-warning" : "text-success"}
				/>
				<span class="shrink-0 whitespace-nowrap font-medium text-text">
					{rail.done.setupFailed ? "Worktree ready, setup script failed" : "Worktree ready"}
				</span>
				<!-- The branch takes the free width, less a gap that keeps it off the label, then cuts at the end. -->
				<span class="ml-auto flex min-w-0 items-center gap-1.5 pl-6 text-xs text-text-muted">
					{#if rail.done.branch}
						<Icon name="git-branch" size={12} class="shrink-0" />
						<span class="truncate font-mono" title={rail.done.branch}>{rail.done.branch}</span>
					{/if}
					{#if rail.done.totalMs !== undefined}
						<span class="shrink-0">{rail.done.branch ? "· " : ""}{seconds(rail.done.totalMs, true)}</span>
					{/if}
				</span>
				<Icon
					name="chevron-down"
					size={14}
					class="shrink-0 text-text-muted transition-transform duration-200 {expanded ? 'rotate-180' : ''}"
				/>
			</Button>
		{/if}

		{#if !rail.done || expanded}
			<ol id={stepsId} class="launch-steps" class:mt-3={rail.done}>
				{#each rail.steps as step (step.id)}
					<li
						data-testid="launch-step"
						data-step={step.id}
						data-status={step.status}
						class={step.status}
						style:--p={step.status === "done" || step.status === "none" ? 1 : 0}
					>
						<span class="node" aria-hidden="true">
							{#if step.status === "done"}
								<Icon name="check" size={12} />
							{:else if step.status === "failed"}
								<Icon name="x" size={12} />
							{:else if step.status === "none"}
								<Icon name="minus" size={12} />
							{:else if step.status === "running"}
								<i></i>
							{/if}
						</span>
						<div class="min-w-0">
							<div class="title">{step.title}</div>
							{#if step.caption}
								<div class="caption">{step.caption}</div>
							{/if}
							{#if step.id === "setup" && rail.tail.length > 0}
								<pre
									data-testid="launch-rail-tail"
									class="mt-2 max-h-64 overflow-auto rounded-md bg-code-bg px-3 py-2 font-mono text-mono-xs text-text-secondary">{rail.tail.join("\n")}</pre>
							{/if}
						</div>
						<span class="time">{elapsed(step) ?? ""}</span>
					</li>
				{/each}
			</ol>
		{/if}
	</div>
</div>

<style>
	.launch-steps li {
		position: relative;
		display: grid;
		grid-template-columns: 22px minmax(0, 1fr) auto;
		gap: 0 12px;
		padding-bottom: 16px;
	}
	.launch-steps li:last-child {
		padding-bottom: 0;
	}
	/* The rail under a step: a track, and an accent fill that grows once the step settles. */
	.launch-steps li:not(:last-child)::before,
	.launch-steps li:not(:last-child)::after {
		content: "";
		position: absolute;
		left: 10px;
		top: 25px;
		width: 2px;
		border-radius: 2px;
	}
	.launch-steps li:not(:last-child)::before {
		bottom: 3px;
		background: var(--color-border);
	}
	.launch-steps li:not(:last-child)::after {
		height: calc((100% - 28px) * var(--p));
		background: var(--color-accent);
		transition: height 400ms ease;
	}
	.node {
		position: relative;
		width: 22px;
		height: 22px;
		border-radius: 50%;
		display: grid;
		place-items: center;
		border: 2px solid var(--color-border);
		background: var(--color-bg);
		color: var(--color-bg);
	}
	.done .node {
		background: var(--color-accent);
		border-color: var(--color-accent);
	}
	.failed .node {
		background: var(--color-error);
		border-color: var(--color-error);
	}
	.none .node {
		color: var(--color-text-muted);
	}
	.running .node {
		border-color: var(--color-accent);
	}
	.running .node i {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--color-accent);
	}
	.running .node::after {
		content: "";
		position: absolute;
		inset: -6px;
		border-radius: 50%;
		border: 2px solid var(--color-accent);
		opacity: 0;
		animation: launch-ping 1.4s ease-out infinite;
	}
	@keyframes launch-ping {
		0% {
			transform: scale(0.6);
			opacity: 0.6;
		}
		100% {
			transform: scale(1.15);
			opacity: 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.running .node::after {
			animation: none;
		}
		.launch-steps li::after {
			transition: none;
		}
	}
	.title {
		font-size: 13.5px;
		font-weight: 500;
		line-height: 22px;
		color: var(--color-text);
	}
	.pending .title,
	.none .title {
		font-weight: 400;
		color: var(--color-text-muted);
	}
	.caption {
		font-size: 12px;
		color: var(--color-text-muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* A failure's caption is its only report, so it wraps rather than cut the reason off. */
	.failed .caption {
		color: var(--color-error);
		white-space: normal;
		overflow-wrap: anywhere;
	}
	.time {
		font-size: 12px;
		line-height: 22px;
		color: var(--color-text-muted);
		font-variant-numeric: tabular-nums;
	}
</style>
