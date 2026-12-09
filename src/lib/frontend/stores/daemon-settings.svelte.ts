import type { PublicDaemonSettings } from "../../contracts/ws-rpc.js";

/** Each daemon settings frame replaces the public settings whole. */
export const daemonSettings = $state({
	settings: null as PublicDaemonSettings | null,
});
