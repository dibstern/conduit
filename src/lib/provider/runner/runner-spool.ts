import { appendFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { Deferred, Effect } from "effect";
import type { RunnerMessage, RunnerSocket } from "./runner-protocol.js";
import type {
	SessionFailure,
	SessionOutput,
	SessionOutputReply,
} from "./session-runner.js";

type OutputFrame = Extract<RunnerMessage, { type: "output" }>;

/**
 * Cleanup, the idle tail and a query's end must not hold the next SDK enqueue. Each notice remains
 * retained until its durable acknowledgement.
 */
const isNotice = (output: SessionOutput) =>
	output.type === "release-sink" ||
	(output.type === "event" &&
		(output.event.type === "evidence.query_ended" ||
			(output.event.type === "session.status" &&
				typeof output.event.data === "object" &&
				output.event.data !== null &&
				"status" in output.event.data &&
				output.event.data.status === "idle")));

/** The live runner owns the spool. It never opens Conduit's event store. */
export class RunnerSpool {
	private sequence = 0;
	private connection: RunnerSocket | undefined;
	private spooled = false;
	private spooledBytes = 0;
	private acknowledgedBytes = 0;
	private spooledThroughSequence = 0;
	private readonly retained = new Map<number, OutputFrame>();
	private readonly drainWaiters = new Set<() => void>();
	private readonly waiters = new Map<
		number,
		Deferred.Deferred<SessionOutputReply, SessionFailure>
	>();
	private readonly pendingInteractions = new Map<
		string,
		{ sequence: number; output: SessionOutput }
	>();
	constructor(
		private readonly filename: string,
		/** Stamped at emit, so a replay keeps its origin query's count (CONTRACT 6.1). */
		private readonly querySeq: () => number,
	) {
		writeFileSync(filename, "", { mode: 0o600 });
	}

	get hasHeldWork(): boolean {
		if (this.pendingInteractions.size > 0) return true;
		// 8.3: an unacknowledged confirmation is no work, so it never delays an idle exit.
		for (const { output } of this.retained.values())
			if (
				output.type !== "event" ||
				output.event.type !== "evidence.tasks_confirmed"
			)
				return true;
		return false;
	}

	get pendingOutputs(): readonly {
		sequence: number;
		output: SessionOutput;
	}[] {
		return [...this.pendingInteractions.values()];
	}

	drainEffect(): Effect.Effect<void> {
		return Effect.callback<void>((resume) => {
			if (this.retained.size === 0) {
				resume(Effect.void);
				return;
			}
			const complete = () => {
				if (this.retained.size > 0) return;
				this.drainWaiters.delete(complete);
				resume(Effect.void);
			};
			this.drainWaiters.add(complete);
			return Effect.sync(() => {
				this.drainWaiters.delete(complete);
			});
		});
	}

	/** Fence output already allocated now; subsequent background output cannot extend it. */
	drainThroughEffect(throughSequence = this.sequence): Effect.Effect<void> {
		return Effect.callback<void>((resume) => {
			const complete = () => {
				const first = this.retained.keys().next();
				if (!first.done && first.value <= throughSequence) return;
				this.drainWaiters.delete(complete);
				resume(Effect.void);
			};
			this.drainWaiters.add(complete);
			complete();
			return Effect.sync(() => {
				this.drainWaiters.delete(complete);
			});
		});
	}

	attach(connection: RunnerSocket, acknowledgedSequence: number): void {
		this.connection = connection;
		this.truncate(acknowledgedSequence);
		for (const frame of this.retained.values()) connection.write(frame);
	}

	disconnect(connection: RunnerSocket): void {
		if (this.connection !== connection) return;
		this.connection = undefined;
		this.writeSpool();
		for (const [sequence, frame] of this.retained) {
			// A transcript cursor needs the store's reply before it can emit.
			if (frame.output.type === "read-subagent-transcript") continue;
			const waiter = this.waiters.get(sequence);
			if (waiter) Deferred.doneUnsafe(waiter, Effect.succeed({}));
			this.waiters.delete(sequence);
		}
	}

	reply(message: Extract<RunnerMessage, { type: "output-reply" }>): void {
		if (message.sequence === undefined) return;
		const waiter = this.waiters.get(message.sequence);
		if (waiter)
			Deferred.doneUnsafe(
				waiter,
				message.failure
					? Effect.fail(message.failure)
					: Effect.succeed(message.result ?? {}),
			);
		this.waiters.delete(message.sequence);
		if (!message.failure) this.truncate(message.sequence);
	}

	emit(
		output: SessionOutput,
		querySeq = this.querySeq(),
	): Effect.Effect<SessionOutputReply, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			// Deferred construction may yield. Allocate the sequence only once
			// waiter registration and frame writing can run without interruption.
			const waiter = isNotice(output)
				? undefined
				: yield* Deferred.make<SessionOutputReply, SessionFailure>();
			const sequence = ++this.sequence;
			const frame: OutputFrame = {
				type: "output",
				outputId: String(sequence),
				sequence,
				output,
				querySeq,
			};
			if (
				output.type === "permission-request" ||
				output.type === "question-request"
			)
				this.pendingInteractions.set(output.request.requestId, {
					sequence,
					output,
				});
			else if (output.type === "cancel-interaction")
				this.pendingInteractions.delete(output.requestId);
			else if (output.type === "release-sink")
				for (const [id, pending] of this.pendingInteractions)
					if (
						"sinkId" in pending.output &&
						pending.output.sinkId === output.sinkId
					)
						this.pendingInteractions.delete(id);
			this.retained.set(sequence, frame);
			if (
				waiter &&
				(this.connection || output.type === "read-subagent-transcript")
			)
				this.waiters.set(sequence, waiter);
			if (this.connection) this.connection.write(frame);
			else {
				this.spooled = true;
				const line = `${JSON.stringify(frame)}\n`;
				appendFileSync(this.filename, line);
				this.spooledBytes += Buffer.byteLength(line);
				this.spooledThroughSequence = sequence;
				if (output.type !== "read-subagent-transcript") return {};
			}
			return waiter ? yield* Deferred.await(waiter) : {};
		});
	}

	private truncate(sequence: number): void {
		for (const [retainedSequence, frame] of this.retained) {
			if (retainedSequence > sequence) break;
			if (this.waiters.has(retainedSequence)) continue;
			this.retained.delete(retainedSequence);
			if (this.spooled && retainedSequence <= this.spooledThroughSequence)
				this.acknowledgedBytes += Buffer.byteLength(JSON.stringify(frame)) + 1;
		}
		for (const complete of [...this.drainWaiters]) complete();
		// Reclaim at least half the file per rewrite, keeping replay compaction
		// linear in backlog size. A complete ack always leaves an empty file.
		if (
			this.spooled &&
			(this.retained.size === 0 ||
				this.acknowledgedBytes >= this.spooledBytes / 2)
		)
			this.writeSpool();
	}

	private writeSpool(): void {
		const contents = [...this.retained.values()]
			.map((frame) => `${JSON.stringify(frame)}\n`)
			.join("");
		const temporary = `${this.filename}.tmp`;
		try {
			writeFileSync(temporary, contents, { mode: 0o600 });
			renameSync(temporary, this.filename);
		} finally {
			rmSync(temporary, { force: true });
		}
		this.spooled = this.retained.size > 0;
		this.spooledBytes = Buffer.byteLength(contents);
		this.acknowledgedBytes = 0;
		this.spooledThroughSequence = this.sequence;
	}
}
