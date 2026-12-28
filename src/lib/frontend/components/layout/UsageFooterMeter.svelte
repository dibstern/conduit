<script lang="ts">
	import SheetChrome from "../ui/SheetChrome.svelte";
	import { routeMachine } from "../../stores/router.svelte.js";
	import { flushSync } from "svelte";
	import { usageClock } from "../../stores/usage.svelte.js";
	const clock = $derived(usageClock());
	import type { UsageReading, UsageWindow } from "../../../contracts/limit-recovery.js";
	import { getProviderDriver } from "../../../contracts/provider-instance.js";
	import { DISMISS_FRACTION, FLICK_PX_PER_MS, placeSheet } from "../../actions/drag-to-dismiss.js";
	import { applyInstanceListResponse, getInstanceById } from "../../stores/instance.svelte.js";
	import { findSession, sessionState } from "../../stores/session.svelte.js";
	import { setUsageFooterCollapsed, uiState } from "../../stores/ui.svelte.js";
	import { composerAccountId, orderedUsageAccounts, viewedUsage } from "../../stores/usage.svelte.js";
	const usageState = $derived(viewedUsage());
	import { usageDisplay, usageResetTime } from "../../utils/continuation.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import HarnessLogo from "../model/HarnessLogo.svelte";
	import AccountDot from "../ui/AccountDot.svelte";
	import Dialog from "../ui/Dialog.svelte";
	import Icon from "../ui/Icon.svelte";
	import QuotaMeter from "../ui/QuotaMeter.svelte";
	import TextButton from "../ui/TextButton.svelte";
	import { openSettings } from "./chrome-actions.js";

	let { phone = false, height = $bindable(0) }: { phone?: boolean; height?: number } = $props();

	const harnesses = ["claude", "codex", "cursor"] as const;
	const harnessLabels = { claude: "Claude", codex: "Codex", cursor: "Cursor" } as const;
	const windowLabels = { five_hour: "5h", seven_day: "Week", month: "Month" } as const;
	type WindowKind = keyof typeof windowLabels;
	const kinds: readonly WindowKind[] = ["five_hour", "seven_day", "month"];
	const currentAccount = $derived(composerAccountId(sessionState.currentId ? findSession(sessionState.currentId) : undefined));
	const accounts = $derived(orderedUsageAccounts());
	// The phone docks the current account's row and any account that needs attention; the sheet has the rest.
	const docked = $derived.by(() => {
		const shown = accounts.filter((reading) => {
			if (reading.accountId === currentAccount) return true;
			const { level } = usageDisplay(reading, usageState.limits.warnAt, clock.now);
			return level === "warn" || level === "limited";
		});
		return shown.length > 0 ? shown : accounts.slice(0, 1);
	});
	const folded = $derived(accounts.filter((reading) => !docked.includes(reading)));
	const single = $derived(accounts.length === 1 && groupsOf(accounts)[0]?.rows.length === 1 ? accounts.find((reading) => reading.windows.some((window) => window.kind in windowLabels)) : undefined);
	const grid = $derived(accounts.length > 1 || (accounts[0]?.harness === "codex" && !single && accounts[0].windows.length > 0));
	let sheetOpen = $state(false);
	let sheet: HTMLElement | undefined = $state();
	let dock: HTMLElement | undefined = $state();
	// The dock's grab handle promises a pull: past the slop, the sheet rises with the finger.
	const PULL_SLOP_PX = 16;
	let pull: { startY: number; lastY: number; lastTime: number; velocity: number; rising: boolean } | undefined;
	// A pull ends in a click on the dock, which must not reopen a sheet the release put away.
	let swallowClick = false;
	let defaultSaving = $state(false);
	// The desktop footer folds away the accounts the phone dock leaves out; its handle drags between the two.
	const collapsed = $derived(uiState.usageFooterCollapsed && folded.length > 0);
	const moreLabel = $derived(folded.length === 1 && folded[0] ? `+1 ${harnessLabels[folded[0].harness]} account` : `+${folded.length} more`);
	// A mouse is precise: a few pixels tell a drag from a click.
	const GRAB_SLOP_PX = 4;
	let footer: HTMLElement | undefined = $state();
	let grab: { startY: number; lastY: number; lastTime: number; velocity: number; from: number; range: number } | undefined;
	// 1 shows every account, 0 only the docked ones; set while the handle is dragged.
	let dragOpen: number | undefined = $state();
	const footerOpen = $derived(dragOpen ?? (collapsed ? 0 : 1));

	function foldsAway(accountId: string) {
		return folded.some((reading) => reading.accountId === accountId);
	}

	function grabFooter(event: PointerEvent) {
		if (!event.isPrimary || !footer) return;
		// Otherwise Chrome may start a native drag of the session link under the footer, which cancels this pointer.
		event.preventDefault();
		swallowClick = false;
		// Folded rows keep their full scrollHeight while clipped, so this is the distance the footer travels.
		const range = [...footer.querySelectorAll<HTMLElement>(".fold")].reduce((sum, element) => sum + element.scrollHeight, 0);
		grab = { startY: event.clientY, lastY: event.clientY, lastTime: event.timeStamp, velocity: 0, from: footerOpen, range };
		if (event.currentTarget instanceof Element) event.currentTarget.setPointerCapture(event.pointerId);
	}

	function dragFooter(event: PointerEvent) {
		if (!grab || grab.range === 0) return;
		const travel = grab.startY - event.clientY;
		if (dragOpen === undefined && Math.abs(travel) < GRAB_SLOP_PX) return;
		swallowClick = true;
		const elapsed = event.timeStamp - grab.lastTime;
		if (elapsed > 0) grab.velocity = (event.clientY - grab.lastY) / elapsed;
		grab.lastY = event.clientY;
		grab.lastTime = event.timeStamp;
		dragOpen = Math.min(Math.max(grab.from + travel / grab.range, 0), 1);
	}

	function releaseFooter(cancelled: boolean) {
		const ended = grab;
		grab = undefined;
		if (!ended || dragOpen === undefined) return;
		const wasOpen = ended.from === 1;
		const pulled = wasOpen ? 1 - dragOpen : dragOpen;
		const flicked = wasOpen ? ended.velocity > FLICK_PX_PER_MS : ended.velocity < -FLICK_PX_PER_MS;
		const toggles = !cancelled && (pulled > DISMISS_FRACTION || flicked);
		dragOpen = undefined;
		setUsageFooterCollapsed(toggles === wasOpen);
	}

	async function makeDefault(instanceId: string) {
		if (defaultSaving || getInstanceById(instanceId)?.isDefault) return;
		defaultSaving = true;
		try {
			const machine = routeMachine();
			if (machine) await rpc("SetDefault", { instanceId }, machine);
			else applyInstanceListResponse(await rpc("SetDefault", { instanceId }));
		} catch (error: unknown) {
			toastFailure("Failed to change default account", "warn")(error);
		} finally {
			defaultSaving = false;
		}
	}

	// The sheet folds into the dock rather than off screen: at its lowest, its top meets the dock's.
	function dockOffset() {
		if (!sheet || !dock) return 0;
		return Math.max(sheet.getBoundingClientRect().height - (innerHeight - dock.getBoundingClientRect().top), 0);
	}

	function pullDock(event: PointerEvent) {
		if (!pull) return;
		const travel = pull.startY - event.clientY - PULL_SLOP_PX;
		if (!pull.rising) {
			if (travel <= 0) return;
			pull.rising = swallowClick = true;
			// Mount the sheet now, so it is placed under the finger before the next paint.
			flushSync(() => { sheetOpen = true; });
		}
		const elapsed = event.timeStamp - pull.lastTime;
		if (elapsed > 0) pull.velocity = (event.clientY - pull.lastY) / elapsed;
		pull.lastY = event.clientY;
		pull.lastTime = event.timeStamp;
		if (sheet) placeSheet(sheet, Math.max(dockOffset() - travel, 0), dockOffset(), false);
	}

	// A tap raises the sheet out of the dock, the way a pull does.
	function openSheet() {
		flushSync(() => { sheetOpen = true; });
		if (!sheet) return;
		placeSheet(sheet, dockOffset(), dockOffset(), false);
		placeSheet(sheet, 0, dockOffset(), true);
	}

	function releaseDock(cancelled: boolean) {
		const ended = pull;
		pull = undefined;
		if (!ended?.rising || !sheet) return;
		const travel = ended.startY - ended.lastY - PULL_SLOP_PX;
		const away = dockOffset();
		const opens = !cancelled && (travel > away * DISMISS_FRACTION || ended.velocity < -FLICK_PX_PER_MS);
		const glideMs = placeSheet(sheet, opens ? 0 : away, away, true);
		if (!opens) setTimeout(() => { sheetOpen = false; }, glideMs);
	}

	function groupsOf(rows: readonly UsageReading[]) {
		return harnesses.flatMap((harness) => {
			const group = rows.filter((reading) => reading.harness === harness).flatMap((reading) => {
				const accountName = getInstanceById(reading.accountId)?.name ?? reading.accountId;
				const limitIds = harness === "codex" ? [...new Set(reading.windows.map((window) => window.limitId ?? "codex"))] : [];
				return (limitIds.length > 0 ? limitIds : ["codex"]).map((limitId) => {
					const windows = harness === "codex" ? reading.windows.filter((window) => (window.limitId ?? "codex") === limitId) : reading.windows;
					const main = limitId === "codex";
					// The reader's label is the backend limit name followed by its window duration.
					const limitName = windows.find((window) => window.label)?.label?.replace(/ (?:5h|Week|\d+m|primary|secondary)$/, "") ?? limitId;
					return {
						id: main ? reading.accountId : `${reading.accountId}-${limitId}`,
						main,
						name: main ? accountName : `${accountName} · ${limitName}`,
						reading: { ...reading, windows },
						detail: harness === "codex" ? windows.filter((window) => window.kind === "custom").map((window) => `${window.label ?? window.kind}: ${Math.round(window.utilization)}%`).join(" · ") : "",
					};
				});
			});
			if (group.length === 0) return [];
			const supported: readonly WindowKind[] = harness === "codex" ? ["five_hour", "seven_day"] : kinds;
			const columns = supported.filter((kind) => group.some((row) => row.reading.windows.some((window) => window.kind === kind)));
			return [{ harness, rows: group, columns: columns.length > 0 ? columns : harness === "cursor" ? ["month" as const] : ["five_hour" as const, "seven_day" as const] }];
		});
	}

	// Raised, the sheet's rest carries on the dock's last group rather than repeating its heading.
	const continuedHarness = $derived.by(() => {
		const above = groupsOf(docked).at(-1);
		const below = groupsOf(folded)[0];
		return above && below && above.harness === below.harness && above.columns.join() === below.columns.join() ? below.harness : undefined;
	});

	function displayWindow(reading: UsageReading, window: UsageWindow) {
		// A limited 5h window must not turn a healthy week red.
		const display = usageDisplay(reading, usageState.limits.warnAt, clock.now, window);
		if (reading.stale && display.level !== "limited") return undefined;
		const percentage = `${Math.round(window.utilization)}%`;
		return {
			...display,
			label: window.kind === "five_hour" && display.level === "limited"
				? display.label.match(/\d{1,2}:\d{2}/)?.[0] ?? percentage
				: percentage,
		};
	}
