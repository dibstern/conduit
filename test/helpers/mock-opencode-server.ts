// Replays a recorded OpenCodeRecording as an HTTP + WebSocket server.
// Complement to RecordingProxy: one captures, the other replays.

import { randomBytes } from "node:crypto";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Session } from "@opencode-ai/sdk/v2/types";
import WebSocket, { WebSocketServer } from "ws";
import type { PtyInfo } from "../../src/lib/shared-types.js";
import type {
	OpenCodeInteraction,
	OpenCodeRecording,
} from "../e2e/fixtures/recorded/types.js";

/** SSE event from a recording. */
interface SseEvent {
	type: string;
	properties: Record<string, unknown>;
	delayMs: number;
}

/** A queued REST response. */
interface QueuedRestResponse {
	status: number;
	responseBody: unknown;
	sticky?: boolean;
	/** Mutation events that must wait for the corresponding HTTP operation. */
	sseEvents?: SseEvent[];
	/** How many prompts the recording had sent when this response was taken. */
	afterPrompts?: number;
}

/** PTY interaction for replay. */
type PtyInteraction = Extract<
	OpenCodeInteraction,
	{ kind: "pty-open" | "pty-input" | "pty-output" | "pty-close" }
>;

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_ID_RE = /^[a-z]{2,4}_[A-Za-z0-9]+$/;

function normalizePath(path: string): string {
	const base = path.split("?")[0] ?? path;
	return base
		.split("/")
		.map((seg) => {
			if (seg === "") return seg;
			if (PREFIXED_ID_RE.test(seg) || UUID_RE.test(seg)) return ":param";
			return seg;
		})
		.join("/");
}

function exactKey(method: string, path: string): string {
	const base = path.split("?")[0] ?? path;
	return `${method.toUpperCase()} ${base}`;
}

function normalizedKey(method: string, path: string): string {
	return `${method.toUpperCase()} ${normalizePath(path)}`;
}

/** Structured log entry for debugging SSE delivery in E2E tests. */
export interface MockDiagnosticEntry {
	ts: number;
	event: string;
	detail?: string | undefined;
}

export class MockOpenCodeServer {
	private readonly recording: OpenCodeRecording;
	private server: Server | undefined;
	private wss: WebSocketServer | undefined;
	private _url = "";

	/** Diagnostic log for debugging E2E SSE delivery issues. */
	readonly diagnostics: MockDiagnosticEntry[] = [];
	private readonly receivedBodies: {
		method: string;
		path: string;
		body: string;
	}[] = [];

	// Replay state (rebuilt on reset)
	private exactQueues = new Map<string, QueuedRestResponse[]>();
	private normalizedQueues = new Map<string, QueuedRestResponse[]>();
	private ptyQueues = new Map<string, PtyInteraction[]>();
	private sseClients = new Set<ServerResponse>();
	private globalSseClients = new Set<ServerResponse>();
	private sessionDirectories = new Map<string, string>();
	private defaultDirectory = process.cwd();
	private eventCounter = 0;
	private keepaliveIntervals = new Set<ReturnType<typeof setInterval>>();

	/** Counter for generating unique PTY IDs when no recording exists. */
	private ptyCounter = 0;

	/** Dynamically created PTYs (not from recording). */
	private dynamicPtys = new Map<string, Record<string, unknown>>();
	private ptyListHold: Promise<void> | undefined;
	/** Summarize returns after its native compaction loop, not at submission. */
	summarizeHold: Promise<void> | undefined;
	abortHold: Promise<void> | undefined;
	ptyListFailures = 0;
	readonly rejectedPtyConnections = new Set<string>();

	/** Sessions injected via POST /session (tracked separately for merging into all GET /session responses). */
	private injectedSessions = new Map<string, Record<string, unknown>>();

	/**
	 * Messages accumulated from SSE events (message.updated + message.part.updated).
	 * Keyed by session ID → message ID → { info, parts }.
	 * Used to serve GET /session/{id}/message after a prompt_async has been processed.
	 */
	private sseMessages = new Map<
		string,
		Map<
			string,
			{ info: Record<string, unknown>; parts: Record<string, unknown>[] }
		>
	>();
	private pendingReverts = new Map<string, string>();
	/** Older captures predate client-supplied prompt IDs. Preserve that API contract. */
	private promptMessageIds = new Map<string, string>();

	/** Session IDs that have been deleted (filtered from GET /session). */
	private deletedSessionIds = new Set<string>();

	/** Title overrides from PATCH /session/:id. */
	private renamedSessions = new Map<string, string>();

	/**
	 * Session IDs that have had a session.status:idle SSE event emitted.
	 * Used to override GET /session/status responses — once SSE declares
	 * a session idle, the status endpoint must agree (matching real OpenCode
	 * behavior). Without this, the status poller consumes stale "busy"
	 * queue entries and re-injects processing state after SSE already
	 * delivered "done".
	 */
	private sseIdleSessions = new Set<string>();
	private sseBusySessions = new Set<string>();

	/** Test-only gate; recorded payloads and ordering are left unchanged. */
	private nextPromptHold:
		| {
				type: "session.status" | "permission.asked" | "question.asked";
				untilReleased: Promise<void>;
		  }
		| undefined;
	private heldPromptReleases = new Set<() => void>();

	/** Counter for generating unique session IDs. */
	private sessionCounter = 0;
	/**
	 * Keeps session IDs apart across mocks: a daemon's port watcher stops the
	 * Servers of a session it deleted on the whole machine, so a shared ID lets
	 * one test file kill another's Servers.
	 */
	private readonly sessionTag = randomBytes(4).toString("hex");

	/**
	 * SSE events grouped by prompt boundary. Segment 0 holds events before the
	 * first prompt_async, segment 1 after the first, etc. When a prompt fires,
	 * its segment (and segment 0 for the first prompt) is emitted independently
	 * of REST queue consumption.
	 */
	private sseSegments: SseEvent[][] = [[]];

	/** Number of prompt_async calls processed so far. */
	private promptsFired = 0;
	private readonly lastReads = new WeakMap<
		QueuedRestResponse[],
		QueuedRestResponse
	>();

	/**
	 * Session IDs from the recording's prompt_async URLs, in order.
	 * Used to rewrite SSE event session IDs to match the actual session
	 * used by the test, enabling correct per-session routing in conduit.
	 */
	private recordedPromptSessionIds: string[] = [];

	/**
	 * The client's replies by request id, once holdRepliesUntilAnswered is on.
	 * Undefined means recorded replies replay as recorded.
	 */
	private answers:
		| Map<string, { promise: Promise<void>; resolve: () => void }>
		| undefined;

	constructor(
		recording: OpenCodeRecording,
		private readonly idleBeforeFirstPrompt = false,
	) {
		this.recording = recording;
		this.buildQueues();
	}

	/** Append a diagnostic entry. */
	private diag(event: string, detail?: string): void {
		this.diagnostics.push({ ts: Date.now(), event, detail });
	}

	/** Base URL of the mock server. Valid after start(). */
	get url(): string {
		return this._url;
	}

	get requestBodies() {
		return this.receivedBodies.slice();
	}

	/** Pause the next recorded turn after its busy or pending-request event. */
	holdNextPrompt(
		type:
			| "session.status"
			| "permission.asked"
			| "question.asked" = "session.status",
	): () => void {
		if (this.nextPromptHold) throw new Error("The next prompt is already held");
		let resume!: () => void;
		const untilReleased = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const release = () => {
			this.heldPromptReleases.delete(release);
			resume();
		};
		this.heldPromptReleases.add(release);
		this.nextPromptHold = { type, untilReleased };
		return release;
	}

