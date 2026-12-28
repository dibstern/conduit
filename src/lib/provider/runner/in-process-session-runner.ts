import { randomUUID } from "node:crypto";
import { Effect, type Scope } from "effect";
import { isRecord } from "../../utils.js";
import type { TurnResult } from "../types.js";
import type { RunnerPayload } from "./runner-payload.js";
import { currentRunnerProcessId } from "./runner-receipts.js";
import { RunnerSinkBindings } from "./runner-sink-bindings.js";
import {
	makeSendScopes,
	type SendScope,
	type SendScopes,
} from "./send-scope.js";
import type {
	NativeSessionRunner,
	SessionCommand,
	SessionFailure,
	SessionOutput,
	SessionOutputReply,
} from "./session-runner.js";

/**
 * Numbers this runner's task facts in the order it emits them (CONTRACT 8.3, hyx7k.16). The count
 * outlives every query, so an output a host drops leaves a gap, and a stored output replays under
 * the position it already carries.
 */
const makeTaskPositions = () => {
	let position = 0;
	return (output: SessionOutput): SessionOutput =>
		output.type === "event" &&
		(output.event.type === "evidence.tasks_snapshot" ||
			output.event.type === "evidence.task_event") &&
		isRecord(output.event.data)
			? {
					...output,
					event: {
						...output.event,
						data: { ...output.event.data, position: ++position },
					},
				}
			: output;
};

export const makeInProcessSessionRunner = (
	makePayload: (
		sinks: RunnerSinkBindings,
	) => Effect.Effect<RunnerPayload, never, Scope.Scope>,
	emit: (
		output: SessionOutput,
	) => Effect.Effect<SessionOutputReply, SessionFailure>,
): Effect.Effect<NativeSessionRunner, never, Scope.Scope> =>
	Effect.gen(function* () {
		const scope = yield* Effect.scope;
		const processId = randomUUID();
		const stamp = makeTaskPositions();
		const sinks = new RunnerSinkBindings((output) =>
			Effect.suspend(() => emit(stamp(output))).pipe(
				Effect.provideService(currentRunnerProcessId, processId),
			),
		);
		const payload = yield* makePayload(sinks);
		const sendScopes = yield* makeSendScopes();
		const runner = new InProcessSessionRunner(
			payload,
			sinks,
			scope,
			sendScopes,
			processId,
		);
		yield* Effect.addFinalizer(() =>
			runner.executeEffect({ type: "shutdown" }).pipe(Effect.ignore),
		);
		return runner;
	});

/** Executes sends concurrently: only the payload decides how a steer is admitted. */
export class InProcessSessionRunner implements NativeSessionRunner {
	private readonly sessions = new Set<string>();
	getControlProcessIdEffect(
		sessionId: string,
	): Effect.Effect<string | undefined> {
		return Effect.sync(() =>
			this.sessions.has(sessionId) ? this.processId : undefined,
		);
	}
	constructor(
		private readonly payload: RunnerPayload,
		private readonly sinks: RunnerSinkBindings,
		private readonly scope: Scope.Scope,
		readonly sendScopes: SendScopes,
		private readonly processId: string,
	) {}
	retainsSend(send: SendScope): boolean {
		return this.sinks.retainsSend(send);
	}
	abortSend(send: SendScope): void {
		this.sinks.abortSend(send);
	}

	hasLiveProcessEffect(
		sessionId: string,
		processId?: string,
	): Effect.Effect<boolean> {
		return Effect.sync(
			() =>
				(processId === undefined || processId === this.processId) &&
				this.sessions.has(sessionId),
		);
	}
	hasActiveTurnsEffect(sessionId: string): Effect.Effect<boolean> {
		return (
			this.payload.hasActiveTurnsEffect?.(sessionId) ?? Effect.succeed(false)
		);
	}
	hasDemandEffect(sessionId: string): Effect.Effect<boolean> {
		return (
			this.payload.hasDemandEffect?.(sessionId) ??
			this.hasActiveTurnsEffect(sessionId)
		);
	}
	hasPendingSubagentFinalizers(sessionId: string): boolean {
		return this.payload.hasPendingSubagentFinalizers?.(sessionId) ?? false;
	}
	getResumeSessionIdEffect(sessionId: string) {
		return (
			this.payload.getResumeSessionIdEffect?.(sessionId) ??
			Effect.succeed(undefined)
		);
	}
	getNativeSessionEffect(sessionId: string) {
		return (
			this.payload.getNativeSessionEffect?.(sessionId) ??
			Effect.succeed(undefined)
		);
	}

