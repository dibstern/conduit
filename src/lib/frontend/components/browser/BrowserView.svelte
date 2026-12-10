<!-- One Browser Tab as a full viewer: its URL row, the Driver toggle and the live page (V1, V3, V5). -->
<script lang="ts">
	import type { BrowserTabAppearance } from "../../../contracts/browser.js";
	import { BROWSER_VIEWPORT_PRESETS } from "../../../contracts/page-constants.js";
	import { agentColor, BrowserViewer, selectedBrowserTab, setBrowserViewport, viewportPick } from "../../stores/browser-tabs.svelte.js";
	import { isProcessing } from "../../stores/chat.svelte.js";
	import { getSessionDriver } from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { themeState } from "../../stores/theme.svelte.js";
	import { showToast } from "../../stores/ui.svelte.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import { getProviderPresentation } from "../../utils/provider-presentation.js";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import Menu from "../ui/Menu.svelte";
	import MenuGroup from "../ui/MenuGroup.svelte";
	import MenuItem from "../ui/MenuItem.svelte";
	import MenuRadioGroup from "../ui/MenuRadioGroup.svelte";
	import MenuRadioItem from "../ui/MenuRadioItem.svelte";
	import MenuSeparator from "../ui/MenuSeparator.svelte";

	const { visible = true }: { pane?: boolean; onClose?: () => void; visible?: boolean } = $props();

	const PRESETS = [["phone", "Phone"], ["tablet", "Tablet"], ["desktop", "Desktop"]] as const;
	const APPEARANCES: readonly (readonly [BrowserTabAppearance, string])[] = [
		["page", "Page default"],
		["follow", "Follow conduit's light/dark"],
		["light", "Light"],
		["dark", "Dark"],
	];

	const tab = $derived(selectedBrowserTab(sessionState.currentId));
	const tabId = $derived(tab?.tabId);
	const sessionDriver = $derived(getSessionDriver(tab?.sessionId ?? ""));
	const agent = $derived(getProviderPresentation(sessionDriver));
	let viewer = $state<BrowserViewer>();
	let surfaceWidth = $state(0);
	let surfaceHeight = $state(0);

	$effect(() => {
		if (!visible || !tabId) return;
		const attached = new BrowserViewer(tabId);
		viewer = attached;
		return () => {
			attached.close();
			viewer = undefined;
		};
	});
	$effect(() => viewer?.reportTheme(themeState.resolved));
	$effect(() => {
		if (surfaceWidth > 0 && surfaceHeight > 0) viewer?.reportSize(surfaceWidth, surfaceHeight);
	});

	const slots = $derived(viewer?.slots ?? {});
	// The tab list and the stream both echo a switch; the higher epoch is the newer.
	const driver = $derived(tab && (slots.driver && slots.driver.epoch >= tab.driverEpoch ? slots.driver : { driver: tab.driver, epoch: tab.driverEpoch }));
	const agentDrives = $derived(driver?.driver === "agent");
	const frame = $derived(slots.frame);
	const scale = $derived(frame && frame.width > 0 && frame.height > 0 ? Math.min(surfaceWidth / frame.width, surfaceHeight / frame.height) : 0);
	const address = $derived.by(() => {
		const url = slots.navigation?.url ?? tab?.url ?? "";
		if (!URL.canParse(url)) return { url, host: url, rest: "" };
		const { host, pathname, search, hash } = new URL(url);
		return { url, host, rest: `${pathname === "/" ? "" : pathname}${search}${hash}` };
	});

	function switchDriver() {
		if (tab && driver) void rpc("SetBrowserDriver", { tabId: tab.tabId, driver: agentDrives ? "user" : "agent", epoch: driver.epoch }).catch(toastFailure("Could not switch who drives the tab"));
	}

	function setAppearance(appearance: BrowserTabAppearance) {
		if (tab) void rpc("SetBrowserTabAppearance", { tabId: tab.tabId, appearance }).catch(toastFailure("Could not change the tab's appearance"));
	}

	function closeTab() {
		if (tab) void rpc("CloseBrowserTab", { tabId: tab.tabId }).catch(toastFailure("Could not close the tab"));
	}

	async function copyLink() {
		if (await copyToClipboard(address.url)) showToast("Link copied");
	}
</script>

