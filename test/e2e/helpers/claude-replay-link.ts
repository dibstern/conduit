// The replay lane's Claude SDK for real runner processes.
//
// The test process keeps the one trace replayer: its plan, holds, forks and
// transcripts span sessions and daemon restarts. `serveClaudeReplay` serves it
// on a Unix socket. The daemon and every runner process load this module
// through CONDUIT_TEST_CLAUDE_QUERY_MODULE, and its `claudeSdk` forwards each
// call there. A connection carries one SDK query, so a runner that dies closes
// its query, as a dead Claude process would.

import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import type { ClaudeSubagentSdk } from "../../../src/lib/provider/claude/claude-subagent-materializer.js";
import type { ClaudeSdkSeam } from "../../../src/lib/types.js";
import { claudeSdk as fakeSdk } from "../../helpers/fake-claude-process-sdk.js";
import type { ClaudeTraceReplayer } from "./claude-trace-replayer.js";

export { resolveSettings } from "../../helpers/fake-claude-process-sdk.js";

type Query = ReturnType<ClaudeSdkSeam["query"]>;
type QueryParams = Parameters<ClaudeSdkSeam["query"]>[0];
type Options = NonNullable<QueryParams["options"]>;
type CanUseTool = NonNullable<Options["canUseTool"]>;

type Frame =
	| { id: number; method: string; args: readonly unknown[] }
	| { id: number; value?: unknown; error?: string };

/** Calls both ways over one socket, one JSON line per call or reply. */
function link(
	socket: Socket,
	handle: (method: string, args: readonly unknown[]) => unknown,
) {
	const waiting = new Map<
		number,
		{ resolve(value: unknown): void; reject(cause: Error): void }
	>();
	const closed = () => new Error("Claude replay link closed");
	const send = (frame: Frame) => {
		if (socket.writable) socket.write(`${JSON.stringify(frame)}\n`);
	};
	const answer = async (
		id: number,
		method: string,
		args: readonly unknown[],
	) => {
		try {
			send({ id, value: await handle(method, args) });
		} catch (cause) {
			send({ id, error: cause instanceof Error ? cause.message : `${cause}` });
		}
	};
	const lines = createInterface({ input: socket });
	// Readline raises its input's errors again; "close" below settles the calls.
	for (const source of [socket, lines]) source.on("error", () => {});
	lines.on("line", (line) => {
		let frame: Frame;
		try {
			frame = JSON.parse(line);
		} catch {
			// A process that died part way through a write leaves half a line.
			return void socket.destroy();
		}
		if ("method" in frame)
			return void answer(frame.id, frame.method, frame.args);
		const call = waiting.get(frame.id);
		waiting.delete(frame.id);
		if (frame.error === undefined) call?.resolve(frame.value);
		else call?.reject(new Error(frame.error));
	});
	socket.on("close", () => {
		for (const { reject } of waiting.values()) reject(closed());
		waiting.clear();
	});
	let calls = 0;
	return <T>(method: string, ...args: readonly unknown[]): Promise<T> => {
		const reply = new Promise<unknown>((resolve, reject) => {
			if (socket.destroyed) return reject(closed());
			calls += 1;
			waiting.set(calls, { resolve, reject });
			send({ id: calls, method, args });
		});
		// The SDK's close() returns nothing to await, so its reply may be dropped.
		reply.catch(() => {});
		return reply as Promise<T>;
	};
}

/**
 * Serves the replayer, and points this process and the runners it starts at
 * this module, until the returned function undoes both.
 */
