import {
	DEFAULT_USAGE_LIMITS,
	type UsageReading,
} from "../../contracts/limit-recovery.js";
import { DEFAULT_TERMINAL_KEYS } from "../../contracts/terminal-keys.js";
import type { PublicDaemonSettings } from "../../contracts/ws-rpc.js";
import type { Machine } from "../transport/environments.svelte.js";

/** Each daemon settings frame replaces the public settings whole. */
export const daemonSettings = $state({
	settings: null as PublicDaemonSettings | null,
});

// A pane and the active session can share this feed. End it on the last release or connection loss.
export class MachineSettings {
	settings = $state<PublicDaemonSettings | null>(null);
	readonly usage = $state({
		readings: [] as readonly UsageReading[],
		limits: DEFAULT_USAGE_LIMITS,
	});
	terminalKeys = $state(DEFAULT_TERMINAL_KEYS);
	terminalKeysRevision = 0;
	private leases = 0;
	private readonly lifetime = new AbortController();
	acquire(machine: Machine) {
		if (this.leases++ === 0) {
			void machine.observe(
				AbortSignal.any([machine.signal, this.lifetime.signal]),
				(subscriptions, follow) => [
					follow(subscriptions.daemonSettings(), (settings) => {
						this.settings = settings;
						this.usage.limits = settings.usageLimits;
					}),
					...(machine.rights?.diagnostics
						? [
								follow(subscriptions.usage(), (frame) => {
									this.usage.readings = frame.readings;
								}),
							]
						: []),
				],
			);
		}
		return () => {
			if (--this.leases === 0) {
				this.lifetime.abort();
				if (machine.settings === this) machine.settings = new MachineSettings();
			}
		};
	}
}