{#if tab && driver}
	<div class="flex min-h-0 min-w-0 flex-1 flex-col" style:--agent={agentColor(sessionDriver)}>
		<div class="@container flex h-10 shrink-0 items-center gap-[2px] border-b border-border-subtle bg-bg-surface px-1.5">
			<Button variant="toolbar" size="content" class="size-7 shrink-0 rounded-md @max-[380px]:hidden" iconOnly icon="arrow-left" iconSize={15} ariaLabel="Back" title="Back" disabled={!slots.navigation?.canGoBack} />
			<Button variant="toolbar" size="content" class="size-7 shrink-0 rounded-md @max-[380px]:hidden" iconOnly icon="arrow-right" iconSize={15} ariaLabel="Forward" title="Forward" disabled={!slots.navigation?.canGoForward} />
			<Button variant="toolbar" size="content" class="size-7 shrink-0 rounded-md @max-[380px]:hidden" iconOnly icon="rotate-cw" iconSize={15} ariaLabel="Reload" title="Reload" />
			<div data-testid="browser-address" title={address.url} class="mx-1 flex h-7 min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-lg bg-chip px-2.5 font-mono text-[11.5px] text-text-dimmer">
				<Icon name="globe" size={13} />
				<span class="truncate"><span class="text-text">{address.host}</span>{address.rest}</span>
			</div>
			<Button variant="toolbar" size="content" tone="inherit" hoverFill="none" data-testid="browser-driver-toggle" data-driver={driver.driver} class="mx-[3px] h-[26px] shrink-0 gap-[5px] whitespace-nowrap rounded-lg pr-[9px] pl-[7px] text-xs font-medium text-text-secondary inset-ring {agentDrives ? 'bg-(--agent)/10 inset-ring-(--agent)/40' : 'bg-accent/10 inset-ring-accent/45'}" onclick={switchDriver}>
				{#if agentDrives}
					<span class="flex text-(--agent)"><Icon name={agent?.logo ?? "bot"} size={12} /></span>
					<span class="flex gap-[5px] @max-[520px]:sr-only">{agent?.label ?? "The agent"} {isProcessing() ? "is driving" : "has control"} <span class="text-text-dimmer">·</span></span> <b class="font-semibold text-accent">Take control</b>
				{:else}
					<span class="flex text-accent"><Icon name="hand" size={12} /></span>
					<span class="flex gap-[5px] @max-[520px]:sr-only">You're driving <span class="text-text-dimmer">·</span></span> <b class="font-semibold text-[color-mix(in_srgb,var(--agent)_80%,var(--color-text))]">Hand back to {agent?.label ?? "the agent"}</b>
				{/if}
			</Button>
			<Menu ariaLabel="Viewport" align="end">
				{#snippet trigger({ props })}
					<Button {...props} variant="toolbar" size="content" class="size-7 shrink-0 rounded-md data-[state=open]:bg-accent/16 data-[state=open]:text-accent" iconOnly icon="monitor-smartphone" iconSize={15} ariaLabel="Viewport" title="Viewport" data-testid="browser-viewport" />
				{/snippet}
				<MenuGroup label="Viewport">
					<MenuRadioGroup value={viewportPick(tab.viewport)}>
						<MenuRadioItem value="fill" indicatorPosition="leading" onselect={() => setBrowserViewport(tab.tabId, "fill")}>Fill the pane</MenuRadioItem>
						{#each PRESETS as [preset, label] (preset)}
							{@const size = BROWSER_VIEWPORT_PRESETS[preset]}
							<MenuRadioItem value={preset} indicatorPosition="leading" onselect={() => setBrowserViewport(tab.tabId, preset)}>{label}<small class="ml-3 font-mono text-[11px] text-text-dimmer">{size.width} × {size.height}</small></MenuRadioItem>
						{/each}
					</MenuRadioGroup>
				</MenuGroup>
			</Menu>
			<Menu ariaLabel="Tab actions" align="end">
				{#snippet trigger({ props })}
					<Button {...props} variant="toolbar" size="content" class="size-7 shrink-0 rounded-md data-[state=open]:bg-accent/16 data-[state=open]:text-accent" iconOnly icon="ellipsis-vertical" iconSize={15} ariaLabel="Tab actions" title="Tab actions" data-testid="browser-more" />
				{/snippet}
				<MenuItem href={address.url} target="_blank" rel="noopener noreferrer"><Icon name="external-link" size={13} />Open in new tab</MenuItem>
				<MenuItem onselect={copyLink}><Icon name="copy" size={13} />Copy link</MenuItem>
				<MenuSeparator />
				<MenuGroup label="Appearance">
					<MenuRadioGroup value={tab.appearance}>
						{#each APPEARANCES as [appearance, label] (appearance)}
							<MenuRadioItem value={appearance} indicatorPosition="leading" onselect={() => setAppearance(appearance)}>{label}</MenuRadioItem>
						{/each}
					</MenuRadioGroup>
				</MenuGroup>
				<MenuSeparator />
				<MenuItem onselect={closeTab}><Icon name="x" size={13} />Close tab</MenuItem>
			</Menu>
		</div>
		<div data-testid="browser-surface" class="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-bg" bind:clientWidth={surfaceWidth} bind:clientHeight={surfaceHeight}>
			{#if frame && scale > 0}
				<div class="relative shrink-0" style:width={`${frame.width * scale}px`} style:height={`${frame.height * scale}px`}>
					<img data-testid="browser-frame" src={`data:image/jpeg;base64,${frame.data}`} alt={slots.navigation?.title ?? tab.title} draggable="false" class="block size-full select-none" />
					{#if agentDrives && slots.agentPointer}
						<span data-testid="browser-agent-pointer" aria-hidden="true" class="pointer-events-none absolute -translate-x-[4px] -translate-y-[4px] text-(--agent) drop-shadow-sm [&_path]:fill-bg" style:left={`${slots.agentPointer.x * scale}px`} style:top={`${slots.agentPointer.y * scale}px`}><Icon name="mouse-pointer-2" size={22} /></span>
					{/if}
				</div>
			{/if}
			<div data-testid="browser-ring" data-driver={driver.driver} aria-hidden="true" class="pointer-events-none absolute inset-0 inset-ring-2 {agentDrives ? 'inset-ring-(--agent)/75' : 'inset-ring-accent/75'}"></div>
		</div>
	</div>
{:else}
	<p class="m-auto text-sm text-text-muted">No browser tabs are open.</p>
{/if}
