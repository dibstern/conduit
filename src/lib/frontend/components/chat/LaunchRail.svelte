<script lang="ts">
	import { clock } from "../../stores/clock.svelte.js";
	import type { LaunchRail, LaunchStep } from "../../utils/launch-rail.js";
	import { fmtDuration } from "../../utils/turns.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import AssistantHeader from "./AssistantHeader.svelte";

	let { rail, providerId }: { rail: LaunchRail; providerId?: string | undefined } = $props();

	const stepsId = $props.id();
	let expanded = $state(false);
	// Only a live rail reads the clock, so a settled one never re-renders on the tick.
	const now = $derived(rail.state.kind === "live" ? clock.now : 0);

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

{#snippet toggle(label: string)}
	<Button
		variant="ghost"
		size="content"
		layout="flow"
		tone="inherit"
		hoverFill="surface"
		iconOnly
		icon="chevron-down"
		iconSize={14}
		class="size-[22px] shrink-0 rounded-md text-text-muted [&_svg]:transition-transform [&_svg]:duration-200 {expanded ? '[&_svg]:rotate-180' : ''}"
		data-testid="launch-rail-toggle"
		ariaLabel={label}
		aria-expanded={expanded}
		aria-controls={stepsId}
		onclick={() => (expanded = !expanded)}
	/>
{/snippet}

{#snippet steps()}
	<ol id={stepsId} class="mt-0.5 mb-2 pl-0.5">
		{#each rail.steps as step (step.id)}
			<li
				data-testid="launch-step"
				data-step={step.id}
				data-status={step.status}
				class="flex h-6 items-center gap-[9px] text-[12.5px] text-text-secondary"
				class:opacity-45={step.status === "pending"}
			>
				<span class="grid w-4 shrink-0 place-items-center" aria-hidden="true">
					{#if step.status === "running"}
						<Icon name="loader-circle" size={14} class="text-accent motion-safe:animate-spin" />
					{:else if step.status === "done"}
						<Icon name="check" size={14} />
					{:else if step.status === "failed"}
						<Icon name="x" size={14} class="text-error" />
					{:else if step.status === "warning"}
						<Icon name="triangle-alert" size={14} class="text-warning" />
					{:else if step.status === "skipped"}
						<Icon name="minus" size={14} class="text-text-muted" />
					{:else}
						<Icon name="circle" size={14} class="text-text-muted" />
					{/if}
				</span>
				<span class="shrink-0">{step.label}</span>
				<span class="ml-auto min-w-0 truncate text-[11.5px] text-text-muted" title={step.detail}>{step.detail ?? ""}</span>
				<span class="time">{elapsed(step) ?? ""}</span>
			</li>
		{/each}
	</ol>
{/snippet}

{#snippet tail(failed: boolean)}
	{#if rail.tail.length > 0}
		<pre
			data-testid="launch-rail-tail"
			class="mt-1.5 mb-1 max-h-64 overflow-auto rounded-md border px-2.5 py-1.5 font-mono text-mono-xs {failed
				? 'border-error/35 bg-error/7 text-error'
				: 'border-border bg-code-bg text-text-secondary'}">{rail.tail.join("\n")}</pre>
	{/if}
{/snippet}

<div
	data-testid="launch-rail"
	data-state={rail.state.kind}
	class="max-w-[820px] mx-auto px-[14px] md:px-[32px] mt-[6px] mb-[14px]"
>
	{#if rail.state.kind === "done"}
		<div class="md:ml-[42px] max-w-[520px]">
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
					name={rail.state.setupFailed ? "triangle-alert" : "circle-check"}
					size={15}
					class={rail.state.setupFailed ? "text-warning" : "text-success"}
				/>
				<span class="shrink-0 whitespace-nowrap font-medium text-text">
					{rail.state.setupFailed ? "Worktree ready, setup script failed" : "Worktree ready"}
				</span>
				<!-- The branch takes the free width, less a gap that keeps it off the label, then cuts at the end. -->
				<span class="ml-auto flex min-w-0 items-center gap-1.5 pl-6 text-xs text-text-muted">
					{#if rail.state.branch}
						<Icon name="git-branch" size={12} class="shrink-0" />
						<span class="truncate font-mono" title={rail.state.branch}>{rail.state.branch}</span>
					{/if}
					<span class="shrink-0">{rail.state.branch ? "· " : ""}{seconds(rail.state.totalMs, true)}</span>
				</span>
				<Icon
					name="chevron-down"
					size={14}
					class="shrink-0 text-text-muted transition-transform duration-200 {expanded ? 'rotate-180' : ''}"
				/>
			</Button>
			{#if expanded}
				<div class="mt-2">{@render steps()}</div>
				{@render tail(rail.state.setupFailed)}
			{/if}
		</div>
	{:else}
		<!-- The agent's reply slot: it says what it is waiting on until the launch hands over. -->
		<AssistantHeader {providerId} />
		<div class="md:ml-[42px] max-w-[520px]">
			{#if rail.state.kind === "live"}
				<div data-testid="launch-rail-line" class="flex min-h-[26px] items-center gap-2.5 text-sm">
					<span class="shimmer min-w-0 truncate">{rail.state.phrase}</span>
					<span class="flex shrink-0 gap-1" aria-hidden="true">
						{#each rail.steps as step (step.id)}
							<i class="dot {step.status}"></i>
						{/each}
					</span>
					<span class="time ml-0.5">{seconds(now - rail.startedAt, false)}</span>
					{@render toggle("Launch steps")}
				</div>
				{#if expanded}{@render steps()}{/if}
				{@render tail(false)}
			{:else}
				<div data-testid="launch-rail-error" class="flex min-h-[26px] items-start gap-2.5 py-0.5 text-sm text-error">
					<Icon name="x" size={15} class="mt-[3px] shrink-0" />
					<span class="min-w-0 [overflow-wrap:anywhere]">{rail.state.message}</span>
				</div>
				{@render tail(true)}
			{/if}
		</div>
	{/if}
</div>

<style>
	.shimmer {
		background: linear-gradient(
			90deg,
			var(--color-text-secondary) 0 35%,
			var(--color-text) 50%,
			var(--color-text-secondary) 65% 100%
		);
		background-size: 300% 100%;
		background-clip: text;
		-webkit-background-clip: text;
		color: transparent;
		animation: launch-shimmer 1.8s linear infinite;
	}
	@keyframes launch-shimmer {
		from {
			background-position: 100% 0;
		}
		to {
			background-position: 0 0;
		}
	}
	.dot {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--color-border);
	}
	.dot.done,
	.dot.skipped,
	.dot.warning,
	.dot.running {
		background: var(--color-accent);
	}
	.dot.running {
		animation: launch-pulse 1s ease-in-out infinite;
	}
	@keyframes launch-pulse {
		50% {
			opacity: 0.25;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.shimmer {
			animation: none;
			background: none;
			color: var(--color-text-secondary);
		}
		.dot.running {
			animation: none;
		}
	}
	.time {
		font-size: 12px;
		color: var(--color-text-muted);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
</style>
