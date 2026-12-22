<script lang="ts">
	import type { Snippet } from "svelte";
	import type { HTMLAttributes } from "svelte/elements";
	let { words = false, compact = false, goal = "none", editing = false, joined = false, children, class: className = "", ...rest }: {
		words?: boolean;
		compact?: boolean;
		goal?: "solid" | "dashed" | "none";
		/** Holds an edit of a sent message rather than a new one. */
		editing?: boolean;
		/** Sits under a docked strip, so its top corners are square. */
		joined?: boolean;
		children: Snippet;
	} & Omit<HTMLAttributes<HTMLDivElement>, "children"> = $props();
</script>

<div {...rest} data-words={words} data-compact={compact} data-goal={goal} data-editing={editing} data-joined={joined} class="composer-frame {className}">
	{@render children()}
</div>

<style>
	.composer-frame {
		position: relative;
		container: composer / inline-size;
		display: flex;
		flex-direction: column;
		min-width: 0;
		padding: 12px 10px 10px 16px;
		border-radius: 22px;
		background: var(--color-bg-surface);
		box-shadow: var(--shadow-composer);
	}
	.composer-frame:focus-within { outline: 1px solid var(--color-border); }
	[data-words="true"] { padding: 6px 6px 6px 8px; }
	/* After the focus outline, so focusing never hides the goal. */
	.composer-frame[data-goal="solid"] { outline: 1px solid var(--color-status-goal); }
	.composer-frame[data-goal="dashed"] { outline: 1px dashed var(--color-status-goal); }
	.composer-frame[data-editing="true"] { outline: 1.5px dashed var(--color-accent); }
	.composer-frame[data-joined="true"] { border-radius: 0 0 16px 16px; }
	/* The design's placeholder ink starts 19px from the top. Move one pixel
	   from above the text to below it without changing the frame or footer. */
	.composer-frame :global(.composer-text-metrics) { font-size: 15px; line-height: 22.5px; padding: 1px 0 15px; }
	[data-words="true"] :global(.composer-text-metrics) { padding: 0 4px; }
	[data-words="true"] :global(#image-preview) { padding-inline: 8px; }
	.composer-frame[data-compact="true"][data-words="false"] { padding: 10px 8px 8px 14px; }
	[data-compact="true"][data-words="false"] :global(.composer-text-metrics) { padding-bottom: 9px; }
	@media (max-width: 767px) {
		.composer-frame[data-words="false"] { padding: 10px 8px 8px 14px; }
		[data-words="false"] :global(.composer-text-metrics) { padding-bottom: 9px; }
	}
	/* The reset time drops to its clock before the model label is starved. */
	@container composer (max-width: 360px) {
		:global(#send [data-testid="composer-send-at-label"]) { display: none; }
	}
	@container composer (max-width: 340px) {
		/* Keep both goal Send and Stop available while editing a busy turn. */
		.composer-frame:has(:global(#stop)):has(:global(#send[data-goal="true"])) :global(.model-btn) {
			padding-inline: 1px;
			gap: 0;
		}
	}
</style>
