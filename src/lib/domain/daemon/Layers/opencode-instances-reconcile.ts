// Recovery for state the shared OpenCode stream can miss: prompts asked while
// disconnected, and status transitions whose events were lost. Results are
// emitted as ordinary stream payloads so subscribers cannot tell them apart.

import type { SessionStatus } from "../../../contracts/providers/opencode-sdk.js";
import type { Logger } from "../../../logger.js";

/** Directory-scoped reads. `OpenCodeAPI` satisfies this structurally. */
export interface OpenCodeReconcileClient {
	readonly session: {
		statuses(directory: string): Promise<Record<string, SessionStatus>>;
	};
	readonly permission: {
		list(directory: string): Promise<ReadonlyArray<{ readonly id: string }>>;
	};
	readonly question: {
		list(directory: string): Promise<ReadonlyArray<{ readonly id: string }>>;
	};
}

export interface OpenCodePayload {
	readonly id: string;
	readonly type: string;
	readonly properties?: Readonly<Record<string, unknown>> | undefined;
}

export type EmitToDirectory = (
	directory: string,
	payload: OpenCodePayload,
) => void;

interface ReconcilerOptions {
	readonly emit: EmitToDirectory;
	readonly log: Logger;
	readonly pollIntervalMs?: number;
	readonly onChange?: () => void;
}

const STATUS_POLL_INTERVAL_MS = 3_000;

const defaultPollIntervalMs = () =>
	process.env["NODE_ENV"] === "test"
		? Number(
				process.env["CONDUIT_TEST_OPENCODE_STATUS_POLL_INTERVAL_MS"] ??
					STATUS_POLL_INTERVAL_MS,
			)
		: STATUS_POLL_INTERVAL_MS;

const isBusy = (status: SessionStatus) =>
	status.type === "busy" || status.type === "retry";

const isSessionStatus = (status: unknown): status is SessionStatus =>
	typeof status === "object" &&
	status !== null &&
	"type" in status &&
	(status.type === "busy" || status.type === "idle" || status.type === "retry");

const PROMPT_ACTIONS = new Set(["asked", "replied", "rejected"]);

/** The pending-prompt key a prompt's ask, reply or rejection names; undefined for any other event. */
const promptChange = (event: OpenCodePayload) => {
	const [kind, action = ""] = event.type.split(".");
	if (kind !== "permission" && kind !== "question") return undefined;
	if (!PROMPT_ACTIONS.has(action)) return undefined;
	const id = event.properties?.[action === "asked" ? "id" : "requestID"];
	if (typeof id !== "string") return undefined;
	return { key: `${kind}:${id}`, asked: action === "asked" };
};

/** The session a user message names; undefined for any other message. */
const userInputSession = (info: unknown) =>
	typeof info === "object" &&
	info !== null &&
	"role" in info &&
	info.role === "user" &&
	"sessionID" in info &&
	typeof info.sessionID === "string"
		? info.sessionID
		: undefined;

let sequence = 0;
const payload = (
	type: string,
	properties: Readonly<Record<string, unknown>>,
): OpenCodePayload => ({
	id: `evt_reconcile_${Date.now()}_${++sequence}`,
	type,
	properties,
});

const statusPayload = (sessionID: string, status: SessionStatus) =>
	payload("session.status", { sessionID, status });

/**
 * Tracks busy sessions and pending prompts per canonical directory from routed
 * events, polls `/session/status` while any are busy, and lists pending prompts
 * on demand. `onChange` fires when `active()` flips.
 */
class OpenCodeReconciler {
	private readonly busy = new Map<string, Map<string, SessionStatus>>();
	// Pending prompt keys ("permission:<id>", "question:<id>") per directory.
	private readonly pending = new Map<string, Set<string>>();
	// A removed and re-added directory must not accept its previous reads.
	private readonly generations = new Map<string, symbol>();
	// Order of each session's latest status or input intake. A status read answers
	// with the state when it was sent, so it must not overwrite a session whose
	// status streamed in after that.
	private statusOrder = 0;
	private readonly statusChanged = new Map<string, Map<string, number>>();
	private client: OpenCodeReconcileClient | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private wasActive = false;