	/** Start the mock HTTP + WS server on a random port. */
	async start(): Promise<void> {
		const server = createServer((req, res) => {
			this.handleRequest(req, res).catch(() => {
				if (!res.writableEnded) {
					res.writeHead(500);
					res.end();
				}
			});
		});
		this.server = server;

		const wss = new WebSocketServer({ noServer: true });
		this.wss = wss;
		server.on("upgrade", (req, socket, head) => {
			this.handleUpgrade(req, socket, head, wss);
		});

		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", resolve);
		});
		const addr = server.address() as AddressInfo;
		this._url = `http://127.0.0.1:${String(addr.port)}`;
	}

	/** Stop the mock server and clean up all resources. */
	async stop(): Promise<void> {
		this.cleanupSseClients();
		for (const release of this.heldPromptReleases) release();
		this.nextPromptHold = undefined;

		if (this.wss) {
			for (const client of this.wss.clients) {
				client.close();
			}
			this.wss.close();
			this.wss = undefined;
		}

		const server = this.server;
		if (server) {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
			this.server = undefined;
		}
	}

	/** Re-initialize all replay state from the original recording. */
	reset(): void {
		this.cleanupSseClients();
		for (const release of this.heldPromptReleases) release();
		this.nextPromptHold = undefined;
		this.receivedBodies.length = 0;
		this.exactQueues.clear();
		this.normalizedQueues.clear();
		this.ptyQueues.clear();
		this.sseSegments = [[]];
		this.promptsFired = 0;
		this.ptyCounter = 0;
		this.ptyListFailures = 0;
		this.dynamicPtys.clear();
		this.injectedSessions.clear();
		this.sessionDirectories.clear();
		this.deletedSessionIds.clear();
		this.renamedSessions.clear();
		this.sseIdleSessions.clear();
		this.sseBusySessions.clear();
		this.sseMessages.clear();
		this.pendingReverts.clear();
		this.promptMessageIds.clear();
		this.sessionCounter = 0;
		this.recordedPromptSessionIds = [];
		this.answers?.clear();
		this.buildQueues();
	}

	/**
	 * Hold each recorded permission or question reply event until the client
	 * posts its own reply to that request, as real OpenCode does. Without it
	 * the recording resolves the request by itself, and the card leaves the
	 * browser before a test can look at it or answer it.
	 */
	holdRepliesUntilAnswered(): void {
		this.answers ??= new Map();
	}

	private answer(requestId: string, answers: NonNullable<typeof this.answers>) {
		const existing = answers.get(requestId);
		if (existing) return existing;
		let resolve = () => {};
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		const entry = { promise, resolve };
		answers.set(requestId, entry);
		return entry;
	}

	/**
	 * Force-flush all SSE segments without requiring a prompt.
	 * Use in tests that need SSE events without going through prompt_async.
	 */
	flushPendingSse(): void {
		const allEvents = this.sseSegments.flat();
		this.emitEvents(allEvents);
		this.promptsFired = this.sseSegments.length;
	}

	/** Keep provider discovery pending while a test exercises local terminals. */
	holdPtyListsUntil(released: Promise<void>): void {
		this.ptyListHold = released;
	}

	/** Drop the transport while preserving authoritative provider state. */
	disconnectSseClients(): void {
		this.cleanupSseClients();
	}

	/** Change provider state independently of lifecycle SSE delivery. */
	setPtyInfo(info: PtyInfo): void {
		this.dynamicPtys.set(info.id, { args: [], ...info });
	}

	/**
	 * Trigger SSE event emission for a specific session, as if prompt_async
	 * had been called for that session. Rewrites session IDs in events to
	 * match the given session ID, and populates sseMessages so that
	 * GET /session/{id}/message returns accumulated data.
	 *
	 * Use when conduit's prompt call doesn't reach the mock (e.g., in
	 * integration tests where conduit routes through the orchestration
	 * engine which may send the prompt to a different backend).
	 */
	triggerPromptSse(actualSessionId: string): void {
		this.promptsFired++;

		const recordedSessionId =
			this.recordedPromptSessionIds[this.promptsFired - 1];

		const sessionIdMap =
			actualSessionId &&
			recordedSessionId &&
			actualSessionId !== recordedSessionId
				? { from: recordedSessionId, to: actualSessionId }
				: undefined;

		if (this.promptsFired === 1) {
			const combined = [
				...(this.sseSegments[0] ?? []),
				...(this.sseSegments[1] ?? []),
			];
			this.emitEvents(combined, sessionIdMap);
		} else {
			const segment = this.sseSegments[this.promptsFired] ?? [];
			this.emitEvents(segment, sessionIdMap);
		}
	}

	/**
	 * Override the response for a specific exact endpoint.
	 * Replaces the entire queue for that key with a single sticky response
	 * (never consumed — always returns the same response).
	 */
	setExactResponse(
		method: string,
		path: string,
		status: number,
		responseBody: unknown,
	): void {
		const key = `${method} ${path}`;
		this.exactQueues.set(key, [{ status, responseBody, sticky: true }]);
	}

	/**
	 * Replace the message queue for a session with paginated responses.
	 * The first call returns `page1`, subsequent calls return `page2`.
	 * Clears both exact and normalized queues to prevent stale entries
	 * from the recording taking precedence.
	 */
	setMessagePages(sessionId: string, page1: unknown[], page2: unknown[]): void {
		const pages = [
			{ status: 200, responseBody: page1 },
			{ status: 200, responseBody: page2 },
		];
		// Set exact key (matched first by handleRequest)
		const ek = `GET /session/${sessionId}/message`;
		this.exactQueues.set(ek, pages);
		// Also set normalized key as fallback
		const nk = "GET /session/:param/message";
		this.normalizedQueues.set(nk, [...pages]);
	}

	/**
	 * Emit a synthetic SSE event to all connected SSE clients.
	 * Use in tests that need a specific event without depending on
	 * the recording's SSE batch associations.
	 */
	emitTestEvent(
		type = "session.updated",
		properties: Record<string, unknown> = {},
	): void {
		for (const client of this.sseClients) {
			if (!client.writableEnded) {
				this.writeSse(client, type, properties);
			}
		}
	}

	// These mutate the GET /session queue's fallback entry in place so that
	// the standard queue-based response reflects create/delete/rename ops.

	private getSessionListFallback(): Array<Record<string, unknown>> {
		const queue = this.exactQueues.get("GET /session");
		if (!queue || queue.length === 0) return [];
		const fallback = queue.at(-1);
		if (!fallback || !Array.isArray(fallback.responseBody)) return [];
		return fallback.responseBody as Array<Record<string, unknown>>;
	}

	private injectIntoSessionListFallback(
		session: Record<string, unknown>,
	): void {
		const queue = this.exactQueues.get("GET /session");
		if (!queue || queue.length === 0) return;
		const fallback = queue.at(-1);
		if (!fallback || !Array.isArray(fallback.responseBody)) return;
		(fallback.responseBody as Array<Record<string, unknown>>).push(session);
	}

	private removeFromSessionListFallback(id: string): void {
		const queue = this.exactQueues.get("GET /session");
		if (!queue || queue.length === 0) return;
		const fallback = queue.at(-1);
		if (!fallback || !Array.isArray(fallback.responseBody)) return;
		fallback.responseBody = (
			fallback.responseBody as Array<Record<string, unknown>>
		).filter((s) => s["id"] !== id);
	}

	private renameInSessionListFallback(id: string, title: string): void {
		const list = this.getSessionListFallback();
		const session = list.find((s) => s["id"] === id);
		if (session) session["title"] = title;
	}

	/**
	 * Reset response queues without disconnecting SSE clients.
	 * For multi-test reuse within a shared daemon.
	 */
	resetQueues(): void {
		for (const release of this.heldPromptReleases) release();
		this.nextPromptHold = undefined;
		this.exactQueues.clear();
		this.normalizedQueues.clear();
		this.ptyQueues.clear();
		this.promptsFired = 0;
		this.ptyCounter = 0;
		this.dynamicPtys.clear();
		this.injectedSessions.clear();
		this.deletedSessionIds.clear();
		this.renamedSessions.clear();
		this.sseIdleSessions.clear();
		this.sseBusySessions.clear();
		this.sseMessages.clear();
		this.pendingReverts.clear();
		this.promptMessageIds.clear();
		this.sessionCounter = 0;
		this.recordedPromptSessionIds = [];
		this.buildQueues();
	}

	private buildQueues(): void {
		const { interactions } = this.recording;
		const titledForks = new Map<
			string,
			{
				forkIndex: number;
				updateIndex: number;
				promptIndex: number;
			}
		>();
		const mutationEvents = new Map<number, SseEvent[]>();
		// Fork copies belong to the fork request, even when their SSE preceded
		// its recorded response. They cannot arrive during the parent's prompt.
		for (const [forkIndex, interaction] of interactions.entries()) {
			if (
				interaction.kind !== "rest" ||
				interaction.method !== "POST" ||
				!/^\/session\/[^/]+\/fork$/.test(interaction.path.split("?")[0] ?? "")
			)
				continue;
			const body = interaction.responseBody;
			if (
				!body ||
				typeof body !== "object" ||
				!("id" in body) ||
				typeof body.id !== "string"
			)
				continue;
			const sessionPath = `/session/${body.id}`;
			const updateIndex = interactions.findIndex(
				(following, index) =>
					index > forkIndex &&
					following.kind === "rest" &&
					following.method === "PATCH" &&
					following.path.split("?")[0] === sessionPath &&
					!!following.requestBody &&
					typeof following.requestBody === "object" &&
					"title" in following.requestBody &&
					typeof following.requestBody.title === "string",
			);
			const promptIndex = interactions.findIndex(
				(following, index) =>
					index > forkIndex &&
					following.kind === "rest" &&
					following.method === "POST" &&
					following.path.split("?")[0] === `${sessionPath}/prompt_async`,
			);
			if (promptIndex < 0) continue;
			const mutationIndex =
				updateIndex > forkIndex && updateIndex < promptIndex
					? updateIndex
					: forkIndex;
			titledForks.set(body.id, {
				forkIndex,
				updateIndex: mutationIndex,
				promptIndex,
			});
			mutationEvents.set(forkIndex, []);
			mutationEvents.set(mutationIndex, []);
		}

		this.sseSegments = [[]];
		this.recordedPromptSessionIds = [];
		let currentSegment = 0;

		for (const [index, ix] of interactions.entries()) {
			if (ix.kind === "rest") {
				const afterPrompts = currentSegment;
				if (ix.method === "POST" && ix.path.includes("/prompt_async")) {
					currentSegment++;
					this.sseSegments[currentSegment] ??= [];
					// Extract the recording's session ID from the prompt URL
					const match = /\/session\/([^/]+)\/prompt_async/.exec(ix.path);
					if (match?.[1]) {
						this.recordedPromptSessionIds.push(match[1]);
					}
				}

				const sseEvents = mutationEvents.get(index);
				const queued: QueuedRestResponse = {
					status: ix.status,
					responseBody: ix.responseBody,
					...(sseEvents ? { sseEvents } : {}),
					afterPrompts,
				};

				const ek = exactKey(ix.method, ix.path);
				const nk = normalizedKey(ix.method, ix.path);

				this.pushQueue(this.exactQueues, ek, queued);
				if (nk !== ek) {
					this.pushQueue(this.normalizedQueues, nk, { ...queued });
				}
			} else if (ix.kind === "sse") {
				const info = ix.properties["info"] as
					| Record<string, unknown>
					| undefined;
				const part = ix.properties["part"] as
					| Record<string, unknown>
					| undefined;
				const sessionId =
					ix.properties["sessionID"] ??
					info?.["sessionID"] ??
					part?.["sessionID"] ??
					(ix.type.startsWith("session.") ? info?.["id"] : undefined);
				const fork =
					typeof sessionId === "string"
						? titledForks.get(sessionId)
						: undefined;
				const ownerIndex =
					fork && index < fork.promptIndex
						? index < fork.updateIndex
							? fork.forkIndex
							: fork.updateIndex
						: undefined;
				// OpenCode publishes a prompt's user message before the POST returns,
				// so the recording logs it just ahead of that prompt. Replayed with
				// the previous segment, it would show the next turn before it is sent.
				const nextRest = interactions.find(
					(following, at) => at > index && following.kind === "rest",
				);
				const leadsPrompt =
					ix.type === "message.updated" &&
					info?.["role"] === "user" &&
					nextRest?.kind === "rest" &&
					nextRest.method === "POST" &&
					nextRest.path.split("?")[0] ===
						`/session/${String(sessionId)}/prompt_async`;
				const events =
					ownerIndex !== undefined
						? mutationEvents.get(ownerIndex)
						: leadsPrompt
							? (this.sseSegments[currentSegment + 1] ??= [])
							: this.sseSegments[currentSegment];
				events?.push({
					type: ix.type,
					properties: ix.properties,
					delayMs: ix.delayMs,
				});
			} else {
				this.pushPty(ix);
			}
		}
	}

	/** Push a response onto a queue map. */
	private pushQueue(
		map: Map<string, QueuedRestResponse[]>,
		key: string,
		entry: QueuedRestResponse,
	): void {
		const existing = map.get(key);
		if (existing) {
			existing.push(entry);
		} else {
			map.set(key, [entry]);
		}
	}

	/** Return a queue from a map that has at least one response, or undefined. */
	private getActiveQueue(
		map: Map<string, QueuedRestResponse[]>,
		key: string,
	): QueuedRestResponse[] | undefined {
		const queue = map.get(key);
		return queue && queue.length > 0 ? queue : undefined;
	}

	private pushPty(ix: PtyInteraction): void {
		const id = ix.ptyId;
		const existing = this.ptyQueues.get(id);
		if (existing) {
			existing.push(ix);
		} else {
			this.ptyQueues.set(id, [ix]);
		}
	}

	private async handleRequest(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const path = req.url ?? "/";
		const method = req.method ?? "GET";
		const requestDirectory =
			new URL(path, "http://mock").searchParams.get("directory") ??
			req.headers["x-opencode-directory"];
		if (typeof requestDirectory === "string") {
			this.defaultDirectory = decodeURIComponent(requestDirectory);
			const sessionId = /^\/session\/([^/?]+)(?:\/|\?|$)/.exec(path)?.[1];
			if (sessionId)
				this.sessionDirectories.set(sessionId, this.defaultDirectory);
		}

		// Log all incoming requests for diagnostics (skip noisy status polls)
		if (!(method === "GET" && path === "/session/status")) {
			this.diag("request", `${method} ${path}`);
		}

		// SSE endpoint (strip query params — SDK may append ?directory=...)
		if (
			["/event", "/global/event"].includes(path.split("?")[0] ?? path) &&
			method === "GET"
		) {
			if (path.split("?")[0] === "/global/event")
				this.globalSseClients.add(res);
			this.handleSse(res);
			return;
		}

		// Read request body (used by stateful session handlers)
		const rawBody = await this.readBody(req);
		if (rawBody || method === "DELETE")
			this.receivedBodies.push({
				method,
				path: path.split("?")[0] ?? path,
				body: rawBody ?? "",
			});

		const recordedPath = path
			.split("/")
			.map(
				(segment) =>
					[...this.promptMessageIds].find(
						([, actual]) => actual === segment,
					)?.[0] ?? segment,
			)
			.join("/");
		const exact = exactKey(method, recordedPath);
		const normalized = normalizedKey(method, recordedPath);

		const basePath = path.split("?")[0] ?? path;
		const deletion = /^\/session\/([^/]+)\/message\/([^/]+)$/.exec(basePath);
		if (method === "DELETE" && deletion) {
			const override = this.getActiveQueue(this.exactQueues, exact)?.[0];
			if (override && override.status >= 400) {
				res.writeHead(override.status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(override.responseBody));
				return;
			}
			this.sseMessages.get(deletion[1] ?? "")?.delete(deletion[2] ?? "");
			this.emitTestEvent("message.removed", {
				sessionID: deletion[1],
				messageID: deletion[2],
			});
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("true");
			return;
		}
		const rewindRoute = /^\/session\/([^/]+)\/(revert|unrevert)$/.exec(
			basePath,
		);
		if (method === "POST" && rewindRoute) {
			const sessionId = rewindRoute[1] as string;
			const operation = rewindRoute[2];
			const override = this.getActiveQueue(this.exactQueues, exact)?.[0];
			if (override && override.status >= 400) {
				res.writeHead(override.status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(override.responseBody));
				return;
			}
			if (operation === "revert") {
				const body = JSON.parse(rawBody ?? "{}") as { messageID?: string };
				if (
					!body.messageID ||
					!this.sseMessages.get(sessionId)?.has(body.messageID)
				) {
					res.writeHead(404, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: "message not found" }));
					return;
				}
				this.pendingReverts.set(sessionId, body.messageID);
			} else {
				this.pendingReverts.delete(sessionId);
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					...(this.injectedSessions.get(sessionId) ?? { id: sessionId }),
					...(this.pendingReverts.has(sessionId)
						? { revert: { messageID: this.pendingReverts.get(sessionId) } }
						: {}),
				}),
			);
			return;
		}

		// Conduit answers permissions on the session-scoped route.
		const answered =
			(/^\/(?:permission|question)\/([^/]+)\/(?:reply|reject)$/.exec(
				basePath,
			) ?? /^\/session\/[^/]+\/permissions\/([^/]+)$/.exec(basePath))?.[1];
		if (method === "POST" && answered && this.answers) {
			this.answer(answered, this.answers).resolve();
		}

		if (method === "POST" && basePath === "/pty") {
			const id = `pty_mock${String(++this.ptyCounter).padStart(3, "0")}`;
			const pty = {
				id,
				title: "Terminal",
				command: "bash",
				args: [],
				cwd: this.defaultDirectory,
				status: "running",
				pid: 0,
			};
			this.dynamicPtys.set(id, pty);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(pty));
			return;
		}

		if (method === "GET" && basePath === "/pty") {
			const list = [...this.dynamicPtys.values()];
			this.diagnostics.push({ ts: Date.now(), event: "pty_list" });
			if (this.ptyListFailures > 0) {
				this.ptyListFailures--;
				res.writeHead(503, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({ error: "PTY discovery temporarily unavailable" }),
				);
				return;
			}
			await this.ptyListHold;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(list));
			return;
		}

		if (method === "DELETE" && /^\/pty\/[^/]+$/.test(basePath)) {
			const id = basePath.split("/").pop() ?? "";
			this.dynamicPtys.delete(id);
			// OpenCode answers pty.remove with a JSON boolean, and the client decodes it.
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("true");
			return;
		}

		if (method === "PUT" && /^\/pty\/[^/]+$/.test(basePath)) {
			// Resize — no-op, just acknowledge
			res.writeHead(204);
			res.end();
			return;
		}

		// These endpoints are called by conduit's handlers but may not appear in
		// the recorded interactions. Return empty arrays so conduit doesn't
		// crash with 404 errors during integration tests.
		if (method === "GET" && basePath === "/command") {
			const queue =
				this.getActiveQueue(this.exactQueues, exact) ??
				this.getActiveQueue(this.normalizedQueues, normalized);
			if (!queue) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify([]));
				return;
			}
		}

		if (method === "GET" && basePath === "/file") {
			const queue =
				this.getActiveQueue(this.exactQueues, exact) ??
				this.getActiveQueue(this.normalizedQueues, normalized);
			if (!queue) {
				// Return a minimal project directory listing so integration
				// tests that check for common project files can pass. Only the
				// root has it: listing every folder the same made the tree
				// infinite (src/src/test/...), so each GetFileTree walked ~1250
				// folders and, under load, ran to its 15 s deadline.
				const dir = new URL(path, "http://mock").searchParams.get("path");
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify(
						dir && dir !== "."
							? []
							: [
									{ name: "package.json", type: "file" },
									{ name: "tsconfig.json", type: "file" },
									{ name: "src", type: "directory" },
									{ name: "test", type: "directory" },
								],
					),
				);
				return;
			}
		}

		if (method === "GET" && basePath === "/file/content") {
			const queue =
				this.getActiveQueue(this.exactQueues, exact) ??
				this.getActiveQueue(this.normalizedQueues, normalized);
			if (!queue) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ content: "", binary: false }));
				return;
			}
		}

		// POST /session: use queue if available, otherwise generate dynamic session.
		// Dynamic sessions are injected into the GET /session queue fallback so
		// subsequent list requests include them without a separate intercept.
		if (
			method === "POST" &&
			(basePath === "/session" || basePath === "/api/session")
		) {
			let title = "Untitled";
			let requestedId: string | undefined;
			let directory = this.defaultDirectory;
			if (rawBody) {
				try {
					const parsed = JSON.parse(rawBody) as Record<string, unknown>;
					if (typeof parsed["title"] === "string") title = parsed["title"];
					if (basePath === "/api/session") {
						if (typeof parsed["id"] === "string") requestedId = parsed["id"];
						const location = parsed["location"];
						if (
							location !== null &&
							typeof location === "object" &&
							"directory" in location &&
							typeof location.directory === "string"
						)
							directory = location.directory;
					}
				} catch {
					/* ignore */
				}
			}

			// Each recorded creation owns one ID; generate fresh IDs once exhausted.
			const sessionQueue =
				basePath === "/session"
					? this.getActiveQueue(this.exactQueues, "POST /session")
					: undefined;
			if (sessionQueue && sessionQueue.length >= 1) {
				const entry = sessionQueue[0] as QueuedRestResponse;
				if (!entry.sticky) sessionQueue.shift();
				// Apply the requested title and ensure the session appears in
				// the GET /session fallback so subsequent list calls include it.
				const body = { ...(entry.responseBody as Record<string, unknown>) };
				if (title !== "Untitled") {
					body["title"] = title;
				}
				const sessionId = body["id"] as string;
				if (sessionId)
					this.sessionDirectories.set(sessionId, this.defaultDirectory);
				// Track the title so GET /session renames queue-entry responses too
				if (sessionId && title !== "Untitled") {
					this.renamedSessions.set(sessionId, title);
				}
				if (sessionId) {
					// Track this session so GET /session always includes it
					this.injectedSessions.set(sessionId, { ...body });
					// Also inject into fallback for consistency
					const fallbackList = this.getSessionListFallback();
					const existing = fallbackList.find((s) => s["id"] === sessionId);
					if (existing) {
						if (title !== "Untitled") existing["title"] = title;
					} else {
						this.injectIntoSessionListFallback({ ...body });
					}
				}
				res.writeHead(entry.status, { "Content-Type": "application/json" });
				res.end(JSON.stringify(body));
				return;
			}

			// Generate dynamic session and inject into GET /session fallback
			const id =
				requestedId ??
				`ses_mock${this.sessionTag}${String(++this.sessionCounter).padStart(3, "0")}`;
			const now = Date.now();
			const session: Session = {
				id,
				slug: id,
				projectID: "mock-project",
				directory,
				title,
				version: "1.19.1",
				time: { created: now, updated: now },
			};
			this.sessionDirectories.set(id, directory);
			this.injectedSessions.set(id, { ...session });
			this.injectIntoSessionListFallback(session);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(session));
			return;
		}

		// GET /session: let the queue produce the base list, then apply
		// renames and filter deletes so every response reflects mutations.
		if (method === "GET" && basePath === "/session") {
			const sessionQueue =
				this.getActiveQueue(this.exactQueues, exact) ??
				this.getActiveQueue(this.normalizedQueues, normalized);

			if (sessionQueue) {
				const entry =
					sessionQueue.length > 1
						? (sessionQueue.shift() as QueuedRestResponse)
						: (sessionQueue[0] as QueuedRestResponse);
				let list = Array.isArray(entry.responseBody)
					? [...(entry.responseBody as Array<Record<string, unknown>>)]
					: [];

				// Apply renames
				for (const item of list) {
					const id = item["id"] as string;
					const newTitle = this.renamedSessions.get(id);
					if (newTitle !== undefined) item["title"] = newTitle;
				}

				// Merge injected sessions not already in list
				for (const [id, session] of this.injectedSessions) {
					if (!list.some((s) => s["id"] === id)) {
						const renamedTitle = this.renamedSessions.get(id);
						list.push(
							renamedTitle
								? { ...session, title: renamedTitle }
								: { ...session },
						);
					}
				}

				// Filter deletes
				list = list.filter(
					(s) => !this.deletedSessionIds.has(s["id"] as string),
				);

				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(list));
				return;
			}
		}

		if (method === "DELETE" && /^\/session\/[^/]+$/.test(basePath)) {
			const id = basePath.split("/").pop() ?? "";
			this.deletedSessionIds.add(id);
			this.injectedSessions.delete(id);
			this.removeFromSessionListFallback(id);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(true));
			return;
		}

		// Recordings carry the recording machine's folder, so every replayed
		// turn asks to move its session into the test workspace.
		if (
			method === "POST" &&
			basePath === "/experimental/control-plane/move-session"
		) {
			res.writeHead(204).end();
			return;
		}

		if (method === "PATCH" && /^\/session\/[^/]+$/.test(basePath)) {
			const id = basePath.split("/").pop() ?? "";
			let title: string | undefined;
			let permission: unknown[] | undefined;
			if (rawBody) {
				try {
					const parsed = JSON.parse(rawBody) as Record<string, unknown>;
					if (typeof parsed["title"] === "string") title = parsed["title"];
					if (Array.isArray(parsed["permission"]))
						permission = parsed["permission"];
				} catch {
					/* ignore */
				}
			}
			if (title !== undefined) {
				this.renamedSessions.set(id, title);
				this.renameInSessionListFallback(id, title);
				const injected = this.injectedSessions.get(id);
				if (injected) injected["title"] = title;
			}
			const fallbackList = this.getSessionListFallback();
			const found = fallbackList.find((s) => s["id"] === id);
			const session = this.injectedSessions.get(id) ??
				found ?? { id, title: title ?? "mock-title" };
			if (permission) {
				// Match Permission.merge: append rather than replace session rules.
				session["permission"] = [
					...(Array.isArray(session["permission"])
						? session["permission"]
						: []),
					...permission,
				];
				this.injectedSessions.set(id, { ...session });
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(session));
			const updateQueue =
				this.getActiveQueue(this.exactQueues, exact) ??
				this.getActiveQueue(this.normalizedQueues, normalized);
			const recordedUpdate = updateQueue?.[0];
			if (recordedUpdate?.sseEvents) {
				if (updateQueue && updateQueue.length > 1) updateQueue.shift();
				this.diag(
					"session_update_sse",
					`${exact} count=${recordedUpdate.sseEvents.length}`,
				);
				this.emitEvents(recordedUpdate.sseEvents);
			}
			return;
		}

		if (method === "GET" && /^\/session\/[^/]+$/.test(basePath)) {
			const session = this.injectedSessions.get(
				basePath.split("/").pop() ?? "",
			);
			if (session) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(session));
				return;
			}
		}

		if (method === "GET" && basePath === "/session/search") {
			const queryString = path.split("?")[1] ?? "";
			const params = new URLSearchParams(queryString);
			const query = (
				params.get("q") ??
				params.get("query") ??
				""
			).toLowerCase();

			// Search both fallback list and injected sessions
			const fallbackList = this.getSessionListFallback();
			const allSessions = [...fallbackList];
			for (const [id, session] of this.injectedSessions) {
				if (!allSessions.some((s) => s["id"] === id)) {
					const renamedTitle = this.renamedSessions.get(id);
					allSessions.push(
						renamedTitle ? { ...session, title: renamedTitle } : { ...session },
					);
				}
			}
			const matches = allSessions
				.filter((s) => !this.deletedSessionIds.has(s["id"] as string))
				.filter((s) => {
					const title = String(s["title"] ?? "").toLowerCase();
					return title.includes(query);
				});

			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(matches));
			return;
		}

		// When SSE has emitted session.status:idle for a session, the status
		// endpoint must agree — the real OpenCode server is consistent. Without
		// this, the status poller consumes stale "busy" queue entries and
		// re-injects processing state after SSE already delivered "done".
		if (method === "GET" && basePath === "/session/status") {
			// A fresh-server recording can first sample status mid-turn. Inventory
			// must not make that future busy sample queue the turn that starts replay.
			if (this.idleBeforeFirstPrompt && this.promptsFired === 0) {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end("{}");
				return;
			}
			const statusQueue =
				this.getActiveQueue(this.exactQueues, exact) ??
				this.getActiveQueue(this.normalizedQueues, normalized);
			if (statusQueue) {
				// As for any read: a status recorded after a prompt the test has not
				// sent yet would report that turn busy before it starts, so the
				// previous status repeats instead.
				const lastRead = this.lastReads.get(statusQueue);
				const statusEntry =
					lastRead && (statusQueue[0]?.afterPrompts ?? 0) > this.promptsFired
						? lastRead
						: ((statusQueue.length > 1 ? statusQueue.shift() : undefined) ??
							statusQueue[0]);
				if (statusEntry) this.lastReads.set(statusQueue, statusEntry);
				if (
					statusEntry &&
					(this.sseIdleSessions.size > 0 || this.sseBusySessions.size > 0)
				) {
					const body =
						typeof statusEntry.responseBody === "object" &&
						statusEntry.responseBody !== null
							? { ...(statusEntry.responseBody as Record<string, unknown>) }
							: statusEntry.responseBody;
					// Remove sessions that SSE has confirmed idle
					if (typeof body === "object" && body !== null) {
						for (const sid of this.sseIdleSessions) {
							delete (body as Record<string, unknown>)[sid];
						}
						for (const sid of this.sseBusySessions) {
							(body as Record<string, unknown>)[sid] = { type: "busy" };
						}
					}
					res.writeHead(statusEntry.status, {
						"Content-Type": "application/json",
					});
					res.end(JSON.stringify(body));
					return;
				}
				if (statusEntry) {
					res.writeHead(statusEntry.status, {
						"Content-Type": "application/json",
					});
					res.end(JSON.stringify(statusEntry.responseBody));
					return;
				}
			}
			// No queue — return empty status
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify(
					Object.fromEntries(
						[...this.sseBusySessions].map((sid) => [sid, { type: "busy" }]),
					),
				),
			);
			return;
		}

		// After a prompt_async has been processed, SSE events accumulate message
		// data in sseMessages. Serve these when the queue would return empty.
		if (
			method === "GET" &&
			/^\/session\/[^/]+\/message$/.test(basePath) &&
			!this.exactQueues.get(exact)?.[0]?.sticky
		) {
			const segments = basePath.split("/");
			const sessionId = segments[2];
			const sessionMsgs = sessionId
				? this.sseMessages.get(sessionId)
				: undefined;
			if (sessionMsgs) {
				let messages = [...sessionMsgs.values()];
				const query = new URL(path, "http://127.0.0.1").searchParams;
				const before = query.get("before");
				if (before != null) {
					const beforeIndex = messages.findIndex(
						(message) => message.info["id"] === before,
					);
					messages = beforeIndex >= 0 ? messages.slice(0, beforeIndex) : [];
				}
				const limitText = query.get("limit");
				if (limitText != null) {
					const limit = Number.parseInt(limitText, 10);
					if (Number.isFinite(limit) && limit >= 0) {
						messages = messages.slice(Math.max(0, messages.length - limit));
					}
				}
				const response = messages.map((m) => ({
					info: m.info,
					parts: m.parts,
				}));
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(response));
				return;
			}
		}

		// Look up exact path first, then fall back to normalized (parameterized).
		// Exact match ensures that requests for a specific session ID get the
		// correct recorded response. Normalized fallback handles session IDs
		// not present in the recording (e.g. init-time fetches for pre-existing
		// sessions the recording didn't explicitly interact with).
		const queue =
			this.getActiveQueue(this.exactQueues, exact) ??
			this.getActiveQueue(this.normalizedQueues, normalized);

		// Older recordings omit the server-level connectivity probe.
		if (!queue && method === "GET" && basePath === "/global/health") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					healthy: true,
					version: this.recording.opencodeVersion,
				}),
			);
			return;
		}

		// OpenCode answers an abort with `true`, busy or idle, and recordings
		// rarely capture one. Stop now fails when the abort does.
		if (
			!queue &&
			method === "POST" &&
			/^\/session\/[^/]+\/abort$/.test(basePath)
		) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("true");
			return;
		}

		// Recordings capture /permission/:id/reply; conduit answers on the
		// session-scoped route, which OpenCode also answers with `true`.
		if (!queue && method === "POST" && answered) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end("true");
			return;
		}

		// OpenCode's fork copies the messages before messageID (all without one)
		// into a new session, re-iding every message and part. Recordings rarely
		// capture one; 82tn.52 copies a session whole before truncating it.
		const forked = /^\/session\/([^/]+)\/fork$/.exec(basePath)?.[1];
		if (!queue && method === "POST" && forked) {
			const { messageID } = JSON.parse(rawBody || "{}") as {
				messageID?: string;
			};
			const source = [...(this.sseMessages.get(forked)?.values() ?? [])];
			const end = source.findIndex(({ info }) => info["id"] === messageID);
			const id = `ses_mock${this.sessionTag}${String(++this.sessionCounter).padStart(3, "0")}`;
			const ids = new Map(
				source.map(({ info }, index) => [
					info["id"],
					`msg_mockfork_${id}_${index}`,
				]),
			);
			this.sseMessages.set(
				id,
				new Map(
					source.slice(0, end < 0 ? undefined : end).map(({ info, parts }) => {
						const copy = String(ids.get(info["id"]));
						return [
							copy,
							{
								info: {
									...info,
									id: copy,
									sessionID: id,
									...(typeof info["parentID"] === "string" && {
										parentID: ids.get(info["parentID"]) ?? info["parentID"],
									}),
								},
								parts: parts.map((part, at) => ({
									...part,
									id: `prt_mockfork_${copy}_${at}`,
									sessionID: id,
									messageID: copy,
								})),
							},
						];
					}),
				),
			);
			const now = Date.now();
			const session: Session = {
				id,
				slug: id,
				projectID: "mock-project",
				directory: this.sessionDirectories.get(forked) ?? this.defaultDirectory,
				title: `${String(this.injectedSessions.get(forked)?.["title"] ?? forked)} (fork)`,
				version: "1.19.1",
				time: { created: now, updated: now },
			};
			this.sessionDirectories.set(id, session.directory);
			this.injectedSessions.set(id, { ...session });
			this.injectIntoSessionListFallback(session);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(session));
			return;
		}

		if (!queue) {
			res.writeHead(404);
			res.end(
				JSON.stringify({ error: "no queued response", exact, normalized }),
			);
			return;
		}

		// Dequeue next response, or repeat last if exhausted. A read recorded
		// after a prompt the test has not sent yet would leak that turn's
		// outcome, so it waits and the previous read repeats instead.
		const head = queue[0];
		const lastRead = this.lastReads.get(queue);
		const entry =
			method === "GET" &&
			lastRead &&
			(head?.afterPrompts ?? 0) > this.promptsFired
				? lastRead
				: ((queue.length > 1 ? queue.shift() : undefined) ?? head);
		if (method === "GET" && entry) this.lastReads.set(queue, entry);
		if (!entry) {
			res.writeHead(404);
			res.end(JSON.stringify({ error: "empty queue", exact, normalized }));
			return;
		}
		if (entry.sseEvents) {
			this.diag("rest_sse", `${exact} count=${entry.sseEvents.length}`);
			this.emitEvents(entry.sseEvents);
		}

		// Detect prompt_async — emit the corresponding SSE segment.
		// Rewrite session IDs in SSE events so that conduit routes them
		// to the session the test is actually using (not the recording's).
		if (
			method === "POST" &&
			path.includes("/prompt_async") &&
			entry.status < 400
		) {
			this.promptsFired++;
			const sseClientCount = this.sseClients.size;
			const hold = this.nextPromptHold;
			this.nextPromptHold = undefined;

			// Extract the actual session ID the test is prompting
			const promptMatch = /\/session\/([^/]+)\/prompt_async/.exec(path);
			const actualSessionId = promptMatch?.[1];
			if (actualSessionId) {
				const target = this.pendingReverts.get(actualSessionId);
				if (target) {
					const messages = [
						...(this.sseMessages.get(actualSessionId)?.keys() ?? []),
					];
					const cut = messages.indexOf(target);
					if (cut >= 0)
						this.injectSSEEvents(
							messages.slice(cut).map((messageID) => ({
								type: "message.removed",
								properties: { sessionID: actualSessionId, messageID },
							})),
						);
					this.pendingReverts.delete(actualSessionId);
				}
			}

			// Determine which recorded session ID to replace:
			// promptsFired=1 → recordedPromptSessionIds[0], etc.
			const recordedSessionId =
				this.recordedPromptSessionIds[this.promptsFired - 1];
			const body = JSON.parse(rawBody ?? "{}") as { messageID?: string };
			const userEcho = this.sseSegments[this.promptsFired]?.find((event) => {
				const info = event.properties["info"] as
					| Record<string, unknown>
					| undefined;
				return (
					event.type === "message.updated" &&
					info?.["role"] === "user" &&
					info["sessionID"] === recordedSessionId
				);
			})?.properties["info"] as { id: string } | undefined;
			if (body.messageID && userEcho)
				this.promptMessageIds.set(userEcho.id, body.messageID);

			// Build the session ID mapping for rewriting
			const sessionIdMap =
				actualSessionId &&
				recordedSessionId &&
				actualSessionId !== recordedSessionId
					? { from: recordedSessionId, to: actualSessionId }
					: undefined;

			if (this.promptsFired === 1) {
				const combined = [
					...(this.sseSegments[0] ?? []),
					...(this.sseSegments[1] ?? []),
				];
				this.diag(
					"prompt_async",
					`#${this.promptsFired} seg0=${this.sseSegments[0]?.length ?? 0} seg1=${this.sseSegments[1]?.length ?? 0} combined=${combined.length} sseClients=${sseClientCount}${sessionIdMap ? ` rewrite=${sessionIdMap.from.slice(0, 12)}→${sessionIdMap.to.slice(0, 12)}` : ""}`,
				);
				this.emitEvents(combined, sessionIdMap, hold);
			} else {
				const segment = this.sseSegments[this.promptsFired] ?? [];
				this.diag(
					"prompt_async",
					`#${this.promptsFired} segment=${segment.length} sseClients=${sseClientCount}${sessionIdMap ? ` rewrite=${sessionIdMap.from.slice(0, 12)}→${sessionIdMap.to.slice(0, 12)}` : ""}`,
				);
				this.emitEvents(segment, sessionIdMap, hold);
			}
		}

		if (/\/summarize$/.test(basePath)) await this.summarizeHold;
		if (/\/abort$/.test(basePath)) await this.abortHold;
		if (entry.status === 204) {
			res.writeHead(204);
			res.end();
		} else {
			res.writeHead(entry.status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(this.rewriteMessageIds(entry.responseBody)));
		}
	}

	private handleSse(res: ServerResponse): void {
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		});

		// Disable Nagle's algorithm so each res.write() is sent immediately.
		// Without this, small SSE frames are delayed by TCP buffering (up to
		// 200ms per write), causing event delivery to lag seconds behind
		// the mock's emission loop — breaking integration test timeouts.
		res.socket?.setNoDelay(true);

		// Flush headers so the client's body reader starts streaming.
		// SSE comments (lines starting with ':') are ignored by clients.
		res.write(": ok\n\n");

		// Real OpenCode's first SSE frame is always server.connected; conduit
		// treats the first yielded event (not the HTTP accept) as its connect
		// signal, so the mock must be faithful here.
		this.writeSse(res, "server.connected", {});

		// Real OpenCode emits server.heartbeat as a data event every 10s
		// (Stream.tick in its event route). A comment keepalive would yield no
		// event, and conduit's 30s staleness watchdog would tear down any
		// harness connection that idles past 30s.
		const interval = setInterval(() => {
			if (!res.writableEnded) {
				this.writeSse(res, "server.heartbeat", {});
			}
		}, 10_000);
		this.keepaliveIntervals.add(interval);

		this.sseClients.add(res);
		this.diag("sse_connect", `clients=${this.sseClients.size}`);

		res.on("close", () => {
			this.sseClients.delete(res);
			this.globalSseClients.delete(res);
			this.diag("sse_disconnect", `clients=${this.sseClients.size}`);
			clearInterval(interval);
			this.keepaliveIntervals.delete(interval);
		});
	}

	private writeSse(
		client: ServerResponse,
		type: string,
		properties: Record<string, unknown>,
	): void {
		if (!this.globalSseClients.has(client)) {
			client.write(`data: ${JSON.stringify({ type, properties })}\n\n`);
			return;
		}
		const info = properties["info"] as
			| { id?: string; sessionID?: string }
			| undefined;
		const part = properties["part"] as { sessionID?: string } | undefined;
		const sessionId =
			properties["sessionID"] ?? part?.sessionID ?? info?.sessionID ?? info?.id;
		const directory =
			typeof sessionId === "string"
				? (this.sessionDirectories.get(sessionId) ?? this.defaultDirectory)
				: this.defaultDirectory;
		const payload = { id: `evt_mock_${++this.eventCounter}`, type, properties };
		const envelope =
			type === "server.connected" || type === "server.heartbeat"
				? { payload }
				: { directory, project: "global", payload };
		client.write(`data: ${JSON.stringify(envelope)}\n\n`);
	}

	/**
	 * Inject SSE events directly into all connected SSE clients.
	 * For use in tests that need to trigger conduit behavior (e.g., done events)
	 * without going through the recorded queue system.
	 */
	public injectSSEEvents(
		events: Array<{ type: string; properties: Record<string, unknown> }>,
	): void {
		const batch: SseEvent[] = events.map((e) => ({
			type: e.type,
			properties: e.properties,
			delayMs: 0,
		}));
		this.emitEvents(batch);
	}

	/**
	 * Rewrite session IDs in SSE event properties.
	 * Only replaces occurrences of `map.from` with `map.to` so that
	 * events for other sessions (e.g. session.created for the NEXT session)
	 * are left untouched.
	 */
	private rewriteSessionIds(
		properties: Record<string, unknown>,
		map: { from: string; to: string },
	): Record<string, unknown> {
		const props = structuredClone(properties);
		// Top-level sessionID (most common: message.part.delta, session.status, etc.)
		if (props["sessionID"] === map.from) {
			props["sessionID"] = map.to;
		}
		// Nested in part (message.part.updated)
		const part = props["part"] as Record<string, unknown> | undefined;
		if (part && part["sessionID"] === map.from) {
			part["sessionID"] = map.to;
		}
		// Nested in info (session.updated, message.updated)
		const info = props["info"] as Record<string, unknown> | undefined;
		if (info) {
			if (info["id"] === map.from) info["id"] = map.to;
			if (info["sessionID"] === map.from) info["sessionID"] = map.to;
		}
		return props;
	}

	private emitEvents(
		events: SseEvent[],
		sessionIdMap?: { from: string; to: string },
		hold?: { type: string; untilReleased: Promise<void> },
	): void {
		if (events.length === 0) return;
		this.diag(
			"emit_start",
			`count=${events.length} types=${[...new Set(events.map((e) => e.type))].join(",")} sseClients=${this.sseClients.size}`,
		);

		void (async () => {
			let emitCount = 0;
			for (const event of events) {
				// No artificial delay — integration tests care about ordering,
				// not timing fidelity. Delays cause event pipeline accumulation
				// that exceeds waitFor timeouts.

				const heldFor = event.properties["requestID"];
				if (
					this.answers &&
					/^(permission|question)\.(replied|rejected)$/.test(event.type) &&
					typeof heldFor === "string"
				) {
					await this.answer(heldFor, this.answers).promise;
				}

				const properties = this.rewriteMessageIds(
					sessionIdMap
						? this.rewriteSessionIds(event.properties, sessionIdMap)
						: event.properties,
				) as Record<string, unknown>;

				let delivered = false;
				for (const client of this.sseClients) {
					if (!client.writableEnded) {
						this.writeSse(client, event.type, properties);
						delivered = true;
					}
				}

				// Track session.status:idle events so GET /session/status
				// stays consistent with SSE (prevents stale "busy" queue
				// entries from re-injecting processing state).
				// Only update when the event was actually delivered — if the
				// SSE consumer hasn't connected yet, the status poller's
				// secondary done-delivery path must remain functional.
				if (delivered && event.type === "session.status") {
					const status = properties["status"] as { type?: string } | undefined;
					const sid = properties["sessionID"] as string | undefined;
					if (status?.type === "idle" && sid) {
						this.sseIdleSessions.add(sid);
						this.sseBusySessions.delete(sid);
					} else if (status?.type === "busy" && sid) {
						this.sseIdleSessions.delete(sid);
						this.sseBusySessions.add(sid);
					}
				}

				// Accumulate messages from SSE events so GET /session/{id}/message
				// returns non-empty data after a prompt_async has been processed.
				this.trackSseMessage(event.type, properties);

				emitCount++;
				if (
					hold &&
					event.type === hold.type &&
					(event.type !== "session.status" ||
						(properties["status"] as { type?: string } | undefined)?.type ===
							"busy")
				) {
					this.diag("prompt_held", event.type);
					await hold.untilReleased;
					hold = undefined;
				}
			}
			this.diag("emit_done", `emitted=${emitCount}/${events.length}`);
		})();
	}

	private rewriteMessageIds(value: unknown): unknown {
		if (Array.isArray(value))
			return value.map((item) => this.rewriteMessageIds(item));
		if (value === null || typeof value !== "object") return value;
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				typeof item === "string" &&
				["id", "messageID", "parentID"].includes(key)
					? (this.promptMessageIds.get(item) ?? item)
					: this.rewriteMessageIds(item),
			]),
		);
	}

	/**
	 * Track message data from SSE events to build GET /session/{id}/message responses.
	 * Called for every emitted SSE event. Accumulates message.updated (info) and
	 * message.part.updated (parts) into sseMessages per session.
	 */
	private trackSseMessage(
		type: string,
		properties: Record<string, unknown>,
	): void {
		if (type === "message.removed") {
			const sessionId = properties["sessionID"] as string | undefined;
			const messageId = properties["messageID"] as string | undefined;
			if (sessionId && messageId)
				this.sseMessages.get(sessionId)?.delete(messageId);
		} else if (type === "message.updated") {
			const info = properties["info"] as Record<string, unknown> | undefined;
			if (!info) return;
			const sessionId = info["sessionID"] as string | undefined;
			const messageId = info["id"] as string | undefined;
			if (!sessionId || !messageId) return;
			let sessionMap = this.sseMessages.get(sessionId);
			if (!sessionMap) {
				sessionMap = new Map();
				this.sseMessages.set(sessionId, sessionMap);
			}
			const existing = sessionMap.get(messageId);
			if (existing) {
				existing.info = { ...info };
			} else {
				sessionMap.set(messageId, { info: { ...info }, parts: [] });
			}
		} else if (type === "message.part.updated") {
			const part = properties["part"] as Record<string, unknown> | undefined;
			if (!part) return;
			const sessionId = part["sessionID"] as string | undefined;
			const messageId = part["messageID"] as string | undefined;
			const partId = part["id"] as string | undefined;
			if (!sessionId || !messageId || !partId) return;
			let sessionMap = this.sseMessages.get(sessionId);
			if (!sessionMap) {
				sessionMap = new Map();
				this.sseMessages.set(sessionId, sessionMap);
			}
			let msg = sessionMap.get(messageId);
			if (!msg) {
				msg = { info: { id: messageId, sessionID: sessionId }, parts: [] };
				sessionMap.set(messageId, msg);
			}
			// Update existing part or append new one
			const existingIdx = msg.parts.findIndex((p) => p["id"] === partId);
			if (existingIdx >= 0) {
				msg.parts[existingIdx] = { ...part };
			} else {
				msg.parts.push({ ...part });
			}
		}
	}

	private handleUpgrade(
		req: IncomingMessage,
		socket: import("node:stream").Duplex,
		head: Buffer,
		wss: WebSocketServer,
	): void {
		const urlPath = req.url ?? "";
		const ptyMatch = /\/pty\/([^/]+)\/connect/.exec(urlPath);

		if (!ptyMatch?.[1]) {
			socket.destroy();
			return;
		}

		const ptyId = ptyMatch[1];
		this.diagnostics.push({
			ts: Date.now(),
			event: "pty_connect",
			detail: ptyId,
		});
		if (this.rejectedPtyConnections.has(ptyId)) {
			socket.destroy();
			return;
		}
		const queue = this.ptyQueues.get(ptyId);

		if (!queue || queue.length === 0) {
			// No recording data — accept connection in echo mode
			wss.handleUpgrade(req, socket, head, (ws) => {
				// Send an initial prompt so xterm has content
				if (ws.readyState === WebSocket.OPEN) {
					ws.send("$ ");
				}
				ws.on("message", (data: Buffer, isBinary: boolean) => {
					// Echo text frames back as output
					if (!isBinary && ws.readyState === WebSocket.OPEN) {
						ws.send(data.toString());
					}
				});
			});
			return;
		}

		// Find and consume the pty-open interaction
		const openIdx = queue.findIndex((ix) => ix.kind === "pty-open");
		if (openIdx < 0) {
			// Has queue data but no pty-open — fall back to echo mode
			wss.handleUpgrade(req, socket, head, (ws) => {
				ws.on("message", (data: Buffer, isBinary: boolean) => {
					if (!isBinary && ws.readyState === WebSocket.OPEN) {
						ws.send(data.toString());
					}
				});
			});
			return;
		}
		queue.splice(openIdx, 1);

		wss.handleUpgrade(req, socket, head, (ws) => {
			void this.replayPtyOutput(ptyId, ws);

			ws.on("message", (_data, isBinary) => {
				if (isBinary) return;
				const currentQueue = this.ptyQueues.get(ptyId);
				if (!currentQueue) return;
				const nextInput = currentQueue.findIndex(
					(ix) => ix.kind === "pty-input",
				);
				if (nextInput >= 0) {
					currentQueue.splice(nextInput, 1);
				}
			});
		});
	}

	private async replayPtyOutput(ptyId: string, ws: WebSocket): Promise<void> {
		const queue = this.ptyQueues.get(ptyId);
		if (!queue) return;

		while (queue.length > 0) {
			const next = queue[0];
			if (!next) break;

			if (next.kind === "pty-output") {
				queue.shift();
				const delay = Math.min(next.delayMs, 1);
				if (delay > 0) {
					await new Promise<void>((r) => setTimeout(r, delay));
				}
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(next.data);
				}
			} else if (next.kind === "pty-close") {
				queue.shift();
				const delay = Math.min(next.delayMs, 1);
				if (delay > 0) {
					await new Promise<void>((r) => setTimeout(r, delay));
				}
				if (ws.readyState === WebSocket.OPEN) {
					const code =
						next.code === 1005 || next.code === 1006 ? 1000 : next.code;
					ws.close(code, next.reason);
				}
				return;
			} else if (next.kind === "pty-input") {
				// Wait for client to consume this input event
				await new Promise<void>((r) => setTimeout(r, 10));
				if (queue[0] === next) break;
			} else {
				queue.shift();
			}
		}
	}

	private cleanupSseClients(): void {
		for (const interval of this.keepaliveIntervals) {
			clearInterval(interval);
		}
		this.keepaliveIntervals.clear();

		for (const client of this.sseClients) {
			if (!client.writableEnded) {
				client.end();
			}
		}
		this.sseClients.clear();
	}

	private readBody(req: IncomingMessage): Promise<string | undefined> {
		return new Promise((resolve) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				if (chunks.length === 0) resolve(undefined);
				else resolve(Buffer.concat(chunks).toString());
			});
			req.on("error", () => resolve(undefined));
		});
	}
}