	executeEffect(
		command: Extract<SessionCommand, { type: "send-turn" }>,
		send: SendScope,
	): Effect.Effect<TurnResult, SessionFailure>;
	executeEffect(
		command: Exclude<SessionCommand, { type: "send-turn" }>,
		send?: SendScope,
	): Effect.Effect<void, SessionFailure>;
	executeEffect(
		command: SessionCommand,
		send: SendScope,
	): Effect.Effect<TurnResult | undefined, SessionFailure>;
	executeEffect(
		command: SessionCommand,
		send?: SendScope,
	): Effect.Effect<TurnResult | undefined, SessionFailure> {
		if (command.type === "send-turn" && !send)
			return Effect.die("Send command requires its admitted handle");
		return this.executeCommand(command, send);
	}

	executeNativeEffect(
		command: SessionCommand,
	): Effect.Effect<TurnResult | undefined, SessionFailure> {
		return this.executeCommand(command);
	}

	private executeCommand(
		command: SessionCommand,
		send?: SendScope,
	): Effect.Effect<TurnResult | undefined, SessionFailure> {
		return Effect.gen({ self: this }, function* () {
			switch (command.type) {
				case "send-turn": {
					const handle = send;
					if (handle?.assignment._tag === "Closed")
						return yield* Effect.interrupt;
					if (handle) this.sendScopes.dispatch(handle, this.processId);
					this.sessions.add(command.input.sessionId);
					const sink = this.sinks.makeSessionSink(
						command.sinkId,
						command.input.sessionId,
						handle,
					);
					const controller = this.sinks.controller(command.sinkId);
					if (!controller)
						return yield* Effect.die("Missing runner sink binding");
					if (command.aborted) controller.abort();
					return yield* Effect.gen({ self: this }, function* () {
						yield* this.payload.prepareTurn?.(command, sink) ?? Effect.void;
						return yield* this.payload.sendTurn(
							command.input,
							sink,
							controller.signal,
						);
					}).pipe(
						Effect.map((result) =>
							(result.status === "accepted" || result.status === "completed") &&
							command.input.handoff
								? { ...result, handoff: command.input.handoff }
								: result,
						),
						Effect.ensuring(this.sinks.releaseSinkEffect(sink)),
					);
				}
				case "answer-permission":
				case "answer-question":
				case "interaction-failed":
				case "abort":
					if (command.type === "abort" && send?.assignment._tag === "Closed")
						return;
					return yield* this.sinks.settle(command);
				case "resolve-permission":
					if (
						!(yield* this.sinks.resolvePermission(
							command.sessionId,
							command.requestId,
							command.decision,
							command.control?.response,
						))
					)
						yield* this.payload.resolvePermission?.(
							command.sessionId,
							command.requestId,
							command.decision,
						) ?? Effect.void;
					return;
				case "resolve-question":
					if (
						!(yield* this.sinks.resolveQuestion(
							command.sessionId,
							command.requestId,
							command.answers,
							command.control?.operation,
						))
					)
						yield* this.payload.resolveQuestion?.(
							command.sessionId,
							command.requestId,
							command.answers,
						) ?? Effect.void;
					return;
				case "interrupt":
					return yield* this.payload.interrupt(
						command.sessionId,
						command.runIds,
						command.control?.requestedAt,
					);
				case "apply-live-settings":
					return yield* this.payload.applySettings(
						command.sessionId,
						command.settings,
					);
				case "end-session":
					yield* this.payload.endSession(
						command.sessionId,
						command.control?.retireRunIds,
					);
					this.sessions.delete(command.sessionId);
					return;
				case "pre-warm":
					this.sessions.add(command.sessionId);
					return yield* this.payload.preWarm?.(command) ?? Effect.void;
				case "shutdown":
					yield* (
						this.payload.shutdown?.() ??
						Effect.forEach(this.sessions, (id) => this.payload.endSession(id), {
							discard: true,
						})
					).pipe(
						Effect.ensuring(this.sinks.flushAllEffect().pipe(Effect.orDie)),
					);
					this.sessions.clear();
					return;
				case "shutdown-after-turn":
					if (this.payload.shutdownAfterTurn)
						return yield* this.payload.shutdownAfterTurn(command.sessionId);
					yield* Effect.gen({ self: this }, function* () {
						while (yield* this.hasActiveTurnsEffect(command.sessionId))
							yield* Effect.sleep("10 millis");
						yield* this.payload.endSession(command.sessionId);
					}).pipe(Effect.forkIn(this.scope));
					return;
				case "native-command":
					if (this.payload.sendNativeCommand)
						return yield* this.payload.sendNativeCommand(
							command.sessionId,
							command.commandId,
							command.text,
						);
					break;
				case "stop-task":
					if (this.payload.stopTask)
						return yield* this.payload.stopTask(
							command.sessionId,
							command.taskId,
						);
					break;
				case "set-permission-mode":
					if (this.payload.setPermissionMode)
						return yield* this.payload.setPermissionMode(
							command.sessionId,
							command.mode,
						);
					break;
			}
			return yield* Effect.fail({
				operation: "executeCommand",
				message: `Unsupported runner command: ${command.type}`,
			});
		}).pipe(Effect.map((result) => result ?? undefined));
	}
}
