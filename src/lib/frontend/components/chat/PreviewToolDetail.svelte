<!-- The html_preview row's detail: the screenshots and Page Check report of the  -->
<!-- page.previewed event, never the provider's copy of the tool result.          -->
<script module lang="ts">
	import type { PageLoadCheck } from "../../../contracts/page.js";
	import type { PagePreview } from "../../stores/chat.svelte.js";
	import { plural } from "../../utils/turns.js";

	/** `after` follows the theme a finding names, as low contrast's threshold does. */
	type Finding = { readonly severity: "error" | "warning"; readonly key: string; readonly value: string; readonly after?: string };

	const THEMES = ["light", "dark"] as const;

	const previewLoads = ({ check }: PagePreview) =>
		THEMES.flatMap((theme) => {
			const load = check.loads[theme];
			return load ? [{ theme, load }] : [];
		});

	const loadFindings = (load: PageLoadCheck): Finding[] => [
		...load.uncaughtErrors.entries.map(({ message, stack, line }): Finding => ({
			severity: "error",
			key: `Uncaught ${/^\w*Error\b/.exec(stack ?? "")?.[0] ?? "error"}`,
			value: line === undefined ? message : `${message} · page.html:${line}`,
		})),
		...load.consoleMessages.entries.flatMap(({ level, text }): Finding[] =>
			level === "error" || level === "warning" ? [{ severity: level, key: `Console ${level}`, value: text }] : [],
		),
		...load.failedRequests.entries.map(({ url, reason }): Finding => ({ severity: "error", key: "Failed request", value: `${url} · ${reason}` })),
		...load.overflowingElements.entries.map(({ selector, overflowPx }): Finding => ({ severity: "warning", key: "Overflow", value: `${selector} overflows its container by ${Math.round(overflowPx)} px` })),
		...load.tinyText.entries.map(({ selector, px }): Finding => ({ severity: "warning", key: "Tiny text", value: `${selector} · ${px} px` })),
		...load.lowContrast.entries.map(({ selector, ratio, needs }): Finding => ({ severity: "warning", key: "Low contrast", value: `${selector} · ${ratio.toFixed(1)}:1`, after: `, needs ${needs}:1` })),
		...load.blankCanvases.entries.map(({ selector }): Finding => ({ severity: "warning", key: "Blank canvas", value: selector })),
		...load.emptySvgs.entries.map(({ selector }): Finding => ({ severity: "warning", key: "Empty SVG", value: selector })),
		...load.failedFonts.entries.map(({ family }): Finding => ({ severity: "warning", key: "Font failed", value: family })),
	];

	/** Console logs are not findings, so dropped console messages are not counted. */
	const loadDropped = (load: PageLoadCheck) => ({
		error: load.uncaughtErrors.dropped + load.failedRequests.dropped,
		warning: [load.overflowingElements, load.tinyText, load.lowContrast, load.blankCanvases, load.emptySvgs, load.failedFonts].reduce((sum, list) => sum + list.dropped, 0),
	});

	/**
	 * The report by severity. Both themes usually find the same thing, so a
	 * finding shows once, naming its theme only when the other one missed it.
	 */
	export function previewFindings(preview: PagePreview) {
		const { check } = preview;
		const loads = previewLoads(preview);
		const themesByFinding = new Map<string, { finding: Finding; themes: string[] }>();
		const prepared: Finding[] = [
			...check.missingImages.entries.map(({ reference, reason }): Finding => ({ severity: "error", key: "Missing image", value: `${reference} · ${reason.replaceAll("-", " ")}` })),
			...check.layoutFindings.entries.map(({ kind, excerpt }): Finding => ({ severity: "warning", key: kind === "full-height-root" ? "Full-height root" : "Viewport height", value: excerpt })),
		];
		for (const { theme, load } of loads) {
			for (const finding of loadFindings(load)) {
				const id = `${finding.severity}\n${finding.key}\n${finding.value}\n${finding.after}`;
				const seen = themesByFinding.get(id);
				if (seen) seen.themes.push(theme);
				else themesByFinding.set(id, { finding, themes: [theme] });
			}
		}
		const findings = [
			...prepared,
			...[...themesByFinding.values()].map(({ finding: { after, ...finding }, themes }) => {
				const theme = loads.length > 1 && themes.length === 1 ? `${after ? "" : " ·"} in ${themes[0]}` : "";
				return { ...finding, value: `${finding.value}${theme}${after ?? ""}` };
			}),
		];
		// Each theme drops past the same cap, so the larger count is the floor.
		const dropped = (severity: Finding["severity"]) =>
			Math.max(0, ...loads.map(({ load }) => loadDropped(load)[severity])) +
			(severity === "error" ? check.missingImages.dropped : check.layoutFindings.dropped);
		return (["error", "warning"] as const).map((severity) => {
			const listed = findings.filter((finding) => finding.severity === severity);
			return { severity, listed, count: listed.length + dropped(severity) };
		});
	}

	/** The row's summary: counts by severity, Clean when there are none, and Cut. */
	export function previewChips(preview: PagePreview) {
		const [errors, warnings] = previewFindings(preview);
		const cut = previewLoads(preview).some(({ load }) => load.cut);
		return [
			...(errors?.count ? [{ variant: "error", text: plural(errors.count, "error") } as const] : []),
			...(warnings?.count ? [{ variant: "warning", text: plural(warnings.count, "warning") } as const] : []),
			...(errors?.count || warnings?.count ? [] : [{ variant: "success", text: "Clean" } as const]),
			...(cut ? [{ variant: "chip", text: "Cut" } as const] : []),
		];
	}