	// Public methods are arrow fields so callers may pass them as bare callbacks.
	constructor(private readonly options: ReconcilerOptions) {}

	/** Busy or retrying sessions, or pending prompts, in any directory. */
	readonly active = (): boolean => this.busy.size > 0 || this.pending.size > 0;

	/** Feed every routed stream payload so polling follows streamed status. */
	readonly observe = (directory: string, event: OpenCodePayload): void => {
		this.generations.set(
			directory,
			this.generations.get(directory) ?? Symbol(),
		);
		const prompt = promptChange(event);
		if (prompt) this.observePrompt(directory, prompt);
		else if (event.type === "message.updated") {
			const sessionID = userInputSession(event.properties?.["info"]);
			if (sessionID !== undefined) this.noteStatusChange(directory, sessionID);
		} else if (event.type === "session.status")
			this.observeStatus(directory, event.properties);
	};

	/**
	 * List busy sessions and pending prompts once per directory. `emit`
	 * defaults to every subscriber of the directory; a late subscriber passes
	 * its own so others never see the replay. Resolves false when any
	 * directory could not be read.
	 */
	readonly reconcile = async (
		next: OpenCodeReconcileClient,
		directories: Iterable<string>,
		emit: EmitToDirectory = this.options.emit,
	): Promise<boolean> => {
		this.client = next;
		const read = await Promise.all(
			[...new Set(directories)].map((directory) =>
				this.reconcileDirectory(next, directory, emit),
			),
		);
		this.schedule();
		return read.every(Boolean);
	};

