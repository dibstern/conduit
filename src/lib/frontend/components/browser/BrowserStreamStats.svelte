<script lang="ts">
	import type { BrowserStreamStats } from "../../../contracts/browser.js";

	// The last second's stream stats: frames drawn, how far behind Chromium's paint
	// they reached the screen, and where that time went, in ms; then what the link
	// is measured to carry, the codecs this viewer told the daemon it decodes,
	// how the last frame was sent, and why video is off when it is.
	let { stats }: { stats: BrowserStreamStats } = $props();

	const at = (values: readonly number[], share: number) => {
		const sorted = [...values].sort((a, b) => a - b);
		const value = sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
		return value === undefined ? "–" : Math.round(value).toString();
	};
	const median = (pick: (drawn: BrowserStreamStats["drawn"][number]) => number) => at(stats.drawn.map(pick), 0.5);

	const intervals = $derived(stats.paints.slice(1).map((at, i) => at - (stats.paints[i] ?? at)));
	const lags = $derived(stats.drawn.map(({ page, wait, link, phone }) => page + wait + link + phone));
	const kilobytes = $derived(stats.drawn.length === 0 ? "–" : (stats.drawn.reduce((sum, { bytes }) => sum + bytes, 0) / stats.drawn.length / 1024).toFixed(0));
</script>

<div data-testid="browser-stream-stats" aria-hidden="true" class="pointer-events-none absolute top-1.5 left-1.5 z-[var(--z-popover)] rounded-md bg-black/70 px-2 py-1 font-mono text-[11px] leading-4 whitespace-pre text-white">{stats.drawn.length} fps · lag {at(lags, 0.5)}/{at(lags, 0.9)}
page {median((d) => d.page)} wait {median((d) => d.wait)} link {median((d) => d.link)} phone {median((d) => d.phone)}
paints {at(intervals, 0.5)}/{at(intervals, 0.9)} · {kilobytes} KB
{stats.onTheWay} on the way{stats.roundTripMs === undefined ? "" : ` · rtt ${Math.round(stats.roundTripMs)}`}{stats.bytesPerMs === undefined ? "" : ` · ${Math.round(stats.bytesPerMs)} KB/s`}{stats.budgetBytes === undefined ? "" : ` · budget ${Math.round(stats.budgetBytes / 1000)} KB`}
decodes {stats.decodes?.join(" ") ?? "jpeg"} · sending {stats.codec ?? "jpeg"}{stats.videoKbps === undefined ? "" : ` · cap ${stats.videoKbps} kbps`}{stats.keyframes === undefined ? "" : ` · ${stats.keyframes} keyframes`}{stats.videoOff ? ` · video off: ${stats.videoOff}` : ""}</div>
