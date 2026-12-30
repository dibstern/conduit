// A paired installation owns its connections and projections until removed.
// The map is shared by settings and every sidebar. Views never acquire feeds.
import { Effect, Schema, Stream } from "effect";
import {
	devicePermissions,
	type EnvironmentRights,
	instanceReaders,
	serveOrigin,
} from "../../contracts/environment.js";
import type {
	DraftListItem,
	InstanceListResponse,
	ServerStatus,
	WsRpcError,
} from "../../contracts/ws-rpc.js";
import {
	applyListedRoots,
	keepListedRoots,
	type ListedRoots,
} from "../../root-tasks.js";
import { type Approval, WS_PROTOCOL_VERSION } from "../../shared-types.js";
import { applyAlert } from "../stores/alerts.js";
import { receiveBrowserTabs } from "../stores/browser-tabs.svelte.js";
import { clock, HostClock, serverNow } from "../stores/clock.svelte.js";
import { MachineSettings } from "../stores/daemon-settings.svelte.js";
import {
	localId,
	machines,
	scopedRoot,
	scopedRow,
} from "../stores/environment-session.svelte.js";
import type { SessionInfo } from "../types.js";
import { formatTimeAgo } from "../utils/format.js";
import {
	captureInvitation,
	type Invitation,
	Profile,
	parseInvitation,
	redeem,
	requestTicket,
} from "./pairing.js";
import { getRuntime, runTransportEffect } from "./runtime.js";
import type { ShellEnvelope } from "./session-subscription.svelte.js";
import {
	makeWsRpcUrl,
	pairedClients,
	type TrafficClass,
	type WsRpcClients,
	type WsRpcSockets,
} from "./shared-client.js";
import { emptySubscription, reduce } from "./subscription-state.js";
import { supervise } from "./supervise.js";

const prefix = "conduit.machine.";
const credentialKey = (id: string) => `conduit.grant.${id}`;
const seenKey = (id: string) => `conduit.seen.${id}`;
export { machines };
export const pairing = $state<{
	pending: Invitation | null;
	error: string;
	busy: boolean;
}>({ pending: null, error: "", busy: false });
let pending: AbortController | undefined;
export function discardInvitation() {
	pending?.abort();
	pending = undefined;
	pairing.pending = null;
	pairing.busy = false;
	pairing.error = "";
}
export function proposeInvitation(link: string) {
	discardInvitation();
	pairing.pending = parseInvitation(link, location.origin) ?? null;
	if (!pairing.pending)
		pairing.error = "This invitation is invalid or intended for another app.";
}
export function readInvitation() {
	const invite = captureInvitation(new URL(location.href), (href) =>
		history.replaceState(history.state, "", href),
	);
	if (invite) {
		discardInvitation();
		pairing.pending = invite;
	}
}
export async function acceptInvitation() {
	const invite = pairing.pending;
	if (!invite || pairing.busy) return;
	const request = new AbortController();
	pending = request;
	pairing.busy = true;
	try {
		const { origin, environmentId } = invite;
		const device = await redeem(
			invite,
			location.origin,
			request.signal,
			machines.get(environmentId)?.credentialFor(origin),
		);
		if (request.signal.aborted) return;
		const profile = {
			origin,
			environmentId,
			name: new URL(origin).host,
			grantId: device.grantId,
		};
		addMachine(profile, device.credential);
		discardInvitation();
	} catch {
		if (request.signal.aborted) return;
		pairing.error =
			"Could not pair. Check the address and request a fresh invitation.";
		pairing.busy = false;
	}
}
export const isPaired = (id: string) =>
	localStorage.getItem(prefix + id) !== null;
