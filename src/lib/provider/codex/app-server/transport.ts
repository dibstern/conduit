import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
	Cause,
	Data,
	Deferred,
	Effect,
	Queue,
	Semaphore,
	Stream,
} from "effect";

export interface AppServerExit {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly stderrTail: string;
}

export class AppServerExited extends Data.TaggedError(
	"AppServerExited",
)<AppServerExit> {
	override get message(): string {
		return `Codex app-server exited (code ${this.code}, signal ${this.signal})${this.stderrTail ? `: ${this.stderrTail}` : ""}`;
	}
}

export class AppServerLineTooLong extends Data.TaggedError(
	"AppServerLineTooLong",
)<{
	readonly maxBytes: number;
}> {}

export class AppServerIoError extends Data.TaggedError("AppServerIoError")<{
	readonly operation: string;
	readonly cause: unknown;
}> {}

export type AppServerTransportError =
	| AppServerExited
	| AppServerLineTooLong
	| AppServerIoError;

export interface AppServerTransport {
	readonly send: (
		message: unknown,
	) => Effect.Effect<void, AppServerTransportError>;
	readonly messages: Stream.Stream<unknown, AppServerTransportError>;
	readonly exit: Effect.Effect<AppServerExit>;
	readonly close: Effect.Effect<void>;
}

export interface SpawnAppServerOptions {
	readonly binary?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly cwd?: string;
}

const MAX_LINE_BYTES = 128 * 1024 * 1024;
const STDERR_TAIL_BYTES = 64 * 1024;

type AppServerChild = ChildProcessByStdio<Writable, Readable, Readable>;

type Resume = (effect: Effect.Effect<void, AppServerTransportError>) => void;

/** The child process and everything its event handlers update. */
interface ChildState {
	readonly child: AppServerChild;
	readonly messages: Queue.Queue<unknown, AppServerTransportError>;
	readonly exited: Deferred.Deferred<AppServerExit>;
	readonly pipesClosed: Deferred.Deferred<void>;
	readonly closed: Deferred.Deferred<void>;
	readonly decoder: TextDecoder;
	stderr: Buffer;
	hasExited: boolean;
	closing: boolean;
	fatal: AppServerTransportError | undefined;
	code: number | null;
	signal: NodeJS.Signals | null;
	drainTimer: ReturnType<typeof setTimeout> | undefined;
	fragments: string[];
	lineBytes: number;
}

const spawnChild = (options: SpawnAppServerOptions) =>
	Effect.try({
		try: () =>
			spawn(
				options.binary ??
					options.env?.["CONDUIT_CODEX_BINARY"] ??
					process.env["CONDUIT_CODEX_BINARY"] ??
					"codex",
				["app-server", "--listen", "stdio://"],
				{
					...(options.cwd === undefined ? {} : { cwd: options.cwd }),
					env: options.env ?? process.env,
					stdio: ["pipe", "pipe", "pipe"],
					detached: process.platform !== "win32",
				},
			),
		catch: (cause) => new AppServerIoError({ operation: "spawn", cause }),
	});

const exitDetails = (state: ChildState): AppServerExit => ({
	code: state.code,
	signal: state.signal,
	stderrTail: state.stderr.toString("utf8"),
});

const kill = (child: AppServerChild, signal: NodeJS.Signals) => {
	try {
		if (process.platform !== "win32" && child.pid)
			process.kill(-child.pid, signal);
		else child.kill(signal);
	} catch {
		// The process may have exited between the check and the signal.
	}
};

const fail = (state: ChildState, error: AppServerTransportError) => {
	if (state.fatal) return;
	state.fatal = error;
	Queue.failCauseUnsafe(state.messages, Cause.fail(error));
	kill(state.child, "SIGKILL");
};

const finishMessages = (state: ChildState) => {
	clearTimeout(state.drainTimer);
	Deferred.doneUnsafe(state.pipesClosed, Effect.void);
	Queue.failCauseUnsafe(
		state.messages,
		Cause.fail(new AppServerExited(exitDetails(state))),
	);
};

const closePipes = (state: ChildState) => {
	state.child.stdin.destroy();
	state.child.stdout.destroy();
	state.child.stderr.destroy();
	finishMessages(state);
};

