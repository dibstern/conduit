<script lang="ts">
	import { useSettings } from "../../stores/settings-target.svelte.js";
	const target = useSettings();
	const maintain = $derived(!target.machine || target.machine.rights?.maintenance);
	const configure = $derived(!target.machine || target.machine.rights?.administrative);
	const { daemonSettings, pageTools, rpc } = target;
	import { PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS } from "../../../contracts/page-constants.js";
	import { clock } from "../../stores/clock.svelte.js";
	import { sessionViewState } from "../../stores/session-view.svelte.js";
	import { failureLine } from "../../transport/rpc-errors.js";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import SettingsGroup from "../ui/SettingsGroup.svelte";
	import SettingsRow from "../ui/SettingsRow.svelte";
	import TextInput from "../ui/TextInput.svelte";

	type Tone = "chip" | "accent" | "warning" | "success" | "error";
	type Browser = { badges: ReadonlyArray<readonly [Tone, string]>; description: string; error?: boolean; percent?: number };

	const settings = $derived(pageTools.settings);
	const on = $derived(daemonSettings.settings?.pageTools ?? false);
	const browserToolsOn = $derived(daemonSettings.settings?.browserTools ?? false);
	const megabytes = (bytes: number) => Math.round(bytes / 1e6);
	const startsIn = (at: number) => {
		const seconds = Math.max(0, Math.round((at - (target.machine?.clock ?? clock).now) / 1000));
		return seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
	};
	const describe = ({ browser, bundled: { version, bytes } }: NonNullable<typeof pageTools.settings>): Browser => {
		const shell = `chrome-headless-shell ${version}`;
		switch (browser.state) {
			case "not-installed":
				return { badges: [["chip", "Not installed"]], description: `Downloads chrome-headless-shell${bytes === null ? "" : ` (about ${megabytes(bytes)} MB)`} in the background when the server starts.` };
			case "waiting":
				return { badges: [["chip", "Waiting"]], description: "Another conduit server on this computer is installing it." };
			case "downloading": {
				const percent = Math.floor((browser.receivedBytes * 100) / browser.totalBytes);
				return { badges: [["accent", "Downloading"]], description: `${shell} · ${megabytes(browser.receivedBytes)} of ${megabytes(browser.totalBytes)} MB`, percent };
			}
			case "unpacking":
				return { badges: [["accent", "Installing"]], description: `${shell} · unpacking` };
			case "ready":
				return { badges: [["success", "Ready"]], description: `chrome-headless-shell ${browser.version} · Chrome for Testing · SHA-256 verified` };
			case "failed":
				if (browser.failures === 0) return { badges: [["error", "Failed"]], description: browser.reason, error: true };
				if (browser.nextAttemptAt !== null)
					return { badges: [["warning", "Retrying"]], description: `Download failed: ${browser.reason}. Attempt ${browser.failures + 1} of ${PAGE_BROWSER_INSTALL_RETRY_DELAYS_MS.length + 1} starts in ${startsIn(browser.nextAttemptAt)}.` };
				return { badges: [["error", "Failed"]], description: `Download failed ${browser.failures === 1 ? "once" : `${browser.failures} times`}: ${browser.reason}. Page and browser tools are unavailable until it installs.`, error: true };
			case "custom":
				return browser.runnable
					? { badges: [["success", "Ready"], ["chip", "Custom"]], description: "Uses the browser at your path." }
					: { badges: [["error", "Not found"]], description: `Nothing runnable at ${browser.executable}. Fix the path, or clear it to use the bundled browser.`, error: true };
		}
	};
	const browser = $derived(settings === null ? null : describe(settings));
	const canRetry = $derived(settings?.browser.state === "failed" && settings.browser.nextAttemptAt === null);
	const badPath = $derived(settings?.browser.state === "custom" && !settings.browser.runnable);

	let saving = $state(false);
	let error = $state<string | null>(null);

	async function save(request: () => Promise<unknown>, fallback: string): Promise<void> {
		if (saving) return;
		saving = true;
		error = null;
		try {
			await request();
		} catch (cause) {
			error = failureLine(cause, fallback);
		} finally {
			saving = false;
		}
	}
