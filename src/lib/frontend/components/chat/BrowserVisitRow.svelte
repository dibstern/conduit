<!-- One Page Visit in the expanded log: the page, its steps, and a live thumbnail
     while it is still its tab's current visit (V20, V21). -->
<script lang="ts">
	import { localId, sessionRef } from "../../stores/environment-session.svelte.js";
	import { agentColor, BrowserViewer, selectBrowserTab, sessionBrowserTabs } from "../../stores/browser-tabs.svelte.js";
	import { isProcessing } from "../../stores/chat.svelte.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { findSession } from "../../stores/session.svelte.js";
	import type { ToolMessage } from "../../types.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import { localLinkTarget } from "../../utils/links.js";
	import { ensureCanonical } from "../../utils/tool-summarizers/ensure-canonical.js";
	import { type BrowserVisitEntry, fmtDuration, plural } from "../../utils/turns.js";
	import OpenWhereMenu from "../browser/OpenWhereMenu.svelte";
	import { showBrowserView } from "../layout/session-views.js";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";

	let { visit, duration, sessionId }: { visit: BrowserVisitEntry; duration: number | undefined; sessionId: string | undefined } = $props();

	const bare = (url: string) => url.replace(/^https?:\/\//, "");
	let expanded = $state(false);
	const tabs = $derived(sessionBrowserTabs(sessionId ?? null));
	const tabIndex = $derived(tabs.findIndex((tab) => localId(tab.tabId) === visit.tabId));
	const tab = $derived(tabs[tabIndex]);
	const current = $derived(tab?.visitId === visit.visitId);
	const failed = $derived(visit.steps.some(({ tool }) => tool.status === "error"));
	const sessionDriver = $derived(getSessionDriver(sessionId ?? ""));
	const agent = $derived(getProviderPresentation(sessionDriver)?.label ?? "The agent");
	const page = $derived(current && tab ? bare(tab.url) : visit.steps.map(({ tool }) => target(args(tool))).find(Boolean) ?? "the page");

	// A thumbnail viewer scales the frame and never reports a size, so the tab keeps its own.
	let viewer = $state<BrowserViewer>();
	// A scalar, so the live turn rebuilding its entry keeps the socket.
	const tabId = $derived(tab?.tabId);
	$effect(() => {
		if (!expanded || !current || !tabId) return;
		const attached = new BrowserViewer(tabId, "thumbnail");
		viewer = attached;
		return () => {
			attached.close();
			viewer = undefined;
		};
	});
	const frame = $derived(viewer?.slots.frame);
	const driver = $derived(tab && (viewer?.slots.driver && viewer.slots.driver.epoch >= tab.driverEpoch ? viewer.slots.driver.driver : tab.driver));

	/** A browser tool's own arguments: stored events carry them as an Unknown tool's raw input. */
	function args(tool: ToolMessage): Record<string, unknown> {
		const input = ensureCanonical(tool.name, tool.input);
		return input.tool === "Unknown" ? input.raw : {};
	}

	/** Where an open or navigate went, without its scheme. */
	function target(input: Record<string, unknown>): string | undefined {
		const url = input["url"];
		const port = input["port"];
		if (typeof url === "string") return bare(url);
		return typeof port === "number" ? `localhost:${port}` : undefined;
	}

	const ACTS: Record<string, [icon: string, label: string, detail: string]> = {
		click: ["mouse-pointer-2", "Clicked", "ref"],
		type: ["keyboard", "Typed", "text"],
		press: ["keyboard", "Pressed", "key"],
		hover: ["mouse-pointer-2", "Hovered", "ref"],
		select: ["mouse-pointer-2", "Selected", "values"],
		drag: ["hand", "Dragged", "ref"],
		scroll: ["mouse-pointer-2", "Scrolled", "ref"],
	};
	const HISTORY: Record<string, [icon: string, label: string]> = {
		back: ["arrow-left", "Went back"],
		forward: ["arrow-right", "Went forward"],
		reload: ["rotate-cw", "Reloaded"],
	};

	/** A step's line, from its input alone: the visit never reads result text. */
	function step(tool: ToolMessage): { icon: string; label: string; detail?: string | undefined } {
		const input = args(tool);
		const text = (key: string) => {
			const value = input[key];
			return Array.isArray(value) ? value.join(", ") : typeof value === "string" ? value : undefined;
		};
		switch (tool.name) {
			case "browser_open":
				return { icon: "compass", label: "Opened", detail: target(input) };
			case "browser_navigate": {
				const [icon, label] = HISTORY[text("history") ?? ""] ?? ["compass", "Navigated"];
				return { icon, label, detail: target(input) };
			}
			case "browser_snapshot":
				return input["screenshot"] === true ? { icon: "image", label: "Read the page and took a screenshot" } : { icon: "eye", label: "Read the page" };
			case "browser_act": {
				const [icon, label, detail] = ACTS[text("action") ?? ""] ?? ["mouse-pointer-2", "Acted", "ref"];
				return { icon, label, detail: text(detail) };
			}
			case "browser_evaluate":
				return { icon: "code", label: "Ran a script", detail: text("expression")?.split("\n")[0] };
			case "browser_wait_for":
				return { icon: "timer", label: "Waited for", detail: text("text") ?? text("selector") ?? text("url") ?? text("ref") };
			case "browser_dialog":
				return { icon: "message-square", label: input["accept"] === true ? "Accepted the dialog" : "Dismissed the dialog" };
			case "browser_resize":
				return { icon: "maximize-2", label: "Resized the viewport" };
			default:
				return { icon: "compass", label: tool.name.replace(/^browser_/, "") };
		}
	}

	// Open tab asks where from its button. A new tab opens the tab's page as a chat link would,
	// so a session's server goes through the Preview Gate while the gate serves its port.
	let openAnchor = $state<HTMLElement>();
	const newTabHref = $derived.by(() => {
		if (!tab) return;
		const local = localLinkTarget(tab.url, findSession(sessionId ?? "")?.servers ?? []);
		if (!local) return tab.url;
		if (!sessionRef(tab.tabId)) return local.href ?? tab.url;
		return local.href === tab.url ? undefined : local.href;
	});
</script>

<div data-testid="browser-visit" data-visit-id={visit.visitId} data-current={current}>
	<Button variant="ghost" size="transcript" layout="flow" tone="inherit" hoverFill="activity" aria-expanded={expanded}
		ariaLabel={`Browsed ${page}, ${plural(visit.steps.length, "action")}${current ? ", live" : ""}${failed ? ", a step failed" : ""}`}
		onclick={() => (expanded = !expanded)}>
		<span class="shrink-0 {failed ? 'text-seg-fail' : 'text-act-other'}"><Icon name="compass" size={14} /></span>
		<span class="shrink-0 font-normal text-text-muted">Browsed</span>
		<span class="min-w-0 flex-1 truncate font-mono text-mono-code text-text-dimmer">{page}</span>
		<span class="flex shrink-0 gap-[4px]">
			<Badge variant="chip" size="status">{plural(visit.steps.length, "action")}</Badge>
			{#if current}<Badge variant="accent" size="status">Live</Badge>{/if}
		</span>
		{#if duration !== undefined}<time class="activity-time shrink-0 font-mono text-mono-time text-text-dimmer">{fmtDuration(duration)}</time>{/if}
		{#if failed}<span class="shrink-0 text-error"><Icon name="circle-alert" size={12} /></span>{/if}
	</Button>
	{#if expanded}
		<div class="visit-detail ml-[22px] mr-[4px] mt-[2px] mb-[8px]">
			<div class="visit-meta">
				{#if tab}<b>Tab {tabIndex + 1}</b>{/if}
				{#if frame}<span>{frame.width} × {frame.height}</span>{/if}
				<span>{plural(visit.steps.length, "action")}</span>
				{#if duration !== undefined}<span>{fmtDuration(duration)}</span>{/if}
			</div>
			<div class="flex flex-col gap-[12px] p-[12px] md:flex-row">
				{#if current}
					<div data-testid="browser-visit-thumbnail" class="relative aspect-[8/5] w-[128px] flex-none overflow-hidden rounded-[6px] bg-bg shadow-[0_0_0_1px_var(--color-border)] md:w-[200px]">
						{#if frame}<img src={frame.src} alt={tab?.title ?? ""} draggable="false" class="block size-full object-contain" />{/if}
						<Badge variant="accent" size="status" class="absolute top-[6px] left-[6px]">Live</Badge>
					</div>
				{/if}
				<ol class="flex min-w-0 flex-1 flex-col gap-[6px]">
					{#each visit.steps as { tool } (tool.uuid)}
						{@const line = step(tool)}
						<li data-testid="browser-visit-step" class="visit-step">
							<span class="mt-[2px] {tool.status === 'error' ? 'text-error' : 'text-text-muted'}"><Icon name={tool.status === "error" ? "circle-alert" : line.icon} size={12} /></span>
							<div class="min-w-0">{line.label}{#if line.detail}<span class="visit-value">{line.detail}</span>{/if}</div>
						</li>
					{/each}
				</ol>
			</div>
			{#if tab}
				<div class="flex items-center gap-[6px] border-t border-border-subtle px-[12px] py-[6px] text-[11px] text-text-dimmer">
					{#if current && driver}
						{#if driver === "agent"}
							<span class="flex" style:color={agentColor(sessionDriver)}><Icon name={getProviderPresentation(sessionDriver)?.logo ?? "bot"} size={11} /></span>{agent} {isProcessing() ? "is driving" : "has control of"} this tab
						{:else}
							<span class="flex text-accent"><Icon name="hand" size={11} /></span>You're driving this tab
						{/if}
					{/if}
					<Button variant="ghost" size="content" tone="secondary" hoverFill="surface" class="ml-auto h-[24px] gap-[5px] rounded-[7px] border border-border px-[8px] text-[11.5px]" aria-haspopup="menu" aria-expanded={openAnchor !== undefined} onclick={(event) => (openAnchor = event.currentTarget as HTMLElement)}><Icon name="compass" size={12} />Open tab<Icon name="chevron-down" size={11} /></Button>
				</div>
			{/if}
		</div>
	{/if}
</div>
{#if openAnchor && tab}
	<OpenWhereMenu anchor={openAnchor} title={tab.title || bare(tab.url)} detail={bare(tab.url)} href={newTabHref}
		onconduit={() => { if (sessionId && tabId) { selectBrowserTab(sessionId, tabId); showBrowserView(); } }}
		onclose={() => (openAnchor = undefined)} />
{/if}

<style>
	.visit-detail { border:1px solid var(--color-border); border-radius:10px; overflow:hidden; background:var(--color-code-bg); }
	.visit-meta { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; padding:8px 12px; background:var(--color-bg-alt); font:var(--text-mono-xs) var(--font-mono); color:var(--color-text-muted); }
	.visit-meta b { color:var(--color-text); font-weight:500; }
	.visit-step { display:grid; grid-template-columns:14px minmax(0,1fr); gap:8px; font-size:12.5px; line-height:1.45; color:var(--color-text); }
	.visit-value { display:block; font:calc(11.5px * var(--mono-scale))/1.5 var(--font-mono); color:var(--color-text-dimmer); overflow-wrap:anywhere; }
</style>