const append = (state: ChildState, bytes: Buffer) => {
	state.lineBytes += bytes.byteLength;
	if (state.lineBytes > MAX_LINE_BYTES) {
		state.fragments = [];
		fail(state, new AppServerLineTooLong({ maxBytes: MAX_LINE_BYTES }));
		return;
	}
	state.fragments.push(state.decoder.decode(bytes, { stream: true }));
};

const emitLine = (state: ChildState) => {
	const line = (state.fragments.join("") + state.decoder.decode()).replace(
		/\r$/,
		"",
	);
	const bytes = state.lineBytes;
	state.fragments = [];
	state.lineBytes = 0;
	if (line.trim().length === 0) return;
	try {
		const message: unknown = JSON.parse(line);
		Queue.offerUnsafe(state.messages, message);
	} catch {
		console.warn("codex.decode_failed", { method: "unknown", bytes });
	}
};

const readStdout = (state: ChildState, chunk: Buffer) => {
	let start = 0;
	while (start < chunk.length && !state.fatal) {
		const newline = chunk.indexOf(10, start);
		append(state, chunk.subarray(start, newline < 0 ? chunk.length : newline));
		if (state.fatal || newline < 0) break;
		emitLine(state);
		start = newline + 1;
	}
};

const recordExit = (
	state: ChildState,
	code: number | null,
	signal: NodeJS.Signals | null,
) => {
	state.hasExited = true;
	state.code = code;
	state.signal = signal;
	Deferred.doneUnsafe(state.exited, Effect.succeed(exitDetails(state)));
};

const onChildExit = (
	state: ChildState,
	code: number | null,
	signal: NodeJS.Signals | null,
) => {
	if (process.platform !== "win32") kill(state.child, "SIGKILL");
	recordExit(state, code, signal);
	// Drain final output, but do not wait forever for inherited pipe FDs.
	state.drainTimer = setTimeout(() => closePipes(state), 2000);
};

const listen = (state: ChildState) => {
	const { child } = state;
	child.stderr.on("data", (chunk: Buffer) => {
		state.stderr = Buffer.concat([state.stderr, chunk]).subarray(
			-STDERR_TAIL_BYTES,
		);
	});
	child.stdout.on("data", (chunk: Buffer) => readStdout(state, chunk));
	child.stdout.on("end", () => {
		if (!state.fatal && state.lineBytes > 0) emitLine(state);
	});
	child.stdout.on("error", (cause) =>
		fail(state, new AppServerIoError({ operation: "read stdout", cause })),
	);
	child.stderr.on("error", (cause) =>
		fail(state, new AppServerIoError({ operation: "read stderr", cause })),
	);
	// Keep an error listener even when no write is waiting (notably on EPIPE).
	child.stdin.on("error", () => {});
	child.on("exit", (code, signal) => onChildExit(state, code, signal));
	child.once("close", (code, signal) => {
		recordExit(state, code, signal);
		finishMessages(state);
	});
	child.on("error", (cause) =>
		fail(state, new AppServerIoError({ operation: "child process", cause })),
	);
};

const stdinClosed = (state: ChildState) =>
	state.hasExited ||
	state.closing ||
	state.child.stdin.destroyed ||
	state.child.stdin.writableEnded;

const encodeLine = (message: unknown) =>
	Effect.try({
		try: () => {
			const json = JSON.stringify(message);
			if (json === undefined) throw new TypeError("Not a JSON message");
			return `${json}\n`;
		},
		catch: (cause) =>
			new AppServerIoError({ operation: "encode message", cause }),
	});

const writeFailure = (state: ChildState, cause: NodeJS.ErrnoException) =>
	cause.code === "EPIPE" || state.hasExited
		? new AppServerExited(exitDetails(state))
		: new AppServerIoError({ operation: "write stdin", cause });