export function addMachine(profile: Profile, credential: string) {
	saveDevice(profile, credential);
	install(profile);
}
function saveDevice(profile: Profile, credential: string) {
	const prior = machines.get(profile.environmentId);
	localStorage.setItem(credentialKey(profile.grantId), credential);
	try {
		saveProfile(profile);
	} catch (cause) {
		localStorage.removeItem(credentialKey(profile.grantId));
		throw cause;
	}
	if (prior) localStorage.removeItem(credentialKey(prior.profile.grantId));
}
function saveProfile(profile: Profile) {
	localStorage.setItem(prefix + profile.environmentId, JSON.stringify(profile));
}
function install(profile: Profile) {
	const old = machines.get(profile.environmentId);
	if (old?.profile.grantId === profile.grantId) {
		old.profile = profile;
		return;
	}
	old?.dispose();
	const machine = new Machine(profile);
	machines.set(profile.environmentId, machine);
	void machine.start();
}
function restore(key: string) {
	const id = key.slice(prefix.length);
	const value = localStorage.getItem(key);
	if (!value) {
		machines.get(id)?.dispose();
		machines.delete(id);
		return;
	}
	const result = Schema.decodeUnknownOption(Schema.fromJsonString(Profile))(
		value,
	);
	if (result._tag === "Some" && result.value.environmentId === id)
		install(result.value);
}
function sync(e: StorageEvent) {
	if (e.key === null) disposeMachines();
	else if (e.key.startsWith(prefix)) restore(e.key);
}

export function watchMachines() {
	if (!serveOrigin(location.origin)) return;
	try {
		for (const key of Object.keys(localStorage))
			if (key.startsWith(prefix)) restore(key);
	} catch {
		pairing.error = "Machine storage unavailable.";
	}
	window.addEventListener("storage", sync);
	return () => {
		window.removeEventListener("storage", sync);
		disposeMachines();
	};
}
function disposeMachines() {
	for (const machine of machines.values()) machine.dispose();
	machines.clear();
}

type Projects = Extract<ShellEnvelope, { _tag: "projects" }>["projects"];
type Phase = "Connecting" | "Online" | "Offline" | "Incompatible" | "Revoked";
const approvalId = (row: Approval) =>
	row._tag === "permission" ? row.requestId : row.toolId;
