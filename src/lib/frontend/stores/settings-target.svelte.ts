import { getContext, setContext } from "svelte";
import { getProviderDriver } from "../../contracts/provider-instance.js";
import type { Machine } from "../transport/environments.svelte.js";
import { rpc } from "../transport/ws-rpc-client.js";
import * as cursor from "./cursor-auth.svelte.js";
import { daemonSettings } from "./daemon-settings.svelte.js";
import * as accounts from "./instance.svelte.js";
import { pageTools } from "./page-tools.svelte.js";
import { projectState } from "./project-state.svelte.js";
import * as server from "./server-status.svelte.js";
import { orderedSettingsUsageAccounts, usageState } from "./usage.svelte.js";

const key = Symbol("settings");
function localSettings() {
	return {
		rpc,
		daemonSettings,
		pageTools,
		terminal: projectState,
		usageState,
		scans: accounts,
		auth: cursor.localCursor,
		server,
		getCachedInstances: accounts.getCachedInstances,
		applyInstanceListResponse: accounts.applyInstanceListResponse,
		observe: () => undefined,
	};
}
function remoteSettings(machine: Machine) {
	const epoch = machine.signal;
	const call: typeof rpc = async (tag, payload) => {
		epoch.throwIfAborted();
		return rpc(tag, payload, machine);
	};
	const pages = $state<typeof pageTools>({ settings: null });
	const scans = accounts.scanControls();
	const instances = $derived(
		machine.accounts ? accounts.projectInstances(machine.accounts, []) : [],
	);
	function observe() {
		const release = machine.settings.acquire(machine);
		const lifetime = new AbortController();
		void machine.observe(
			AbortSignal.any([epoch, lifetime.signal]),
			(subscriptions, follow) => [
				follow(subscriptions.pageTools(), (settings) => {
					pages.settings = settings;
				}),
			],
		);
		return () => {
			lifetime.abort();
			release();
			scans.resetScan();
		};
	}
	return {
		rpc: call,
		observe,
		daemonSettings: machine.settings,
		pageTools: pages,
		terminal: machine.settings,
		usageState: machine.settings.usage,
		scans,
		auth: cursor.pairedCursor(machine),
		server: server.serverControls(call),
		getCachedInstances: () => instances,
		// Only the subscription may supply a remote snapshot. Mutation replies can lag it.
		applyInstanceListResponse: () => {},
	};
}
export function settingsTarget(machine?: Machine) {
	const api = machine ? remoteSettings(machine) : localSettings();
	const usage = api.usageState;
	const getInstanceById = (id: string | null | undefined) =>
		api.getCachedInstances().find((item) => item.id === id);
	function getDriverTraits(driver: string | undefined) {
		if (!driver) return;
		const traits = machine
			? machine.accounts?.providerTraits
			: accounts.instanceState.providerTraits;
		return traits?.[driver] ?? getProviderDriver(driver);
	}
	return {
		...api,
		machine,
		applyUsageLimitsSetting: (limits: typeof usage.limits) => {
			usage.limits = limits;
		},
		orderedSettingsUsageAccounts: () =>
			orderedSettingsUsageAccounts(
				usage,
				api.getCachedInstances(),
				getDriverTraits,
			),
		getDriverTraits,
		getInstanceById,
		getInstanceTraits: (id: string | null | undefined) => {
			const item = getInstanceById(id);
			return item ? getDriverTraits(item.driver ?? "opencode") : undefined;
		},
	};
}
export type SettingsTarget = ReturnType<typeof settingsTarget>;
export function provideSettings(machine: Machine | undefined) {
	return setContext(key, settingsTarget(machine));
}
export function useSettings() {
	return getContext<SettingsTarget | undefined>(key) ?? settingsTarget();
}
