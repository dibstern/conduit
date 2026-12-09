<script lang="ts">
	let { value, onchange, paint, label, disabled = false, tabindex }: {
		value: number;
		onchange: (hue: number) => void;
		/** Draws one hue; the track shows the whole wheel through it. */
		paint: (hue: number) => string;
		label: string;
		disabled?: boolean;
		/** -1 for a pointer-only copy whose keyboard route is elsewhere. */
		tabindex?: number | undefined;
	} = $props();
	const track = $derived(`linear-gradient(90deg, ${[0, 60, 120, 180, 240, 300, 359].map((hue) => paint(hue)).join(", ")})`);
</script>

<input type="range" min="0" max="359" step="1" {value} {disabled} {tabindex} aria-label={label}
	oninput={(event) => onchange(event.currentTarget.valueAsNumber)}
	class="hue-slider h-[14px] w-full cursor-pointer appearance-none rounded-full disabled:opacity-50"
	style:background={track} />

<style>
	.hue-slider::-webkit-slider-thumb {
		appearance: none;
		width: 24px;
		height: 24px;
		border-radius: 9999px;
		background: var(--color-bg-surface);
		border: 3px solid var(--color-text);
	}
	.hue-slider::-moz-range-thumb {
		width: 18px;
		height: 18px;
		border-radius: 9999px;
		background: var(--color-bg-surface);
		border: 3px solid var(--color-text);
	}
</style>