	/** Release all demand when a directory loses its last subscriber. */
	readonly forget = (directory: string): void => {
		this.generations.delete(directory);
		this.statusChanged.delete(directory);
		this.busy.delete(directory);
		this.pending.delete(directory);
		if (this.busy.size === 0 && this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.settle();
	};

	readonly reset = (): void => {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.client = undefined;
		this.busy.clear();
		this.pending.clear();
		this.generations.clear();
		this.statusChanged.clear();
		this.wasActive = false;
	};

	private settle(): void {
		if (this.active() === this.wasActive) return;
		this.wasActive = !this.wasActive;
		this.options.onChange?.();
	}

	private changedSince(directory: string, sessionID: string, sent: number) {
		return (this.statusChanged.get(directory)?.get(sessionID) ?? 0) > sent;
	}

	private noteStatusChange(directory: string, sessionID: string): void {
		const changed =
			this.statusChanged.get(directory) ?? new Map<string, number>();
		this.statusChanged.set(
			directory,
			changed.set(sessionID, ++this.statusOrder),
		);
	}

	private observePrompt(
		directory: string,
		prompt: { readonly key: string; readonly asked: boolean },
	): void {
		const keys = new Set(this.pending.get(directory));
		if (prompt.asked) keys.add(prompt.key);
		else keys.delete(prompt.key);
		this.setPending(directory, keys);
		this.settle();
	}

	private observeStatus(
		directory: string,
		properties: OpenCodePayload["properties"],
	): void {
		const sessionID = properties?.["sessionID"];
		const status = properties?.["status"];
		if (typeof sessionID !== "string" || !isSessionStatus(status)) return;
		this.noteStatusChange(directory, sessionID);
		this.track(directory, sessionID, status);
		this.settle();
		this.schedule();
	}

	private setPending(directory: string, keys: Iterable<string>): void {
		const next = new Set(keys);
		if (next.size > 0) this.pending.set(directory, next);
		else this.pending.delete(directory);
	}

	private track(
		directory: string,
		sessionID: string,
		status: SessionStatus,
	): void {
		const sessions =
			this.busy.get(directory) ?? new Map<string, SessionStatus>();
		if (isBusy(status)) sessions.set(sessionID, status);
		else sessions.delete(sessionID);
		if (sessions.size > 0) this.busy.set(directory, sessions);
		else this.busy.delete(directory);
	}

	/**
	 * Settle tracked sessions that are no longer busy for every subscriber of
	 * the directory. Busy sessions go to `snapshot` when given (a reconcile),
	 * otherwise only changed ones are emitted (a poll).
	 */
	private correct(
		directory: string,
		statuses: Record<string, SessionStatus>,
		sent: number,
		snapshot?: EmitToDirectory,
	): void {
		const tracked = new Map(this.busy.get(directory));
		this.settleMissedIdle(directory, tracked, statuses, sent);
		this.adoptBusy(directory, tracked, statuses, sent, snapshot);
		this.settle();
	}

	private settleMissedIdle(
		directory: string,
		tracked: ReadonlyMap<string, SessionStatus>,
		statuses: Record<string, SessionStatus>,
		sent: number,
	): void {
		for (const sessionID of tracked.keys()) {
			// OpenCode omits idle sessions from the status map.
			const status = statuses[sessionID] ?? { type: "idle" };
			if (isBusy(status) || this.changedSince(directory, sessionID, sent))
				continue;
			this.track(directory, sessionID, status);
			this.options.emit(directory, statusPayload(sessionID, status));
		}
	}

	private adoptBusy(
		directory: string,
		tracked: ReadonlyMap<string, SessionStatus>,
		statuses: Record<string, SessionStatus>,
		sent: number,
		snapshot: EmitToDirectory | undefined,
	): void {
		for (const [sessionID, status] of Object.entries(statuses)) {
			if (!isBusy(status) || this.changedSince(directory, sessionID, sent))
				continue;
			const changed = tracked.get(sessionID)?.type !== status.type;
			this.track(directory, sessionID, status);
			if (snapshot) snapshot(directory, statusPayload(sessionID, status));
			else if (changed)
				this.options.emit(directory, statusPayload(sessionID, status));
		}
	}

	private schedule(): void {
		if (this.timer || !this.client || this.busy.size === 0) return;
		this.timer = setTimeout(
			() => this.poll(),
			this.options.pollIntervalMs ?? defaultPollIntervalMs(),
		);
		this.timer.unref?.();
	}

	private poll(): void {
		this.timer = undefined;
		const current = this.client;
		if (!current) return;
		const sent = this.statusOrder;
		void Promise.all(
			[...this.busy.keys()].map((directory) =>
				this.pollDirectory(current, directory, sent),
			),
		).finally(() => this.schedule());
	}

	private pollDirectory(
		current: OpenCodeReconcileClient,
		directory: string,
		sent: number,
	): Promise<void> {
		const generation = this.generations.get(directory);
		return current.session.statuses(directory).then(
			(statuses) => {
				if (
					this.client === current &&
					this.generations.get(directory) === generation
				)
					this.correct(directory, statuses, sent);
			},
			(error: unknown) =>
				this.options.log.debug("OpenCode status poll failed", {
					directory,
					error,
				}),
		);
	}

	private async reconcileDirectory(
		next: OpenCodeReconcileClient,
		directory: string,
		emit: EmitToDirectory,
	): Promise<boolean> {
		const generation = this.generations.get(directory) ?? Symbol();
		this.generations.set(directory, generation);
		const sent = this.statusOrder;
		const lists = await Promise.all([
			next.session.statuses(directory),
			next.permission.list(directory),
			next.question.list(directory),
		]).catch((error: unknown) => {
			this.options.log.warn("OpenCode reconcile failed", { directory, error });
			return undefined;
		});
		if (this.client !== next || this.generations.get(directory) !== generation)
			return true;
		if (!lists) return false;
		const [statuses, permissions, questions] = lists;
		this.correct(directory, statuses, sent, emit);
		this.setPending(directory, [
			...permissions.map(({ id }) => `permission:${id}`),
			...questions.map(({ id }) => `question:${id}`),
		]);
		this.settle();
		for (const item of permissions)
			emit(directory, payload("permission.asked", item));
		for (const item of questions)
			emit(directory, payload("question.asked", item));
		return true;
	}
}

export const createOpenCodeReconciler = (options: ReconcilerOptions) =>
	new OpenCodeReconciler(options);