</script>

{#snippet pathField()}
	<TextInput
		id="server-page-browser-path"
		data-testid="server-page-browser-path"
		class="w-full font-mono md:w-[300px]"
		value={daemonSettings.settings?.pageBrowserPath ?? ""}
		placeholder="Use the bundled browser"
		autocomplete="off"
		spellcheck={false}
		invalid={badPath}
		disabled={!maintain || daemonSettings.settings === null || saving}
		onchange={(event) => { const path = event.currentTarget.value; void save(() => rpc("SetPageBrowserPath", { path }), "Could not save the browser path. Try again."); }}
	/>
{/snippet}

<SettingsGroup id="server-page-tools" title="Page tools" testId="server-page-tools-settings">
	<SettingsRow
		label="Page tools"
		icon="app-window"
		ariaLabel="Toggle page tools"
		description="Agents can check HTML pages in a browser and show them in chat."
		checked={on}
		disabled={!configure || daemonSettings.settings === null || saving}
		onchange={() => void save(() => rpc("SetPageTools", { enabled: !on }), "Could not change page tools. Try again.")}
	/>
	<SettingsRow
		label="Browser tools"
		icon="mouse-pointer-2"
		ariaLabel="Toggle browser tools"
		description="Agents can open, read and close tabs on their session's dev servers."
		checked={browserToolsOn}
		disabled={!configure || daemonSettings.settings === null || saving}
		onchange={() => void save(() => rpc("SetBrowserTools", { enabled: !browserToolsOn }), "Could not change browser tools. Try again.")}
	/>
	<!-- The browser installs whatever the switches say, so its row always shows the install. -->
	<div data-testid="server-page-browser">
		<SettingsRow label="Browser" icon="globe" description={browser?.description ?? "Loading browser status…"} descriptionTone={browser?.error ? "error" : "neutral"}>
			{#snippet labelSuffix()}
				<span class="inline-flex gap-1">
					{#each browser?.badges ?? [] as [tone, text] (text)}<Badge variant={tone} size="status" data-testid="server-page-browser-badge">{text}</Badge>{/each}
				</span>
			{/snippet}
			{#snippet detail()}
				{#if browser?.percent !== undefined}
					<span role="progressbar" aria-label="Browser download" aria-valuenow={browser.percent} class="mt-[7px] block h-1 max-w-[360px] overflow-hidden rounded-[2px] bg-chip">
						<span class="block h-full rounded-[2px] bg-accent" style:width="{browser.percent}%"></span>
					</span>
				{/if}
			{/snippet}
			{#snippet control()}
				{#if browser?.percent !== undefined}
					<span class="font-mono text-[12px] text-text-muted">{browser.percent}%</span>
				{:else if canRetry && maintain}
					<Button touchTarget variant="settings" size="content" icon="refresh-cw" iconSize={13} data-testid="server-page-browser-retry" disabled={saving} onclick={() => void save(() => rpc("RetryPageBrowserInstall", {}), "Could not retry the download. Try again.")}>Retry</Button>
				{/if}
			{/snippet}
		</SettingsRow>
	</div>
	{#if sessionViewState.compact}
		<SettingsRow label="Custom browser path" icon="folder" labelFor="server-page-browser-path">
			{#snippet detail()}<span class="mt-2 flex">{@render pathField()}</span>{/snippet}
		</SettingsRow>
	{:else}
		<SettingsRow label="Custom browser path" icon="folder" labelFor="server-page-browser-path" description="Leave empty to use the bundled browser." control={pathField} />
	{/if}
	{#if error}<p data-testid="server-page-tools-error" role="alert" class="px-3 py-2 text-[12px] text-error">{error}</p>{/if}
</SettingsGroup>