/** Writes one line, resuming once it is flushed and stdin has room again. */
const writeToStdin = (state: ChildState, line: string, resume: Resume) => {
	const { child } = state;
	let done = false;
	let flushed = false;
	// Whether stdin can take more: write() accepted the line, or it drained.
	let writable = false;
	const cleanup = () => {
		child.stdin.off("error", onError);
		child.stdin.off("drain", onDrain);
		child.off("exit", onExit);
		child.off("close", onExit);
	};
	const finish = (effect: Effect.Effect<void, AppServerTransportError>) => {
		if (done) return;
		done = true;
		cleanup();
		resume(effect);
	};
	const onError = (cause: NodeJS.ErrnoException) =>
		finish(Effect.fail(writeFailure(state, cause)));
	const complete = () => {
		if (flushed && writable) finish(Effect.void);
	};
	const onDrain = () => {
		writable = true;
		complete();
	};
	const onExit = () =>
		finish(Effect.fail(new AppServerExited(exitDetails(state))));
	child.stdin.once("error", onError);
	child.stdin.once("drain", onDrain);
	child.once("exit", onExit);
	child.once("close", onExit);
	try {
		writable = child.stdin.write(line, (error) => {
			if (error) onError(error);
			else {
				flushed = true;
				complete();
			}
		});
		complete();
	} catch (cause) {
		onError(cause instanceof Error ? cause : new Error(String(cause)));
	}
	return Effect.sync(cleanup);
};

const writeLine = (state: ChildState, line: string, resume: Resume) => {
	if (stdinClosed(state)) {
		resume(Effect.fail(new AppServerExited(exitDetails(state))));
		return;
	}
	if (state.fatal) {
		resume(Effect.fail(state.fatal));
		return;
	}
	return writeToStdin(state, line, resume);
};

const sendLine = (state: ChildState, message: unknown) =>
	Effect.gen(function* () {
		if (stdinClosed(state))
			return yield* Effect.fail(new AppServerExited(exitDetails(state)));
		const line = yield* encodeLine(message);
		return yield* Effect.callback<void, AppServerTransportError>((resume) =>
			writeLine(state, line, resume),
		);
	});

const closeTransport = (state: ChildState) =>
	Effect.uninterruptible(
		Effect.gen(function* () {
			if (state.closing) return yield* Deferred.await(state.closed);
			state.closing = true;
			try {
				state.child.stdin.end();
			} catch {
				// A broken stdin is already closed.
			}
			if (!state.hasExited)
				yield* Deferred.await(state.exited).pipe(
					Effect.timeoutOption("2 seconds"),
				);
			if (!state.hasExited) {
				kill(state.child, "SIGTERM");
				yield* Deferred.await(state.exited).pipe(
					Effect.timeoutOption("2 seconds"),
				);
			}
			if (!state.hasExited) kill(state.child, "SIGKILL");
			yield* Deferred.await(state.exited);
			yield* Deferred.await(state.pipesClosed);
		}),
	).pipe(Effect.ensuring(Deferred.succeed(state.closed, undefined)));

const awaitSpawn = (child: AppServerChild) =>
	Effect.callback<void, AppServerIoError>((resume) => {
		const onSpawn = () => {
			cleanup();
			resume(Effect.void);
		};
		const onError = (cause: Error) => {
			cleanup();
			resume(Effect.fail(new AppServerIoError({ operation: "spawn", cause })));
		};
		const cleanup = () => {
			child.off("spawn", onSpawn);
			child.off("error", onError);
		};
		child.once("spawn", onSpawn);
		child.once("error", onError);
		return Effect.sync(cleanup);
	});

export const spawnAppServerTransport = (options: SpawnAppServerOptions = {}) =>
	Effect.acquireRelease(
		Effect.gen(function* () {
			const messages = yield* Queue.unbounded<
				unknown,
				AppServerTransportError
			>();
			const exited = yield* Deferred.make<AppServerExit>();
			const pipesClosed = yield* Deferred.make<void>();
			const closed = yield* Deferred.make<void>();
			const writes = yield* Semaphore.make(1);
			const child = yield* spawnChild(options);
			const state: ChildState = {
				child,
				messages,
				exited,
				pipesClosed,
				closed,
				decoder: new TextDecoder(),
				stderr: Buffer.alloc(0),
				hasExited: false,
				closing: false,
				fatal: undefined,
				code: null,
				signal: null,
				drainTimer: undefined,
				fragments: [],
				lineBytes: 0,
			};
			listen(state);
			yield* awaitSpawn(child);
			return {
				send: (message: unknown) =>
					writes.withPermits(1)(sendLine(state, message)),
				messages: Stream.fromQueue(messages),
				exit: Deferred.await(exited).pipe(Effect.map(() => exitDetails(state))),
				close: closeTransport(state),
			} satisfies AppServerTransport;
		}),
		(transport) => transport.close,
	);
