<script lang="ts">
	import type { Snippet } from "svelte";
	import type { HTMLAttributes } from "svelte/elements";

	let {
		tone = "neutral",
		variant = "strip",
		collapsed = false,
		class: className,
		children,
		...rest
	}: {
		tone?: "neutral" | "accent" | "goal" | "success" | "ask" | "risk";
		/** "dock" spans the composer and joins the frame below it (the Question dock). */
		variant?: "strip" | "tray" | "dock";
		/** A dock folded to its one-line strip. */
		collapsed?: boolean;
		class?: string;
		children: Snippet;
	} & Omit<HTMLAttributes<HTMLDivElement>, "class"> = $props();

	const tones = {
		neutral: "var(--color-text-muted)",
		accent: "var(--color-accent)",
		goal: "var(--color-status-goal)",
		success: "var(--color-success)",
		ask: "var(--color-status-ask)",
		risk: "var(--color-error)",
	};
</script>

<div
	{...rest}
	data-composer-tab
	data-variant={variant}
	data-collapsed={collapsed ? "true" : undefined}
	class={`composer-strip ${className ?? ""}`}
	style:--strip-tone={tones[tone]}
>
	{@render children()}
</div>

<style>
	.composer-strip {
		container: composer-strip / inline-size;
		margin: 0 14px;
		padding: 7px 7px 7px 12px;
		border-radius: 16px 16px 0 0;
		background: color-mix(in srgb, var(--strip-tone) 13%, var(--color-bg-surface));
		color: var(--color-text-secondary);
		font-size: 12.5px;
		line-height: 1.35;
	}

	.composer-strip[data-variant="tray"] {
		padding: 6px 6px 4px;
		background: color-mix(in srgb, var(--strip-tone) 11%, var(--color-bg-surface));
	}

	:global([data-composer-tab]) + .composer-strip {
		border-radius: 0;
		box-shadow: inset 0 1px 0 color-mix(in srgb, var(--strip-tone) 18%, transparent);
	}
	@media (max-width: 767px) { .composer-strip { margin-inline: 12px; } }
	/* Follows the composer's compact state too, so forced-phone captures get phone gutters. */
	:global([data-compact="true"]) .composer-strip { margin-inline: 12px; }

	/* Last before the frame and as wide as it; the frame closes it from below. */
	.composer-strip[data-variant="dock"],
	:global([data-variant="dock"]) + .composer-strip {
		margin-inline: 0;
	}
	/* A strip under the dock (an edit's) sits between it and the frame. */
	:global([data-variant="dock"]) + .composer-strip { border-radius: 0; }
	.composer-strip[data-variant="dock"] {
		padding: 10px 12px 12px;
		border: 1px solid var(--color-border);
		border-bottom: 0;
		border-radius: 16px 16px 0 0;
		background: var(--color-bg-raised);
		color: var(--color-text);
		font-size: 13px;
	}
	@media (max-width: 767px) { .composer-strip[data-variant="dock"] { padding: 8px 8px 10px; } }
	:global([data-compact="true"]) .composer-strip[data-variant="dock"] { padding: 8px 8px 10px; }
	/* One line: the question, its chips and controls. Wins over the phone padding too. */
	.composer-strip[data-variant="dock"][data-collapsed],
	:global([data-compact="true"]) .composer-strip[data-variant="dock"][data-collapsed] {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		min-height: 40px;
		padding: 6px 8px 6px 12px;
	}
</style>
