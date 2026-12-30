// Browser state is keyed by the installation and the device grant that
// supplied it. A copied URL carries only the stable installation. Wire IDs
// stay local to a daemon. Re-pairing cannot retarget an old callback.
import { Effect } from "effect";
import { SvelteMap } from "svelte/reactivity";
import type { EnvironmentRights } from "../../contracts/environment.js";
import type { RootMessage, RootTaskRun } from "../../contracts/root-tasks.js";
import type { InputDraftKey } from "../../contracts/ws-rpc.js";
import type { Machine } from "../transport/environments.svelte.js";
import type { Profile } from "../transport/pairing.js";
import type { WsRpcClients } from "../transport/shared-client.js";
import type { Change } from "../transport/subscription-state.js";
import type { SessionInfo } from "../types.js";

// The router and transport both read the live registry. Keep socket setup
// and the clock's connection effects out of route parsing.
export const machines = new SvelteMap<string, Machine>();
type Owner = Pick<Profile, "environmentId" | "grantId">;
export function scopedId(owner: Owner, id: string) {
	return `~${owner.environmentId}~${owner.grantId}~${id}`;
}
export function sessionRef(key: string) {
	const match = /^~([a-f0-9-]{36})~([a-f0-9-]{36})~(.+)$/s.exec(key);
	if (!match) return;
	const [, environmentId, grantId, id] = match;
	if (environmentId && grantId && id) return { environmentId, grantId, id };
	return undefined;
}
export const localId = (key: string) => sessionRef(key)?.id ?? key;

export function machineFor(ref: Owner) {
	const machine = machines.get(ref.environmentId);
	return machine?.profile.grantId === ref.grantId ? machine : undefined;
}
/**
 * The name to show for a paired computer. One nobody renamed is known by its
 * full address, which shortens to the host's first part, with the port when
 * another server would otherwise read the same.
 */
export function computerName(machine: Machine): string {
	const { origin, name } = machine.profile;
	if (name !== new URL(origin).host) return name;
	const short = shortHost(origin);
	const shared = [
		location.origin,
		...Array.from(machines.values(), (other) => other.profile.origin),
	].some((other) => other !== origin && shortHost(other) === short);
	const { port } = new URL(origin);
	return shared && port ? `${short}:${port}` : short;
}
function shortHost(origin: string): string {
	const { hostname } = new URL(origin);
	// An IP address has no shorter form.
	return /^[\d.]+$|^\[/.test(hostname)
		? hostname
		: (hostname.split(".")[0] ?? hostname);
}
export function allowsTool(
	key: string | undefined,
	permission: keyof EnvironmentRights,
) {
	const ref = key && sessionRef(key);
	if (!ref) return true;
	return machineFor(ref)?.rights?.[permission] === true;
}
export function ownerOf(key: string): Machine | undefined {
	const ref = sessionRef(key);
	if (!ref) return;
	const machine = machineFor(ref);
	if (!machine) throw new DOMException("Machine removed", "AbortError");
	return machine;
}
export function projectSockets(
	clients: WsRpcClients["Service"],
	address: string | { sessionId: string },
) {
	// Daemon-wide feeds need the session's connection but no project slug.
	const project = typeof address === "string" ? address : "";
	const machine = ownerOf(
		typeof address === "string" ? address : address.sessionId,
	);
	return machine
		? Effect.promise(() => machine.forProject(localId(project)))
		: clients.forProject(project);
}
export function wireDraft(key: InputDraftKey, map = localId): InputDraftKey {
	return "draft" in key
		? { draft: map(key.draft) }
		: { session: map(key.session) };
}
// Schema.optional permits an explicit undefined. Browser records use
// exact optional properties, so absent wire values must stay absent.
export function presentFields<T extends object>(row: T) {
	return Object.fromEntries(
		Object.entries(row).filter(([, value]) => value !== undefined),
	) as {
		[K in keyof T]: Exclude<T[K], undefined>;
	};
}
export function ownedKeys(keys: Iterable<string>, prefix: string) {
	return Array.from(keys).filter((id) => id.startsWith(prefix));
}
export function clearOwned(
	index: { keys(): Iterable<string>; delete(id: string): boolean },
	prefix: string,
) {
	for (const id of ownedKeys(index.keys(), prefix)) index.delete(id);
}
export function scopeFields<T extends object>(
	owner: Owner,
	row: T,
	...keys: string[]
): T {
	const next = { ...row };
	for (const key of keys) {
		const value: unknown = Reflect.get(row, key);
		if (typeof value === "string")
			Object.assign(next, { [key]: scopedId(owner, value) });
	}
	return next;
}
export function scopedRow(owner: Owner, row: SessionInfo): SessionInfo {
	return scopeFields(owner, row, "id", "projectSlug", "parentID");
}
/** A paired computer's root message under this browser's keys: its root, its rows and their Child Sessions. */
export function scopedRoot(owner: Owner, message: RootMessage): RootMessage {
	const scopedRun = (run: RootTaskRun) =>
		scopeFields(owner, run, "childSessionId");
	return {
		rootId: scopedId(owner, message.rootId),
		open: message.open.map(scopedRun),
		ended: message.ended.map(scopedRun),
		statuses: Object.fromEntries(
			Object.entries(message.statuses).map(([id, status]) => [
				scopedId(owner, id),
				status,
			]),
		),
	};
}
const scopedItems = <T>(change: Change<T>, scope: (item: T) => T): Change<T> =>
	change._tag === "snapshot"
		? { ...change, rows: change.rows.map(scope) }
		: change._tag === "upsert"
			? { ...change, item: scope(change.item) }
			: change;
/** The viewed session's root stream, keyed as its connection's. */
export function rootChange(
	sessionId: string,
	change: Change<RootMessage>,
): Change<RootMessage> {
	const ref = sessionRef(sessionId);
	return ref ? scopedItems(change, (row) => scopedRoot(ref, row)) : change;
}
export function familyChange(
	project: string,
	change: Change<SessionInfo>,
): Change<SessionInfo> {
	const ref = sessionRef(project);
	if (!ref) return change;
	if (change._tag === "remove")
		return scopeFields(ref, change, "id", "projectSlug", "returnedTo");
	return scopedItems(change, (row) => scopedRow(ref, row));
}