export async function serveClaudeReplay(
	{ sdk }: ClaudeTraceReplayer,
	socketPath: string,
): Promise<() => Promise<void>> {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		let query: Query | undefined;
		const call = link(socket, async (method, args) => {
			if (method === "query") {
				const [options, configDir, asks] = args as [
					Options,
					QueryParams["configDir"],
					boolean,
				];
				const canUseTool: CanUseTool = (tool, input, { signal, ...rest }) => {
					signal.addEventListener("abort", () => {
						// Returned, Node would throw a closed link's rejection.
						void call("abortTools");
					});
					return call("canUseTool", tool, input, rest, signal.aborted);
				};
				query = sdk.query({
					prompt: {
						[Symbol.asyncIterator]: () => ({ next: () => call("prompt") }),
					},
					options: { ...options, ...(asks && { canUseTool }) },
					configDir,
				});
				return;
			}
			if (method === "titleQuery") {
				const titles: unknown[] = [];
				for await (const title of sdk.titleQuery({ prompt: String(args[0]) }))
					titles.push(title);
				return titles;
			}
			const owner = query ?? { ...sdk.fork, ...sdk.subagentSdk };
			return Reflect.apply(Reflect.get(owner, method), owner, args);
		});
		sockets.add(socket);
		socket.on("close", () => {
			sockets.delete(socket);
			query?.close();
		});
	}).listen(socketPath);
	await once(server, "listening");
	const env = {
		NODE_ENV: "test",
		CONDUIT_TEST_CLAUDE_QUERY_MODULE: import.meta.filename,
		CONDUIT_TEST_CLAUDE_REPLAY_SOCKET: socketPath,
	};
	const before = Object.keys(env).map(
		(key) => [key, process.env[key]] as const,
	);
	Object.assign(process.env, env);
	// Playwright loads TypeScript with its own hooks. A runner is a plain Node
	// child that inherits these flags, and its entry is TypeScript too.
	const execArgv = process.execArgv;
	process.execArgv = [...execArgv, "--import", import.meta.resolve("tsx")];
	return async () => {
		process.execArgv = execArgv;
		for (const [key, value] of before)
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		for (const socket of sockets) socket.destroy();
		server.close();
		await once(server, "close");
	};
}

const connect = (handle: Parameters<typeof link>[1] = () => {}) => {
	const path = process.env["CONDUIT_TEST_CLAUDE_REPLAY_SOCKET"];
	if (!path) throw new Error("Claude replay requires its socket");
	const socket = createConnection(path);
	return { socket, call: link(socket, handle) };
};

/** One call outside any query, on its own connection. */
const callOnce = async <T>(method: string, ...args: readonly unknown[]) => {
	const { socket, call } = connect();
	try {
		return await call<T>(method, ...args);
	} finally {
		socket.end();
	}
};

export const claudeSubagentSdk: ClaudeSubagentSdk = {
	listSubagents: (...args) => callOnce("listSubagents", ...args),
	getSubagentMessages: (...args) => callOnce("getSubagentMessages", ...args),
};

export const claudeSdk: ClaudeSdkSeam = {
	query(params) {
		// Capability and usage probes ask for no turn and are not in the plan.
		if (params.options?.maxTurns === 0) return fakeSdk.query(params);
		const { options, configDir } = params;
		const prompts = params.prompt[Symbol.asyncIterator]();
		let tools = new AbortController();
		const { socket, call } = connect((method, args) => {
			if (method === "prompt") return prompts.next();
			if (method === "abortTools") {
				tools.abort();
				tools = new AbortController();
				return;
			}
			const [tool, input, rest, aborted] = args as [
				...Parameters<CanUseTool>,
				boolean,
			];
			return options?.canUseTool?.(tool, input, {
				...rest,
				signal: aborted ? AbortSignal.abort() : tools.signal,
			});
		});
		// What the replayer reads of the options; the rest need not travel.
		const opened = call(
			"query",
			{
				cwd: options?.cwd,
				resume: options?.resume,
				resumeSessionAt: options?.resumeSessionAt,
				sessionId: options?.sessionId,
				forkSession: options?.forkSession,
				permissionMode: options?.permissionMode,
				env: { CLAUDE_CONFIG_DIR: options?.env?.["CLAUDE_CONFIG_DIR"] },
			},
			configDir,
			options?.canUseTool !== undefined,
		);
		// An open socket would keep a runner alive after its last query.
		const hangUp = () => socket.end();
		opened.catch(hangUp);
		// Every other method of the SDK's Query is the replayer's to answer.
		const query: Query = new Proxy({} as Query, {
			get: (_, method) =>
				method === Symbol.asyncIterator
					? () => query
					: typeof method === "string" && method !== "then"
						? (...args: readonly unknown[]) => {
								// A query the replayer refused fails every call with its cause.
								const reply = opened.then(() => call(method, ...args));
								reply.then(method === "close" ? hangUp : undefined, () => {});
								return reply;
							}
						: undefined,
		});
		return query;
	},
	titleQuery: async function* ({ prompt }) {
		yield* await callOnce<unknown[]>("titleQuery", prompt);
	},
	fork: {
		readTranscript: (...args) => callOnce("readTranscript", ...args),
		forkSession: (...args) => callOnce("forkSession", ...args),
	},
};