export class Machine {
	profile: Profile;
	readonly clock = new HostClock();
	readonly lifetime = new AbortController();
	phase = $state<Phase>("Connecting");
	rights = $state.raw<Required<EnvironmentRights>>();
	projects = $state.raw<Projects>([]);
	projectOrder = $state.raw<readonly string[]>([]);
	private applied = $state.raw(emptySubscription<SessionInfo>());
	/** Its listed roots' tasks, kept like its rows while it is offline. */
	roots = $state.raw<ListedRoots>(new Map());
	private socket: WebSocket | undefined;
	private lastMessage = 0;
	private version = 0;
	private client: WsRpcSockets | undefined;
	settings = $state.raw(new MachineSettings());
	accounts = $state.raw<InstanceListResponse>();
	drafts = $state.raw<readonly DraftListItem[]>([]);
	approvals = $state.raw(emptySubscription<Approval>());
	private synchronized = false;
	private clients: WsRpcClients["Service"] | undefined;
	private connection: AbortController | undefined;
	buildId = $state<string>();
	drain = $state.raw<ServerStatus["drain"]>(null);
	/** When this tab or an earlier one last heard from the machine, to the minute. */
	lastSeen = $state<number>();
	get signal() {
		if (this.phase !== "Online" || !this.connection)
			throw new DOMException("Machine unavailable", "InvalidStateError");
		return this.connection.signal;
	}
	async forProject(slug: string): Promise<WsRpcSockets> {
		const signal = this.signal;
		if (!this.clients)
			throw new DOMException("No connection", "InvalidStateError");
		const sockets = await runTransportEffect(this.clients.forProject(slug));
		signal.throwIfAborted();
		return sockets;
	}
	async authorize(path: string, lifetime?: AbortSignal) {
		const signal = lifetime
			? AbortSignal.any([this.signal, lifetime])
			: this.signal;
		const ticket = await this.ticket(
			AbortSignal.any([signal, AbortSignal.timeout(10000)]),
			"resource",
			path,
		);
		signal.throwIfAborted();
		return { ticket, signal };
	}
	constructor(profile: Profile) {
		this.profile = $state.raw(profile);
	}
	onlineRow(id: string) {
		if (this.phase !== "Online") return;
		const row = this.rows.get(id);
		return row && scopedRow(this.profile, row);
	}
	get rows() {
		return this.applied.rows;
	}
	get id() {
		return this.profile.environmentId;
	}
	rename(name: string) {
		if (!name.trim() || this.lifetime.signal.aborted) return;
		const next = { ...this.profile, name: name.trim() };
		saveProfile(next);
		this.profile = next;
	}
	forget() {
		if (machines.get(this.id) !== this) return;
		this.dispose();
		machines.delete(this.id);
		localStorage.removeItem(credentialKey(this.profile.grantId));
		localStorage.removeItem(prefix + this.id);
		localStorage.removeItem(seenKey(this.id));
	}
	/** The phase, and for a sleeping machine how old its sessions are. */
	get status() {
		if (
			this.lastSeen === undefined ||
			!["Offline", "Connecting"].includes(this.phase)
		)
			return this.phase;
		return `${this.phase}, last seen ${formatTimeAgo(this.lastSeen, new Date(clock.now))}`;
	}
	private heard() {
		this.lastMessage = performance.now();
		const now = serverNow();
		if (this.phase !== "Online" || now - (this.lastSeen ?? 0) < 60_000) return;
		this.lastSeen = now;
		localStorage.setItem(seenKey(this.id), String(now));
	}
	dispose() {
		this.lifetime.abort();
		this.down();
		this.applied = emptySubscription();
		this.roots = new Map();
		this.projects = [];
		this.projectOrder = [];
		this.client = undefined;
		this.clients = undefined;
	}
	private down() {
		this.socket = undefined;
		this.synchronized = false;
		if (this.connection) receiveBrowserTabs([], this.profile);
		this.connection?.abort();
		this.connection = undefined;
		this.settings = new MachineSettings();
		this.accounts = undefined;
		this.drafts = [];
		this.approvals = emptySubscription();
		this.buildId = undefined;
		this.drain = null;
		this.clock.invalidate();
		this.rights = undefined;
		this.phase = "Offline";
	}
	private blocked(reason: "Revoked" | "Incompatible") {
		this.dispose();
		this.phase = reason;
		if (reason === "Revoked")
			localStorage.removeItem(credentialKey(this.profile.grantId));
	}
	credentialFor(origin: string) {
		return this.profile.origin === origin
			? localStorage.getItem(credentialKey(this.profile.grantId))
			: null;
	}
	private async ticket(
		signal: AbortSignal,
		traffic: TrafficClass | "resource",
		purpose = "rpc",
	) {
		const credential = this.credentialFor(this.profile.origin);
		if (!credential) throw new DOMException("Missing grant", "Revoked");
		const reply = await requestTicket(
			this.profile,
			credential,
			location.origin,
			signal,
			purpose,
		);
		this.lifetime.signal.throwIfAborted();
		signal.throwIfAborted();
		if (reply.grantId !== this.profile.grantId)
			throw new DOMException("Wrong device", "Incompatible");
		if (reply.version < this.version)
			throw new DOMException("Grant superseded", "AbortError");
		this.version = reply.version;
		if (traffic === "control") this.rights = devicePermissions(reply.rights);
		return reply.ticket;
	}
	private async dial(signal: AbortSignal, traffic: TrafficClass) {
		try {
			return await this.ticket(
				AbortSignal.any([
					signal,
					this.lifetime.signal,
					AbortSignal.timeout(10000),
				]),
				traffic,
			);
		} catch (cause) {
			if (!this.lifetime.signal.aborted) {
				if (
					cause instanceof DOMException &&
					(cause.name === "Revoked" || cause.name === "Incompatible")
				)
					this.blocked(cause.name);
				else if (traffic === "control") this.down();
			}
			throw cause;
		}
	}
	private track(socket: WebSocket, traffic: TrafficClass) {
		if (this.lifetime.signal.aborted) {
			socket.close();
			return;
		}
		if (traffic !== "control") return;
		this.socket = socket;
		this.lastMessage = performance.now();
		socket.addEventListener("message", () => {
			if (this.socket === socket) this.heard();
		});
		socket.addEventListener("close", () => {
			if (this.socket === socket) this.down();
		});
	}
	private measure() {
		const client = this.client;
		if (client && this.socket?.readyState === WebSocket.OPEN)
			void this.clock.measure(() =>
				runTransportEffect(client.control("GetServerTime", {})),
			);
	}
	private resume = () => {
		if (document.visibilityState !== "visible") return;
		if (this.socket && performance.now() - this.lastMessage > 15000)
			this.socket.close();
		else this.measure();
	};
	private apply(change: ShellEnvelope) {
		if (!this.socket) return;
		if (change._tag === "projects") {
			this.projects = change.projects;
			this.projectOrder = change.projectOrder ?? [];
		} else if (change._tag === "roots")
			this.roots = applyListedRoots(
				this.roots,
				change.roots.map((root) => scopedRoot(this.profile, root)),
			);
		else {
			this.applied = reduce(this.applied, change, (row) => row.id);
			this.roots = keepListedRoots(this.roots, (id) =>
				this.rows.has(localId(id)),
			);
		}
		if (change._tag === "synchronized") this.synchronized = true;
		this.ready();
	}
	private ready() {
		if (this.buildId !== undefined && this.synchronized && this.rights) {
			if (this.connection) return;
			this.connection = new AbortController();
			this.phase = "Online";
			const rights = this.rights;
			void this.observe(this.connection.signal, (subscriptions, follow) => {
				const alerts = follow(subscriptions.alerts(), (event) => {
					if (event._tag === "alert") applyAlert(event, this);
				});
				const feeds = [alerts];
				if (instanceReaders.some((scope) => rights[scope]))
					feeds.push(
						follow(subscriptions.instances(), (frame) => {
							this.accounts = frame;
						}),
					);
				if (rights.previews)
					feeds.push(
						follow(subscriptions.browserTabs(), ({ tabs }) =>
							receiveBrowserTabs(tabs, this.profile),
						),
					);
				if (rights.interactive)
					feeds.push(
						follow(subscriptions.drafts(), (rows) => {
							this.drafts = rows;
						}),
						follow(subscriptions.approvals(), (change) => {
							this.approvals = reduce(this.approvals, change, approvalId);
						}),
					);
				return feeds;
			});
		}
	}
	async observe(
		signal: AbortSignal,
		feeds: (
			subscriptions: WsRpcSockets["subscriptions"],
			follow: <A extends object>(
				stream: Stream.Stream<A, WsRpcError>,
				apply: (frame: A) => void,
			) => Effect.Effect<void>,
		) => Effect.Effect<void>[],
	) {
		const client = this.client;
		if (!client || signal.aborted) return;
		const runtime = await getRuntime();
		const follow = <A extends object>(
			stream: Stream.Stream<A, WsRpcError>,
			apply: (frame: A) => void,
		) =>
			Stream.runForEach(
				supervise(stream, () => {}),
				(frame) =>
					Effect.sync(() => {
						if (!signal.aborted) apply(frame);
					}),
			);
		await runtime
			.runPromise(
				Effect.all(feeds(client.subscriptions, follow), {
					concurrency: "unbounded",
					discard: true,
				}),
				{ signal },
			)
			.catch(() => {
				if (!signal.aborted) this.socket?.close();
			});
	}
	private follow(signal: AbortSignal): Effect.Effect<void> {
		const machine = this;
		return Effect.scoped(
			Effect.gen(function* () {
				const clients = yield* pairedClients({
					url: makeWsRpcUrl(new URL(machine.profile.origin)),
					ticket: (signal, traffic) => machine.dial(signal, traffic),
					track: (socket, traffic) => machine.track(socket, traffic),
					connected: () => machine.measure(),
				});
				const sockets = yield* clients.forProject("");
				if (signal.aborted) return;
				machine.client = sockets;
				machine.clients = clients;
				const { subscriptions } = sockets;
				yield* Effect.all(
					[
						Stream.runForEach(
							supervise(subscriptions.shell(), () => {}),
							(frame) =>
								Effect.sync(() => {
									if (!signal.aborted) machine.apply(frame);
								}),
						),
						Stream.runForEach(
							supervise(subscriptions.serverStatus(), () => {}),
							(status) =>
								Effect.sync(() => {
									if (signal.aborted || !machine.socket) return;
									if (status.protocolVersion !== WS_PROTOCOL_VERSION) {
										machine.blocked("Incompatible");
										return;
									}
									machine.buildId = status.buildId;
									machine.drain = status.drain;
									machine.ready();
								}),
						),
					],
					{ concurrency: "unbounded", discard: true },
				);
			}),
		);
	}
	async start() {
		const signal = this.lifetime.signal;
		this.lastSeen = Number(localStorage.getItem(seenKey(this.id))) || undefined;
		document.addEventListener("visibilitychange", this.resume, { signal });
		window.addEventListener("pageshow", this.resume, { signal });
		const removed = new Promise<void>((resolve) =>
			signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		await runTransportEffect(
			Effect.raceFirst(
				Effect.promise(() => removed),
				this.follow(signal),
			),
		).catch(() => {
			if (!signal.aborted) this.down();
		});
	}
}
