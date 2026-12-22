<script lang="ts">
	import ComposerFrame from "../ComposerFrame.svelte";
	import ComposerStrip from "../ComposerStrip.svelte";

	let { variant, tone = "neutral", joined = false, collapsed = false, label }: {
		/** The strip over the frame; none renders the frame alone. */
		variant: "strip" | "tray" | "dock" | "none";
		tone?: "neutral" | "accent" | "goal" | "success" | "ask" | "risk";
		joined?: boolean;
		collapsed?: boolean;
		label: string;
	} = $props();
</script>

<div class="flex w-full max-w-[640px] flex-col p-[16px]">
	{#if variant !== "none"}
		<ComposerStrip {variant} {tone} {collapsed} data-testid="stack-strip">{label}</ComposerStrip>
	{/if}
	<ComposerFrame {joined} data-testid="stack-frame">
		<span class="text-[15px] text-text-muted">Message</span>
	</ComposerFrame>
</div>