</script>

{#snippet defaultMarker(prefix: string, accountId: string)}
	{#if getInstanceById(accountId)?.isDefault}
		<span data-testid="{prefix}-default-{accountId}" class="shrink-0 text-text-muted" title="Default account" aria-label="Default account"><Icon name="star" size={10} /></span>
	{/if}
{/snippet}

{#snippet cell(prefix: string, reading: UsageReading, kind: WindowKind, layout = "", rowId = reading.accountId)}
	{@const window = reading.windows.find((window) => window.kind === kind)}
	{@const display = window && reading.status !== "unknown" && reading.status !== "unavailable" ? displayWindow(reading, window) : undefined}
	{@const reset = window && usageResetTime(window.resetsAt, kind === "seven_day")}
	<span
		data-testid="{prefix}-cell-{rowId}-{kind}"
		data-level={display?.level === "limited" ? "danger" : display?.level === "warn" ? "warning" : display?.level === "ok" ? "normal" : "unknown"}
		title={reading.harness === "codex" && window ? `${window.label ?? windowLabels[kind]}: ${display ? `${Math.round(window.utilization)}%` : "—"}${reset ? ` · Resets ${reset}` : ""}` : undefined}
		class="flex min-w-0 items-center whitespace-nowrap {layout}"
	>
		<QuotaMeter
			used={display && window ? window.utilization : "unknown"}
			limited={display?.level === "limited"}
			warnAt={usageState.limits.warnAt}
			caption={display?.label ?? "—"}
			variant="usage"
			trackWidth={layout === "spanning-window" ? 88 : 26}
			gap={6}
			trackTestId="{prefix}-bar-{rowId}-{kind}"
			captionTestId="{prefix}-value-{rowId}-{kind}"
		/>
	</span>
{/snippet}

<!-- The grid of harness groups. The desktop sidebar and the phone dock never
     show together, so they share test ids; the sheet opens over the dock. -->
{#snippet meter(rows: readonly UsageReading[], prefix: "usage-footer" | "usage-sheet", size: "sidebar" | "phone", continues?: string)}
	{@const rowClass = "account-row px-[6px]"}
	{#each groupsOf(rows) as group, groupIndex (group.harness)}
		<!-- Only the desktop footer folds; a group goes with its last row. -->
		{@const groupFolds = size === "sidebar" && group.rows.every((row) => foldsAway(row.reading.accountId))}
		<div data-testid="{prefix}-group-{group.harness}" class="meter-group w-full {groupIndex > 0 ? (groupFolds ? 'fold-gap' : 'mt-[6px]') : ''}">
			{#if group.harness !== continues && (size === "sidebar" || prefix === "usage-sheet" || accounts.length === 1)}
				<div class:fold={groupFolds} class:fold-heading={groupFolds} inert={groupFolds && collapsed}>
				<div class="{rowClass} grid items-center gap-[6px] text-text-dimmer {size === 'sidebar' ? 'h-[22px] text-[11.5px]' : 'h-[28px] text-[12.5px]'}">
					<span data-testid="{prefix}-heading-{group.harness}" class="font-semibold text-text-secondary">{harnessLabels[group.harness]}</span>
					{#each group.columns as kind, index (kind)}
						<span data-testid="{prefix}-column-{group.harness}-{kind}" class="{group.columns.length === 1 ? 'spanning-window' : index === 1 ? 'second-window' : ''}">{windowLabels[kind]}</span>
					{/each}
				</div>
				</div>
			{/if}
			{#each group.rows as row (row.id)}
				{@const reading = row.reading}
				<!-- data-default retains the current-account highlight; the star uses the instance's isDefault. -->
				{@const isDefault = reading.accountId === currentAccount}
				{@const accountName = getInstanceById(reading.accountId)?.name ?? reading.accountId}
				{@const interactive = size === "sidebar" || prefix === "usage-sheet"}
				<!-- A row sets only its own group's default; an OpenCode server's Codex reading stays read-only. -->
				{@const accountDriver = getInstanceById(reading.accountId)?.driver}
				{@const canSelect = interactive && accountDriver === group.harness && getProviderDriver(accountDriver)?.defaultAccountSource === "selection"}
				{#snippet rowContent()}
					<span class="flex min-w-0 items-center gap-[6px]">
						<HarnessLogo driver={getInstanceById(reading.accountId)?.driver ?? reading.harness} instanceId={reading.accountId} size={15} aligned data-testid="{prefix}-logo-{row.id}" />
						<span data-testid="{prefix}-name-{row.id}" class="min-w-0 truncate {isDefault ? 'text-text' : 'text-text-secondary'}">{row.name}</span>
						{#if row.main}{@render defaultMarker(prefix, reading.accountId)}{/if}
					</span>
					{#each group.columns as kind, index (kind)}
						{@render cell(prefix, reading, kind, group.columns.length === 1 ? 'spanning-window' : index === 1 ? 'second-window' : '', row.id)}
					{/each}
				{/snippet}
				{@const rowFolds = size === "sidebar" && foldsAway(reading.accountId)}
				<div class:fold={rowFolds} class:fold-row={rowFolds} inert={rowFolds && collapsed}>
				{#if canSelect}
					<TextButton tone="inherit" data-testid="{prefix}-row-{row.id}" data-default={isDefault} title={[isDefault ? "Current account" : "", row.detail].filter(Boolean).join(" · ") || undefined} aria-label="Make {accountName} the default {harnessLabels[group.harness]} account" onclick={() => makeDefault(reading.accountId)} class="{rowClass} grid w-full items-center gap-[6px] rounded-[7px] text-left {prefix === 'usage-sheet' ? 'h-[34px] text-[14px]' : size === 'phone' ? 'h-[30px] text-[13px]' : 'h-[24px] text-[12px]'} {isDefault ? 'bg-chip' : ''}">
						{@render rowContent()}
					</TextButton>
				{:else}
					<div data-testid="{prefix}-row-{row.id}" data-default={isDefault} title={[isDefault ? "Current account" : "", row.detail].filter(Boolean).join(" · ") || undefined} class="{rowClass} grid w-full items-center gap-[6px] rounded-[7px] text-left {prefix === 'usage-sheet' ? 'h-[34px] text-[14px]' : size === 'phone' ? 'h-[30px] text-[13px]' : 'h-[24px] text-[12px]'} {isDefault ? 'bg-chip' : ''}">
						{@render rowContent()}
					</div>
				{/if}
				</div>
			{/each}
		</div>
	{/each}
{/snippet}

<!-- The dock and sheet share account contents; sheet chrome is owned separately. -->
{#snippet peek(prefix: "usage-footer" | "usage-sheet")}
	{@const morePrefix = prefix === "usage-footer" ? "usage-phone" : "usage-sheet"}
	{#if prefix === "usage-footer"}<span aria-hidden="true" class="mx-auto mt-[-4px] mb-[8px] h-[5px] w-[36px] rounded-full bg-border-chip"></span>{/if}
	{@render meter(docked, prefix, "phone")}
	{#if folded.length > 0}
		<!-- Its height is the distance the sheet's rest slides up to close the gap it leaves. -->
		<span data-testid="{morePrefix}-more" aria-hidden={prefix === "usage-sheet" || undefined} class="flex h-[28px] items-center gap-[6px] px-[6px] text-[12.5px] text-text-dimmer {prefix === 'usage-sheet' ? 'sheet-fades' : ''}">
			<span data-testid="{morePrefix}-more-count">{moreLabel}</span>
			{#each folded as reading (reading.accountId)}
				<AccountDot instanceId={reading.accountId} size={6} data-testid="{morePrefix}-folded-{reading.accountId}" />
			{/each}
			<span class="ml-auto"><Icon name="chevron-right" size={13} /></span>
		</span>
	{/if}
{/snippet}

{#snippet singleLine(columnPrefix: string)}
	{#if single}
		<span data-testid="usage-footer-harness" class="mr-auto font-semibold text-text-secondary">{harnessLabels[single.harness]}</span>
		{#each kinds.filter((kind) => single.windows.some((window) => window.kind === kind)) as kind, index (kind)}
			<span class="flex min-w-0 items-center gap-[5px] {index === 1 ? 'second-window' : ''}">
				<span data-testid="{columnPrefix}-{kind}" class="text-text-dimmer">{windowLabels[kind]}</span>
				{@render cell("usage-footer", single, kind)}
			</span>
		{/each}
	{/if}
{/snippet}

{#if phone}
	<div
		id="usage-footer-phone"
		bind:this={dock}
		data-testid="usage-footer-phone"
		bind:clientHeight={height}
		style:display={grid || single ? undefined : "none"}
		class="usage-phone-dock shrink-0 rounded-t-[18px] border-t border-border-subtle bg-sidebar-bg px-[12px] pt-[12px] text-[13px]"
	>
		{#if single}
			<TextButton tone="inherit" data-testid="usage-phone-single" aria-label="Open Usage settings" onclick={() => openSettings("usage")} class="flex min-h-[44px] w-full items-center gap-[8px] whitespace-nowrap px-[6px] text-left text-[11.5px]">
				{@render singleLine("usage-phone-column")}
			</TextButton>
		{:else if grid}
			<TextButton
				tone="inherit"
				data-testid="usage-phone-dock"
				aria-label="Show usage for every account"
				aria-haspopup="dialog"
				onclick={() => {
					if (swallowClick) swallowClick = false;
					else openSheet();
				}}
				onpointerdown={(event: PointerEvent) => {
					if (!event.isPrimary) return;
					swallowClick = false;
					pull = { startY: event.clientY, lastY: event.clientY, lastTime: event.timeStamp, velocity: 0, rising: false };
					// A mouse keeps reporting once it leaves the dock; a finger is captured already.
					if (event.currentTarget instanceof Element) event.currentTarget.setPointerCapture(event.pointerId);
				}}
				onpointermove={pullDock}
				onpointerup={() => releaseDock(false)}
				onpointercancel={() => releaseDock(true)}
				class="flex w-full touch-none flex-col text-left"
			>
				{@render peek("usage-footer")}
			</TextButton>
		{/if}
	</div>
	<Dialog open={sheetOpen} onclose={() => { sheetOpen = false; }} placement="sheet" bind:sheetElement={sheet} sheetDismissOffset={dockOffset} ariaLabel="Usage" returnFocus={() => document.querySelector<HTMLElement>('[data-testid="usage-phone-dock"]')}>
			<SheetChrome data-testid="usage-sheet" bottomPadding={16} class="text-[10.5px]" bodyClass="px-[4px]">
				{@render peek("usage-sheet")}
				<div class={folded.length > 0 ? "sheet-rest" : undefined}>
					{@render meter(folded, "usage-sheet", "phone", continuedHarness)}
					<div class="mx-[6px] mt-[10px] flex items-center justify-between border-t border-border-subtle pt-[8px] text-[12.5px] text-text-muted">
						<span>{accounts.length} {accounts.length === 1 ? "account" : "accounts"}</span>
						<TextButton tone="accent" data-testid="usage-sheet-settings" onclick={() => { sheetOpen = false; openSettings("usage"); }} class="min-h-[44px] font-medium">Usage settings ›</TextButton>
					</div>
				</div>
			</SheetChrome>
	</Dialog>
{:else if single || grid}
	<div
		bind:this={footer}
		data-testid="usage-footer-meter"
		data-collapsed={collapsed}
		style:--usage-open={footerOpen}
		class:folding={dragOpen !== undefined}
		class="flex shrink-0 flex-col border-t border-border-subtle px-[8px] {single || folded.length === 0 ? 'pt-[8px]' : ''} pb-[10px] text-left text-[12px]"
	>
		{#if !single && folded.length > 0}
			<!-- Like the phone dock's grab handle: drag it, or click it, to fold the accounts that need no attention. -->
			<TextButton
				tone="inherit"
				data-testid="usage-footer-handle"
				aria-label={collapsed ? "Show usage for every account" : "Fold usage to the current account"}
				aria-expanded={!collapsed}
				onclick={() => {
					if (swallowClick) swallowClick = false;
					else setUsageFooterCollapsed(!collapsed);
				}}
				onpointerdown={grabFooter}
				onpointermove={dragFooter}
				onpointerup={() => releaseFooter(false)}
				onpointercancel={() => releaseFooter(true)}
				class="flex h-[14px] w-full shrink-0 cursor-grab touch-none items-center justify-center"
			>
				<span aria-hidden="true" class="h-[4px] w-[32px] rounded-full bg-border-chip"></span>
			</TextButton>
		{/if}
		{#if single}
			<!-- A lone account is already its harness default, so the row is not a button. -->
			<div data-testid="usage-footer-single" class="flex h-[26px] items-center gap-[8px] whitespace-nowrap px-[6px] text-[11.5px]">
				{@render singleLine(`usage-footer-column-${single.harness}`)}
				{@render defaultMarker("usage-footer", single.accountId)}
			</div>
		{:else}
			{@render meter(accounts, "usage-footer", "sidebar")}
		{/if}
		<div class="mt-[6px] flex items-center">
			{#if !single && folded.length > 0}
				<span class="more-summary min-w-0" inert={!collapsed}>
					<TextButton tone="dimmer" data-testid="usage-footer-more" onclick={() => setUsageFooterCollapsed(false)} class="flex max-w-full items-center gap-[6px] px-[6px] text-[11.5px]">
						<span data-testid="usage-footer-more-count" class="truncate">{moreLabel}</span>
						{#each folded as reading (reading.accountId)}
							<AccountDot instanceId={reading.accountId} size={6} data-testid="usage-footer-folded-{reading.accountId}" />
						{/each}
					</TextButton>
				</span>
			{/if}
			<TextButton tone="accent" data-testid="usage-footer-settings" onclick={() => openSettings("usage")} class="ml-auto shrink-0 px-[6px] text-[11.5px]">Usage settings ›</TextButton>
		</div>
	</div>
{/if}

<style>
	/* The page runs under the home indicator (viewport-fit=cover), so the dock
	   pads past it to the bottom edge. */
	.usage-phone-dock {
		padding-bottom: calc(24px + env(safe-area-inset-bottom, 0px));
	}

	/* Rows can be TextButtons, whose root misses this component's scoped class. */
	.meter-group :global(.account-row) {
		grid-template-columns: minmax(0, 1fr) 66px 62px;
	}

	.spanning-window {
		grid-column: span 2;
	}

	/* --usage-open runs from 1 (every account) to 0 (docked accounts only).
	   Row and heading heights match their h-[24px] and h-[22px] classes. */
	.fold {
		overflow: hidden;
		opacity: var(--usage-open);
	}
	.fold-heading {
		height: calc(var(--usage-open) * 22px);
	}
	.fold-row {
		height: calc(var(--usage-open) * 24px);
	}
	.fold-gap {
		margin-top: calc(var(--usage-open) * 6px);
	}
	.more-summary {
		opacity: calc(1 - var(--usage-open));
	}
	.fold,
	.fold-gap,
	.more-summary {
		transition-property: height, margin-top, opacity;
		transition-duration: 220ms;
		transition-timing-function: cubic-bezier(0.32, 0.72, 0, 1);
	}
	.folding :is(.fold, .fold-gap, .more-summary) {
		transition: none;
	}
	@media (prefers-reduced-motion: reduce) {
		.fold,
		.fold-gap,
		.more-summary {
			transition: none;
		}
	}

	/* The "+N more" line only makes sense folded: as the sheet rises it fades,
	   and the rest of the accounts slide up into its place, so the raised sheet
	   reads as one list. It is gone a third of the way up, before the rows
	   sliding over it get close. */
	.sheet-fades {
		opacity: calc(1 - 3 * var(--sheet-raised, 1));
		transition: opacity var(--sheet-transition, 0s);
	}

	.sheet-rest {
		translate: 0 calc(var(--sheet-raised, 1) * -28px);
		transition: translate var(--sheet-transition, 0s);
	}

	@container sidebar (width < 210px) {
		.meter-group :global(.account-row) {
			grid-template-columns: minmax(0, 1fr) 66px;
		}
		.second-window {
			display: none;
		}
		.spanning-window {
			grid-column: 2 / -1;
		}
	}
</style>