</script>

<script lang="ts">
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import AttachmentImage from "./AttachmentImage.svelte";
	import { imageSource } from "../../transport/environment-resources.js";
	import { openMediaViewer } from "../../stores/ui.svelte.js";

	let { preview, project }: { preview: PagePreview; project: string } = $props();

	const loads = $derived(previewLoads(preview));
	const groups = $derived(previewFindings(preview).filter(({ count }) => count > 0));
	const settle = $derived.by(() => {
		const stalled = new Set(loads.flatMap(({ load }) => load.settle.flatMap(({ stage, timedOut }) => (timedOut ? [stage] : []))));
		if (stalled.size > 0) return `settle timed out at ${[...stalled].join(", ")}`;
		const ms = Math.max(0, ...loads.map(({ load }) => load.settle.reduce((sum, stage) => sum + stage.ms, 0)));
		return `settled in ${(ms / 1000).toFixed(1)} s`;
	});
	// Every tile of a tall page, numbered; only the last one can be cut.
	const shots = $derived(
		loads.flatMap(({ theme, load }) => {
			const tiles = preview.screenshots[theme] ?? [];
			return tiles.map((tile, index) => ({
				theme,
				part: tiles.length > 1 ? ` ${index + 1}/${tiles.length}` : "",
				cut: load.cut && index === tiles.length - 1,
				image: imageSource(project, tile.attachmentHash),
			}));
		}),
	);
</script>

<div class="preview-detail ml-[22px] mr-[4px] mt-[2px] mb-[8px]" data-testid="preview-detail">
	<div class="preview-meta">
		<b>{preview.width} px</b>
		<span>{loads.map(({ theme }) => theme).join(" + ")}</span>
		<span>content {Math.max(0, ...loads.map(({ load }) => load.contentHeight))} px</span>
		<span>{loads.some(({ load }) => load.cut) ? "cut" : "not cut"}</span>
		<span>{settle}</span>
	</div>
	{#if shots.length > 0}
		<div class="flex gap-[10px] overflow-x-auto p-[12px]">
			{#each shots as shot (shot.theme + shot.part)}
				<div class="flex flex-none flex-col gap-[5px]">
					<AttachmentImage {...shot.image}>{#snippet children(src)}
					<Button variant="ghost" hoverFill="none" size="content" ariaLabel={`View the ${shot.theme} screenshot${shot.part}`} class="preview-frame relative cursor-zoom-in" onclick={(event) => openMediaViewer({ kind: "image", ...shot.image }, event.currentTarget)}>
						<img {src} alt="" class="block h-[64px] w-[128px] bg-bg object-cover object-left-top md:h-[100px] md:w-[200px]" />
						{#if shot.cut}<span class="preview-cut" aria-hidden="true"></span>{/if}
					</Button>
					{/snippet}</AttachmentImage>
					<span class="flex items-center gap-[5px] text-[11.5px] text-text-muted"><Icon name={shot.theme === "light" ? "sun" : "moon"} size={12} />{shot.theme === "light" ? "Light" : "Dark"}{shot.part}</span>
				</div>
			{/each}
		</div>
	{/if}
	{#if groups.length > 0}
		<div class="border-t border-border-subtle px-[12px] pt-[4px] pb-[8px]">
			{#each groups as group (group.severity)}
				<div class="pt-[6px]">
					<Badge variant={group.severity} size="status">{plural(group.count, group.severity)}</Badge>
					{#each group.listed as finding}
						<div class="preview-item">
							<span class="mt-[2px] {group.severity === 'error' ? 'text-error' : 'text-warning'}"><Icon name={group.severity === "error" ? "circle-alert" : "triangle-alert"} size={14} /></span>
							<div class="min-w-0"><span class="font-medium">{finding.key}</span><span class="preview-value">{finding.value}</span></div>
						</div>
					{/each}
					{#if group.count > group.listed.length}
						<div class="preview-item"><span></span><span class="preview-value">{group.count - group.listed.length} more not listed</span></div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
	<div class="flex items-center gap-[6px] border-t border-border-subtle px-[12px] py-[6px] text-[11px] text-text-dimmer"><Icon name="image" size={12} />Screenshots open in the media viewer</div>
</div>

<style>
	.preview-detail { border:1px solid var(--color-border); border-radius:10px; overflow:hidden; background:var(--color-code-bg); }
	.preview-meta { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; padding:8px 12px; background:var(--color-bg-alt); font:var(--text-mono-xs) var(--font-mono); color:var(--color-text-muted); }
	.preview-meta b { color:var(--color-text); font-weight:500; }
	.preview-detail :global(.preview-frame) { border-radius:6px; overflow:hidden; box-shadow:0 0 0 1px var(--color-border); }
	.preview-cut { position:absolute; inset:auto 0 0; height:3px; background:repeating-linear-gradient(90deg,var(--color-warning) 0 6px,transparent 6px 10px); }
	.preview-item { display:grid; grid-template-columns:14px minmax(0,1fr); gap:8px; padding:4px 0; font-size:12.5px; line-height:1.45; color:var(--color-text); }
	.preview-value { display:block; font:calc(11.5px * var(--mono-scale))/1.5 var(--font-mono); color:var(--color-text-dimmer); overflow-wrap:anywhere; }
</style>
