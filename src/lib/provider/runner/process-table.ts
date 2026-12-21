import {
	type ExecFileException,
	execFile,
	execFileSync,
} from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { Brand, Context, Data, Effect, Scheduler } from "effect";
import {
	type Observed,
	type ProcessMember,
	type StartTime,
	sameProcess,
} from "./process-identity.js";

export {
	type Observed,
	ProcessMember,
	ProcessStart,
	StartTime,
	sameProcess,
} from "./process-identity.js";

// Readers already prove the text nonempty; avoid compiling a schema on a read.
const startTime = Brand.nominal<StartTime>();
export interface Observation {
	readonly processes: ReadonlyMap<number, Observed>;
	readonly group: readonly ProcessMember[] | undefined;
}
type RecordedMember = {
	readonly pid: number;
	readonly startTime: string;
	readonly startKey?: string;
};
export type SignalTarget =
	| { readonly process: RecordedMember }
	| { readonly group: number; readonly pins: readonly RecordedMember[] };
export type SignalOutcome = "delivered" | "refused" | "failed" | "stale";
type StopSignal = "SIGTERM" | "SIGKILL";

export class ProcessTableError extends Data.TaggedError("ProcessTableError")<{
	readonly reason: string;
	readonly cause?: unknown;
}> {}

/** A process a full listing found, with its group and parent. */
export type Listed = Extract<
	Observed,
	{ readonly state: "running" | "zombie" }
> & {
	readonly pgid: number;
	readonly ppid: number;
};
/** A listening TCP socket: its port and the address that reaches it (a wildcard as loopback). */
export interface Listener {
	readonly port: number;
	readonly host: string;
}
/** What a process runs: its command line, its environment, and the files its cwd and stdout name. */
export interface Details {
	readonly command: string;
	readonly environment: ReadonlyMap<string, string>;
	readonly cwd?: string;
	readonly stdout?: string;
}
type Listing = Effect.Effect<ReadonlyMap<number, Listed>, ProcessTableError>;
type Listening = Effect.Effect<
	ReadonlyMap<number, readonly Listener[]>,
	ProcessTableError
>;
type Described = Effect.Effect<ReadonlyMap<number, Details>, ProcessTableError>;

export interface ProcessTable {
	identify(pids: readonly number[]): ReadonlyMap<number, Observed>;
	observe(query: {
		readonly pgid: number;
		readonly pids: readonly number[];
	}): Effect.Effect<Observation>;
	signal(target: SignalTarget, signal: StopSignal): SignalOutcome;
	argv(pid: number): readonly string[] | undefined;
	/** Every process on the host; fails rather than list part of the table. */
	list(): Listing;
	/** The current user's listening TCP sockets, by the pids holding them. */
	listening(): Listening;
	/** Each pid's details; a pid gone or unreadable is left out. */
	details(pids: readonly number[]): Described;
}

export interface ProcessAdapter {
	read(pids: readonly number[]): ReadonlyMap<number, Observed>;
	group(pgid: number): Effect.Effect<ReadonlyMap<number, Observed> | undefined>;
	signal(target: number, signal: StopSignal): void;
	argv(pid: number): readonly string[] | undefined;
	list(): Listing;
	listening(): Listening;
	details(pids: readonly number[]): Described;
}

const validPid = (pid: number) =>
	Number.isInteger(pid) && pid > 0 && pid <= 2147483647;

export function makeProcessTable(adapter: ProcessAdapter): ProcessTable {
	const table: ProcessTable = {
		identify(pids) {
			const result = new Map<number, Observed>();
			const valid = [...new Set(pids)].filter(validPid);
			let read: ReadonlyMap<number, Observed> | undefined;
			try {
				if (valid.length) read = adapter.read(valid);
			} catch {
				// An unreadable table is never evidence of exit.
			}
			for (const pid of pids)
				result.set(pid, read?.get(pid) ?? { state: "unknown" });
			return result;
		},
		observe: ({ pgid, pids }) =>
			Effect.gen(function* () {
				if (yield* Scheduler.PreventSchedulerYield)
					return yield* Effect.die(
						"Process-table observation inside a SQL write",
					);
				const before = table.identify(pids);
				const pins: ProcessMember[] = [];
				for (const [pid, seen] of before)
					if (seen.state === "running" && seen.pgid === pgid)
						pins.push({
							pid,
							startTime: seen.startTime,
							...(seen.startKey === undefined
								? {}
								: { startKey: seen.startKey }),
						});
				if (!pins.length) return { processes: before, group: undefined };
				const listed = yield* Effect.suspend(() => adapter.group(pgid)).pipe(
					Effect.catchDefect(() => Effect.succeed(undefined)),
				);
				const after = table.identify(pids);
				const pinned = pins.some((pin) => {
					const seen = after.get(pin.pid);
					return (
						sameProcess(pin, seen) === "same" &&
						seen?.state === "running" &&
						seen.pgid === pgid
					);
				});
				if (!pinned || !listed?.size)
					return { processes: after, group: undefined };
				const processes = new Map(listed);
				for (const [pid, seen] of after) processes.set(pid, seen);
				const group: ProcessMember[] = [];
				for (const [pid, seen] of listed) {
					if (
						(seen.state !== "running" && seen.state !== "zombie") ||
						seen.pgid !== pgid
					)
						return { processes: after, group: undefined };
					group.push({
						pid,
						startTime: seen.startTime,
						...(seen.startKey === undefined ? {} : { startKey: seen.startKey }),
					});
				}
				return { processes, group };
			}),
		signal(target, signal) {
			const pins = "process" in target ? [target.process] : target.pins;
			const seen = table.identify(pins.map((pin) => pin.pid));
			if (
				!pins.some((pin) => {
					const current = seen.get(pin.pid);
					return (
						sameProcess(pin, current) === "same" &&
						("process" in target ||
							(current?.state === "running" && current.pgid === target.group))
					);
				})
			)
				return "stale";
			const pid = "process" in target ? target.process.pid : -target.group;
			if (
				!Number.isInteger(pid) ||
				pid === 0 ||
				Math.abs(pid) > 2147483647 ||
				("group" in target && target.group <= 0)
			)
				return "stale";
			try {
				adapter.signal(pid, signal);
				return "delivered";
			} catch (error) {
				return error instanceof Error &&
					"code" in error &&
					(error.code === "EPERM" || error.code === "EACCES")
					? "refused"
					: "failed";
			}
		},
		argv(pid) {
			if (!validPid(pid)) return undefined;
			try {
				return adapter.argv(pid);
			} catch {
				return undefined;
			}
		},
		list: () => adapter.list(),
		listening: () => adapter.listening(),
		details(pids) {
			const valid = [...new Set(pids)].filter(validPid);
			return valid.length ? adapter.details(valid) : Effect.succeed(new Map());
		},
	};
	return table;
}

export function makeMemoryProcessAdapter(input: {
	/** Read on every call, so a getter can stand for a table that changes. */
	readonly processes: ReadonlyMap<number, Observed>;
	readonly argv?: ReadonlyMap<number, readonly string[]>;
	readonly group?: ProcessAdapter["group"];
	readonly signal?: ProcessAdapter["signal"];
	readonly list?: ProcessAdapter["list"];
	readonly listening?: ProcessAdapter["listening"];
	readonly details?: ProcessAdapter["details"];
}): ProcessAdapter & {
	readonly calls: {
		reads: number[][];
		groups: number[];
		signals: { target: number; signal: StopSignal }[];
	};
} {
	const calls: {
		reads: number[][];
		groups: number[];
		signals: { target: number; signal: StopSignal }[];
	} = { reads: [], groups: [], signals: [] };
	const none = () => Effect.succeed(new Map());
	const { list = none, listening = none, details = none } = input;
	return {
		list,
		listening,
		details,
		calls,
		read: (pids) => {
			calls.reads.push([...pids]);
			return new Map(
				pids.map((pid) => [pid, input.processes.get(pid) ?? { state: "gone" }]),
			);
		},
		group: (pgid) =>
			Effect.suspend(() => {
				calls.groups.push(pgid);
				if (input.group) return input.group(pgid);
				const result = new Map<number, Observed>();
				for (const [pid, seen] of input.processes) {
					if (seen.state === "unknown") return Effect.succeed(undefined);
					if (
						(seen.state === "running" || seen.state === "zombie") &&
						seen.pgid === pgid
					)
						result.set(pid, seen);
				}
				return Effect.succeed(result);
			}),
		signal: (target, signal) => {
			calls.signals.push({ target, signal });
			input.signal?.(target, signal);
		},
		argv: (pid) => input.argv?.get(pid),
	};
}

function absent(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ESRCH";
	}
}

/**
 * A listing command's stdout. Exit 1 is allowed where `missing` says what it means: no match
 * ("empty", with no output) or some named pid gone ("partial"). Any other exit, any stderr, a
 * timeout or a failed spawn fails.
 */
function listed(
	command: string,
	args: readonly string[],
	timeout: number,
	missing?: "empty" | "partial",
): Effect.Effect<string, ProcessTableError> {
	return Effect.callback((resume) => {
		let child: ReturnType<typeof execFile>;
		try {
			child = execFile(
				command,
				args,
				{
					encoding: "utf8",
					env: { ...process.env, LC_ALL: "C" },
					maxBuffer: 16 * 1024 * 1024,
					timeout,
				},
				(error, stdout, stderr) =>
					resume(outcome(command, missing, error, stdout, stderr)),
			);
		} catch (cause) {
			resume(
				Effect.fail(
					new ProcessTableError({ reason: `${command} did not start`, cause }),
				),
			);
			return;
		}
		return Effect.sync(() => {
			child.kill();
		});
	});
}

function outcome(
	command: string,
	missing: "empty" | "partial" | undefined,
	error: ExecFileException | null,
	stdout: string,
	stderr: string,
): Effect.Effect<string, ProcessTableError> {
	const allowed =
		error === null ||
		(error.code === 1 &&
			(missing === "partial" || (missing === "empty" && stdout === "")));
	return allowed && stderr === ""
		? Effect.succeed(stdout)
		: Effect.fail(
				new ProcessTableError({
					reason: `${command} failed: ${stderr.slice(0, 200) || error?.message}`,
					cause: error,
				}),
			);
}

/** A process's details; a cwd or stdout that names no file (a pipe, a socket) is left out. */
function detailsOf(
	command: string,
	environment: readonly string[],
	cwd = "",
	stdout = "",
): Details {
	return {
		command,
		environment: environmentOf(environment),
		...(cwd.startsWith("/") ? { cwd } : {}),
		...(stdout.startsWith("/") ? { stdout } : {}),
	};
}

/** A listening address as the address to connect to: a wildcard as loopback, IPv4-mapped as IPv4. */
function hostOf(bytes: Uint8Array): string {
	const ipv4 = (four: Uint8Array) =>
		four.every((byte) => byte === 0) ? "127.0.0.1" : four.join(".");
	if (bytes.length === 4) return ipv4(bytes);
	if (
		bytes.subarray(0, 10).every((byte) => byte === 0) &&
		bytes[10] === 0xff &&
		bytes[11] === 0xff
	)
		return ipv4(bytes.subarray(12));
	if (bytes.every((byte) => byte === 0)) return "::1";
	const words = Buffer.from(bytes);
	return Array.from({ length: 8 }, (_, i) =>
		words.readUInt16BE(2 * i).toString(16),
	).join(":");
}

/** `NAME=value` entries as an environment; the first of a repeated name wins, as getenv's does. */
function environmentOf(entries: readonly string[]): Map<string, string> {
	const environment = new Map<string, string>();
	for (const entry of entries) {
		const at = entry.indexOf("=");
		const name = entry.slice(0, at);
		if (at > 0 && !environment.has(name))
			environment.set(name, entry.slice(at + 1));
	}
	return environment;
}

const ownUid = process.getuid?.() ?? 0;

/** `ps -o pid=,ppid=,pgid=,stat=,lstart=` rows; a line it cannot read fails the listing. */
function psListing(
	stdout: string,
): Effect.Effect<Map<number, Listed>, ProcessTableError> {
	const result = new Map<number, Listed>();
	for (const line of stdout.split("\n").filter((line) => line.trim())) {
		const [, pid, ppid, pgid, stat, start] =
			/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*?)\s*$/.exec(line) ?? [];
		if (!start)
			return Effect.fail(new ProcessTableError({ reason: `ps line ${line}` }));
		result.set(Number(pid), {
			state: stat?.startsWith("Z") ? "zombie" : "running",
			ppid: Number(ppid),
			pgid: Number(pgid),
			startTime: startTime(start),
		});
	}
	return Effect.succeed(result);
}

/** `lsof -F tn` listening sockets: `p` starts a process, `t` names a socket's type, `n` its address. */
function lsofListening(
	stdout: string,
): Effect.Effect<Map<number, Listener[]>, ProcessTableError> {
	const result = new Map<number, Listener[]>();
	let sockets: Listener[] | undefined;
	let type = "";
	for (const line of stdout.split("\n").filter(Boolean)) {
		const value = line.slice(1);
		if (line[0] === "p" && /^\d+$/.test(value))
			result.set(Number(value), (sockets = []));
		else if (line[0] === "f" || line[0] === "t") type = value;
		else {
			const listener = line[0] === "n" ? lsofAddress(value, type) : undefined;
			if (!listener || !sockets)
				return Effect.fail(
					new ProcessTableError({ reason: `lsof line ${line}` }),
				);
			sockets.push(listener);
		}
	}
	return Effect.succeed(result);
}

/** `<host>:<port>`, the host `*` for a wildcard (as loopback) and an IPv6 host bracketed. */
function lsofAddress(name: string, type: string): Listener | undefined {
	const at = name.lastIndexOf(":");
	const port = Number(name.slice(at + 1));
	const host = name.slice(0, at).replace(/^\[|\]$/g, "");
	if (at < 0 || !Number.isInteger(port) || port <= 0) return undefined;
	return {
		port,
		host: host !== "*" ? host : type === "IPv6" ? "::1" : "127.0.0.1",
	};
}

/** `pid=,command=` rows of ps. */
function psCommands(stdout: string): Map<number, string> {
	return new Map(
		stdout.split("\n").flatMap((line): [number, string][] => {
			const [, pid, command] = /^\s*(\d+) (.*)$/.exec(line) ?? [];
			return pid ? [[Number(pid), command ?? ""]] : [];
		}),
	);
}

/** `lsof -F fn` file paths, by `<pid> <fd>`; a pipe or a socket has none. */
function lsofPaths(stdout: string): Map<string, string> {
	const paths = new Map<string, string>();
	let pid = "";
	let fd = "";
	for (const line of stdout.split("\n"))
		if (line[0] === "p") pid = line.slice(1);
		else if (line[0] === "f") fd = line.slice(1);
		else if (line.startsWith("n/")) paths.set(`${pid} ${fd}`, line.slice(1));
	return paths;
}

/** Details from ps's commands, the same with their environment appended, and lsof's paths. */
function psDetails(
	plain: string,
	withEnvironment: string,
	files: string,
): Map<number, Details> {
	const environments = psCommands(withEnvironment);
	const paths = lsofPaths(files);
	return new Map(
		[...psCommands(plain)].map(([pid, command]) => {
			const line = environments.get(pid) ?? "";
			// ps -E appends the environment to the command, flattened: a value is cut at its
			// first whitespace.
			const environment = line.startsWith(command)
				? line.slice(command.length).trim().split(/\s+/)
				: [];
			return [
				pid,
				detailsOf(
					command,
					environment,
					paths.get(`${pid} cwd`),
					paths.get(`${pid} 1`),
				),
			];
		}),
	);
}

export function makePsProcessAdapter(): ProcessAdapter {
	const list = (timeout: number): Listing =>
		listed(
			"ps",
			["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart="],
			timeout,
		).pipe(Effect.flatMap(psListing));
	return {
		group: (pgid) =>
			list(1000).pipe(
				Effect.map(
					(all) => new Map([...all].filter(([, seen]) => seen.pgid === pgid)),
				),
				Effect.orElseSucceed(() => undefined),
			),
		list: () => list(5000),
		listening: () =>
			listed(
				"lsof",
				[
					"-nP",
					"-w",
					"-a",
					"-iTCP",
					"-sTCP:LISTEN",
					"-u",
					String(ownUid),
					"-F",
					"tn",
				],
				5000,
				"empty",
			).pipe(Effect.flatMap(lsofListening)),
		details: (pids) =>
			Effect.all(
				[
					listed(
						"ps",
						["-ww", "-o", "pid=,command=", "-p", pids.join(",")],
						5000,
						"partial",
					),
					listed(
						"ps",
						// The environment flag: -E on macOS, the BSD-style e on procps (which rejects -E).
						[
							...(process.platform === "darwin" ? ["-wwE"] : ["-ww", "e"]),
							"-o",
							"pid=,command=",
							"-p",
							pids.join(","),
						],
						5000,
						"partial",
					),
					// Linux's lsof prints the fd field only when asked for it.
					listed(
						"lsof",
						[
							"-nP",
							"-w",
							"-a",
							"-d",
							"cwd,1",
							"-p",
							pids.join(","),
							"-F",
							"fn",
						],
						5000,
						"partial",
					),
				],
				{ concurrency: "unbounded" },
			).pipe(
				Effect.map(([plain, withEnvironment, files]) =>
					psDetails(plain, withEnvironment, files),
				),
			),
		signal: (target, signal) => {
			process.kill(target, signal);
		},
		read(pids) {
			const result = new Map<number, Observed>();
			for (const pid of pids)
				if (absent(pid)) result.set(pid, { state: "gone" });
			const live = pids.filter((pid) => !result.has(pid));
			if (!live.length) return result;
			try {
				const output = execFileSync(
					"ps",
					["-o", "pid=,pgid=,lstart=,stat=", "-p", live.join(",")],
					{
						encoding: "utf8",
						env: { ...process.env, LC_ALL: "C" },
						stdio: ["ignore", "pipe", "ignore"],
						timeout: 1000,
					},
				);
				for (const line of output.split("\n")) {
					const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s+(\S+)\s*$/.exec(line);
					if (match?.[1] && match[2] && match[3] && match[4])
						result.set(Number(match[1]), {
							state: match[4].startsWith("Z") ? "zombie" : "running",
							pgid: Number(match[2]),
							startTime: startTime(match[3]),
						});
				}
			} catch {
				// Match the existing point reader: failed ps is not proof of exit.
			}
			for (const pid of live)
				if (!result.has(pid))
					result.set(pid, { state: absent(pid) ? "gone" : "unknown" });
			return result;
		},
		argv(pid) {
			const command = execFileSync(
				"ps",
				["-ww", "-o", "command=", "-p", String(pid)],
				{
					encoding: "utf8",
					env: { ...process.env, LC_ALL: "C" },
					stdio: ["ignore", "pipe", "ignore"],
					timeout: 1000,
				},
			).trim();
			// ps flattens argv without quoting. Exact boundaries require a native adapter.
			return command ? command.split(/\s+/) : undefined;
		},
	};
}

/** libSystem's process calls through node:ffi; throws where node:ffi is missing or disabled. */
function libSystem() {
	// Node emits this synchronously while loading the builtin. Restore the hook
	// immediately so no other warning or later emitter is affected.
	const emitWarning = process.emitWarning;
	let ffi: typeof import("node:ffi") | undefined;
	try {
		process.emitWarning = (warning: string | Error, ...options: unknown[]) => {
			if (
				warning ===
					"FFI is an experimental feature and might change at any time" &&
				options[0] === "ExperimentalWarning"
			)
				return;
			Reflect.apply(emitWarning, process, [warning, ...options]);
		};
		ffi = process.getBuiltinModule("node:ffi");
	} finally {
		process.emitWarning = emitWarning;
	}
	if (!ffi)
		throw new Error(
			process.execArgv.includes("--no-experimental-ffi")
				? "FFI disabled by --no-experimental-ffi"
				: "node:ffi missing or disabled",
		);
	return {
		binding: ffi,
		functions: ffi.dlopen("/usr/lib/libSystem.B.dylib", {
			sysctl: {
				arguments: [
					"pointer",
					"uint32",
					"pointer",
					"pointer",
					"pointer",
					"uint64",
				],
				return: "int32",
			},
			localtime_r: { arguments: ["pointer", "pointer"], return: "pointer" },
			getpgid: { arguments: ["int32"], return: "int32" },
			__error: { arguments: [], return: "pointer" },
			proc_listpids: {
				arguments: ["uint32", "uint32", "pointer", "int32"],
				return: "int32",
			},
			proc_pidinfo: {
				arguments: ["int32", "int32", "uint64", "pointer", "int32"],
				return: "int32",
			},
			proc_pidfdinfo: {
				arguments: ["int32", "int32", "int32", "pointer", "int32"],
				return: "int32",
			},
		}).functions,
	};
}

/**
 * Calls `read` until what it reports fits its buffer, doubling the buffer: a list that fills it
 * may have been cut short. Returns the buffer and the byte count it reported.
 */
function untilFits(
	read: (buffer: Buffer) => number,
	initial: Buffer,
): [Buffer, number] {
	let buffer = initial;
	let bytes = read(buffer);
	while (bytes >= buffer.length) {
		buffer = Buffer.alloc(buffer.length * 2);
		bytes = read(buffer);
	}
	return [buffer, bytes];
}

/** A socket_fdinfo's address when it is a listening TCP socket. */
function tcpListener(socket: Buffer): Listener | undefined {
	// SOCKINFO_TCP, TSI_S_LISTEN
	if (socket.readInt32LE(256) !== 2 || socket.readInt32LE(344) !== 1)
		return undefined;
	// in_sockinfo: the local port in network order, the address IPv6 when INI_IPV6.
	return {
		port: socket.readUInt16BE(268),
		host: hostOf(
			socket.readUInt8(288) & 2
				? socket.subarray(312, 328)
				: socket.subarray(324, 328),
		),
	};
}

/** This user's listening TCP sockets: each of its processes' socket fds, read through libproc. */
function darwinListening(
	lib: ReturnType<typeof libSystem>["functions"],
): Map<number, Listener[]> {
	const [pids, bytes] = untilFits(
		(buffer) => lib.proc_listpids(4, ownUid, buffer, buffer.length), // PROC_UID_ONLY
		Buffer.alloc(4 * 4096),
	);
	if (bytes < 0) throw new Error("proc_listpids failed");
	let fds: Buffer = Buffer.alloc(8 * 256);
	const socket = Buffer.alloc(792); // socket_fdinfo
	const result = new Map<number, Listener[]>();
	for (let at = 0; at + 4 <= bytes; at += 4) {
		const pid = pids.readInt32LE(at);
		// PROC_PIDLISTFDS; a process gone since the listing has none.
		let length: number;
		[fds, length] = untilFits(
			(buffer) => lib.proc_pidinfo(pid, 1, 0n, buffer, buffer.length),
			fds,
		);
		for (let fd = 0; fd + 8 <= length; fd += 8) {
			// PROX_FDTYPE_SOCKET, then PROC_PIDFDSOCKETINFO.
			const listener =
				fds.readUInt32LE(fd + 4) === 2 &&
				lib.proc_pidfdinfo(
					pid,
					fds.readInt32LE(fd),
					3,
					socket,
					socket.length,
				) === socket.length
					? tcpListener(socket)
					: undefined;
			if (listener) result.set(pid, [...(result.get(pid) ?? []), listener]);
		}
	}
	return result;
}

/** The path a libproc call writes at `offset` of its `size`-byte struct; "" when the call fails. */
function libprocPath(
	read: (buffer: Buffer) => number,
	size: number,
	offset: number,
): string {
	const buffer = Buffer.alloc(size);
	if (read(buffer) !== size) return "";
	const end = buffer.indexOf(0, offset);
	return buffer.toString("utf8", offset, end < 0 ? size : end);
}

/** Each pid's details through libproc and its KERN_PROCARGS2 reader. */
function darwinDetails(
	lib: ReturnType<typeof libSystem>["functions"],
	procargs: (
		pid: number,
	) => { readonly args: string[]; readonly environment: string[] } | undefined,
	pids: readonly number[],
): Map<number, Details> {
	const result = new Map<number, Details>();
	for (const pid of pids) {
		try {
			const args = procargs(pid);
			if (!args) continue;
			// PROC_PIDVNODEPATHINFO (proc_vnodepathinfo): the cwd's path;
			// PROC_PIDFDVNODEPATHINFO (vnode_fdinfowithpath): fd 1's.
			const cwd = libprocPath(
				(buffer) => lib.proc_pidinfo(pid, 9, 0n, buffer, buffer.length),
				2352,
				152,
			);
			const stdout = libprocPath(
				(buffer) => lib.proc_pidfdinfo(pid, 1, 2, buffer, buffer.length),
				1200,
				176,
			);
			result.set(
				pid,
				detailsOf(args.args.join(" "), args.environment, cwd, stdout),
			);
		} catch {
			// Another user's process, or gone since it was named.
		}
	}
	return result;
}

export function makeDarwinProcessAdapter(): ProcessAdapter & {
	selfCheck(): void;
} {
	const { binding, functions } = libSystem();
	const mib = Buffer.alloc(16);
	const size = Buffer.alloc(8);
	const argMax = Buffer.alloc(4);
	mib.writeInt32LE(1, 0);
	mib.writeInt32LE(8, 4); // KERN_ARGMAX
	size.writeBigUInt64LE(4n);
	if (functions.sysctl(mib, 2, argMax, size, null, 0n) !== 0)
		throw new Error("sysctl KERN_ARGMAX failed");
	const argvCapacity = argMax.readInt32LE();
	if (argvCapacity <= 0 || argvCapacity > 8 * 1024 * 1024)
		throw new Error("sysctl KERN_ARGMAX outside supported bounds");
	// KERN_PROCARGS2 can succeed with a zero-filled payload when undersized,
	// rather than report ENOMEM. Reserve the kernel's maximum once.
	const buffers = {
		info: Buffer.alloc(648),
		group: Buffer.alloc(648 * 16),
		all: Buffer.alloc(648 * 1024),
		argv: Buffer.alloc(argvCapacity),
	};
	const tm = Buffer.alloc(56);
	function query(pid: number, kind: "info" | "group" | "all" | "argv"): Buffer {
		// CTL_KERN, then KERN_PROCARGS2 and the pid, or KERN_PROC and KERN_PROC_PID,
		// KERN_PROC_PGRP or KERN_PROC_ALL with its argument.
		const name = [
			1,
			...(kind === "argv"
				? [49, pid]
				: [14, ...{ info: [1, pid], group: [2, pid], all: [0] }[kind]]),
		];
		name.forEach((level, at) => {
			mib.writeInt32LE(level, 4 * at);
		});
		for (let attempt = 0; attempt < 4; attempt++) {
			const buffer = buffers[kind];
			size.writeBigUInt64LE(BigInt(buffer.length));
			const rc = functions.sysctl(mib, name.length, buffer, size, null, 0n);
			const length = Number(size.readBigUInt64LE());
			if (rc === 0 && length <= buffer.length)
				return buffer.subarray(0, length);
			const errno = binding.getInt32(functions.__error());
			if (rc === -1 && (errno === 3 || errno === 2))
				return buffer.subarray(0, 0);
			if (rc !== -1 || errno !== 12)
				throw new Error(`sysctl failed: errno ${errno}`);
			const capacity = Math.max(buffer.length * 2, length);
			// The whole table at kern.maxproc's ceiling of tens of thousands needs tens of MB.
			if (capacity > (kind === "all" ? 64 : 8) * 1024 * 1024)
				throw new Error("sysctl buffer limit exceeded");
			buffers[kind] = Buffer.alloc(capacity);
		}
		throw new Error("sysctl buffer kept growing");
	}
	function observed(info: Buffer): Omit<Listed, "ppid"> {
		const seconds = info.readBigInt64LE();
		const micros = info.readInt32LE(8);
		if (!functions.localtime_r(info.subarray(0, 8), tm))
			throw new Error("localtime_r failed");
		const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][
			tm.readInt32LE(24)
		];
		const month = [
			"Jan",
			"Feb",
			"Mar",
			"Apr",
			"May",
			"Jun",
			"Jul",
			"Aug",
			"Sep",
			"Oct",
			"Nov",
			"Dec",
		][tm.readInt32LE(16)];
		const date = String(tm.readInt32LE(12)).padStart(2, " ");
		const clock = [8, 4, 0]
			.map((offset) => String(tm.readInt32LE(offset)).padStart(2, "0"))
			.join(":");
		return {
			state: info.readUInt8(36) === 5 ? "zombie" : "running",
			pgid: info.readInt32LE(564),
			startTime: startTime(
				`${day} ${month} ${date} ${clock} ${tm.readInt32LE(20) + 1900}`,
			),
			startKey: `d:${seconds}.${micros}`,
		};
	}
	/**
	 * KERN_PROCARGS2: argc, the exec path and its padding, argv, then the environment up to an
	 * empty string (the "apple" strings after it are not environment).
	 */
	function procargs(pid: number) {
		const bytes = query(pid, "argv");
		if (bytes.length < 4) return undefined;
		const argc = bytes.readInt32LE();
		let offset = bytes.indexOf(0, 4);
		if (offset < 0 || argc <= 0) return undefined;
		while (offset < bytes.length && bytes[offset] === 0) offset++;
		const strings: string[] = [];
		while (offset < bytes.length) {
			const end = bytes.indexOf(0, offset);
			if (end < 0 || (end === offset && strings.length >= argc)) break;
			strings.push(bytes.toString("utf8", offset, end));
			offset = end + 1;
		}
		return strings.length < argc
			? undefined
			: { args: strings.slice(0, argc), environment: strings.slice(argc) };
	}

	return {
		selfCheck() {
			const own = query(process.pid, "info");
			if (
				own.length !== 648 ||
				own.readInt32LE(40) !== process.pid ||
				own.readInt32LE(560) !== process.ppid ||
				own.readInt32LE(564) !== functions.getpgid(0) ||
				Math.abs(
					Number(own.readBigInt64LE()) - (Date.now() / 1000 - process.uptime()),
				) > 5
			)
				throw new Error(
					"sysctl self-check failed: incompatible kinfo_proc layout or start time",
				);
		},
		group: (pgid) =>
			Effect.sync(() => {
				try {
					const bytes = query(pgid, "group");
					if (bytes.length % 648 !== 0) return undefined;
					const result = new Map<number, Observed>();
					for (let offset = 0; offset < bytes.length; offset += 648) {
						const info = bytes.subarray(offset, offset + 648);
						if (info.readInt32LE(564) !== pgid) return undefined;
						result.set(info.readInt32LE(40), observed(info));
					}
					return result;
				} catch {
					return undefined;
				}
			}),
		signal: (target, signal) => {
			process.kill(target, signal);
		},
		read(pids) {
			const result = new Map<number, Observed>();
			for (const pid of pids) {
				try {
					const info = query(pid, "info");
					if (!info.length) {
						result.set(pid, { state: "gone" });
						continue;
					}
					if (info.length !== 648 || info.readInt32LE(40) !== pid)
						throw new Error("unexpected kinfo_proc");
					result.set(pid, observed(info));
				} catch {
					result.set(pid, { state: "unknown" });
				}
			}
			return result;
		},
		argv: (pid) => procargs(pid)?.args,
		list: () =>
			Effect.try({
				try: () => {
					const bytes = query(0, "all");
					if (bytes.length % 648 !== 0)
						throw new Error("unexpected kinfo_proc");
					const result = new Map<number, Listed>();
					for (let offset = 0; offset < bytes.length; offset += 648) {
						const info = bytes.subarray(offset, offset + 648);
						result.set(info.readInt32LE(40), {
							...observed(info),
							ppid: info.readInt32LE(560),
						});
					}
					return result;
				},
				catch: (cause) =>
					new ProcessTableError({ reason: "sysctl KERN_PROC_ALL", cause }),
			}),
		listening: () =>
			Effect.try({
				try: () => darwinListening(functions),
				catch: (cause) =>
					new ProcessTableError({ reason: "libproc listening sockets", cause }),
			}),
		details: (pids) =>
			Effect.sync(() => darwinDetails(functions, procargs, pids)),
	};
}

function failedWith(error: unknown, ...codes: readonly string[]): boolean {
	return (
		error instanceof Error &&
		"code" in error &&
		codes.includes(String(error.code))
	);
}

/** A process's file, or undefined once it has exited or when it is another user's. */
function visible<A>(read: Promise<A>): Promise<A | undefined> {
	return read.catch((error: unknown) =>
		failedWith(error, "ENOENT", "ESRCH", "EACCES")
			? undefined
			: Promise.reject(error),
	);
}

async function procPids(proc: string): Promise<number[]> {
	return (await readdir(proc))
		.filter((entry) => /^\d+$/.test(entry))
		.map(Number);
}

/** Each pid's stat, or how reading it failed: 32 files open at a time, yielding between them. */
function procStats(proc: string) {
	return Effect.gen(function* () {
		const pids = yield* Effect.tryPromise(() => procPids(proc));
		const result = new Map<number, string | { readonly error: unknown }>();
		for (let offset = 0; offset < pids.length; offset += 32) {
			const slice = yield* Effect.forEach(
				pids.slice(offset, offset + 32),
				(pid) =>
					Effect.tryPromise(() => readFile(`${proc}/${pid}/stat`, "utf8")).pipe(
						Effect.catch((error) => Effect.succeed({ error: error.cause })),
						Effect.map((stat) => [pid, stat] as const),
					),
				{ concurrency: 16 },
			);
			for (const [pid, stat] of slice) result.set(pid, stat);
			yield* Effect.yieldNow;
		}
		return result;
	});
}

/**
 * The stats as a listing. As ps lists: a process gone since the listing, or another user's hidden
 * by hidepid, is left out; any other stat that cannot be read fails it.
 */
function procListing(
	stats: ReadonlyMap<number, string | { readonly error: unknown }>,
	observed: (
		pid: number,
		stat: string,
	) =>
		| { readonly ppid: number; readonly seen: Omit<Listed, "ppid"> }
		| undefined,
): Effect.Effect<Map<number, Listed>, ProcessTableError> {
	const result = new Map<number, Listed>();
	for (const [pid, stat] of stats) {
		const read = typeof stat === "string" ? observed(pid, stat) : undefined;
		if (read) result.set(pid, { ...read.seen, ppid: read.ppid });
		else if (
			typeof stat === "string" ||
			!failedWith(stat.error, "ENOENT", "ESRCH", "EACCES")
		)
			return Effect.fail(
				new ProcessTableError({
					reason: `proc ${pid}/stat unreadable`,
					cause: typeof stat === "string" ? stat : stat.error,
				}),
			);
	}
	return Effect.succeed(result);
}

/** net/tcp{,6} rows in state LISTEN (0A) owned by this user, by their fd link, `socket:[<inode>]`. */
async function procSockets(proc: string): Promise<Map<string, Listener>> {
	const tables = await Promise.all(
		["tcp", "tcp6"].map(async (table) =>
			procTcpListeners(
				table,
				await readFile(`${proc}/net/${table}`, "utf8").catch(
					// A kernel without IPv6 has no tcp6.
					(error: unknown) =>
						table === "tcp6" && failedWith(error, "ENOENT")
							? ""
							: Promise.reject(error),
				),
			),
		),
	);
	return new Map(tables.flat());
}

function procTcpListeners(table: string, text: string): [string, Listener][] {
	return text
		.split("\n")
		.slice(1)
		.filter((line) => line.trim())
		.flatMap((line): [string, Listener][] => {
			const [, address, port, state, uid, inode] =
				/^\s*\d+:\s+([\dA-F]+):([\dA-F]{4})\s+[\dA-F]+:[\dA-F]{4}\s+([\dA-F]{2})\s+\S+\s+\S+\s+\S+\s+(\d+)\s+\d+\s+(\d+)\s/.exec(
					line,
				) ?? [];
			if (!address || !port || !inode)
				throw new ProcessTableError({
					reason: `proc net/${table} line ${line}`,
				});
			if (state !== "0A" || Number(uid) !== ownUid) return [];
			const listener = {
				port: Number.parseInt(port, 16),
				// The address in hex, each 32-bit word in host (little-endian) order.
				host: hostOf(Buffer.from(address, "hex").swap32()),
			};
			return [[`socket:[${inode}]`, listener]];
		});
}

/**
 * This user's listening sockets by the processes whose fds name them. One process at a time: a
 * table of thousands must not hold thousands of files open.
 */
async function procListening(proc: string): Promise<Map<number, Listener[]>> {
	const sockets = await procSockets(proc);
	const result = new Map<number, Listener[]>();
	for (const pid of sockets.size ? await procPids(proc) : [])
		for (const fd of (await visible(readdir(`${proc}/${pid}/fd`))) ?? []) {
			const link = await visible(readlink(`${proc}/${pid}/fd/${fd}`));
			const socket = sockets.get(link ?? "");
			if (socket) result.set(pid, [...(result.get(pid) ?? []), socket]);
		}
	return result;
}

/** Each pid's details; a kernel thread or a zombie, which has no command line, is left out. */
async function procDetails(
	proc: string,
	pids: readonly number[],
): Promise<Map<number, Details>> {
	const result = new Map<number, Details>();
	for (const pid of pids) {
		const at = `${proc}/${pid}`;
		const cmdline = await visible(readFile(`${at}/cmdline`, "utf8"));
		if (!cmdline) continue;
		const environ = await visible(readFile(`${at}/environ`, "utf8"));
		result.set(
			pid,
			detailsOf(
				cmdline.replace(/\0+$/, "").replaceAll("\0", " "),
				environ?.split("\0") ?? [],
				await visible(readlink(`${at}/cwd`)),
				await visible(readlink(`${at}/fd/1`)),
			),
		);
	}
	return result;
}

export function makeLinuxProcessAdapter(proc = "/proc"): ProcessAdapter & {
	selfCheck(): void;
} {
	const bootId = readFileSync(
		`${proc}/sys/kernel/random/boot_id`,
		"utf8",
	).trim();
	if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(bootId))
		throw new Error("proc boot_id is invalid");
	function bootTime(stat: string): number {
		const value = /^btime (\d+)$/m.exec(stat)?.[1];
		if (value === undefined || !Number.isSafeInteger(Number(value)))
			throw new Error("proc btime is invalid");
		return Number(value);
	}
	// btime is derived from the clock and can shift a second between reads. Read once, so a
	// process keeps one start time for as long as this adapter lives.
	const boot = bootTime(readFileSync(`${proc}/stat`, "utf8"));
	function observed(pid: number, stat: string) {
		// comm may contain whitespace, newlines and ')', so only the last ')' ends it.
		const end = stat.lastIndexOf(")");
		if (end < 0 || !stat.startsWith(`${pid} (`)) return undefined;
		const fields = stat
			.slice(end + 1)
			.trim()
			.split(/\s+/);
		const state = fields[0];
		const ppid = Number(fields[1]);
		const pgid = Number(fields[2]);
		const ticks = fields[19]; // stat field 22, after pid and comm.
		if (
			!state ||
			!/^[RSDZTWtXxKWPIN]$/.test(state) ||
			!Number.isSafeInteger(ppid) ||
			ppid < 0 ||
			!Number.isSafeInteger(pgid) ||
			pgid < 0 ||
			!ticks ||
			!/^\d+$/.test(ticks)
		)
			return undefined;
		// procps truncates the tick fraction before adding btime (USER_HZ = 100).
		const seconds = boot + Number(BigInt(ticks) / 100n);
		const date = new Date(seconds * 1000);
		if (!Number.isFinite(date.getTime())) return undefined;
		const [day, month, dateNumber, year, clock] = date.toString().split(" ");
		return {
			ppid,
			seen: {
				state:
					state === "Z" || state === "X" || state === "x"
						? "zombie"
						: "running",
				pgid,
				startTime: startTime(
					`${day} ${month} ${String(Number(dateNumber)).padStart(2, " ")} ${clock} ${year}`,
				),
				startKey: `l:${bootId}:${ticks}`,
			} satisfies Observed,
			seconds,
		};
	}
	const readError = (error: unknown): Observed => ({
		state: failedWith(error, "ENOENT", "ESRCH") ? "gone" : "unknown",
	});
	const stats = procStats(proc);
	return {
		selfCheck() {
			const own = observed(
				process.pid,
				readFileSync(`${proc}/${process.pid}/stat`, "utf8"),
			);
			if (
				!own ||
				own.ppid !== process.ppid ||
				Math.abs(own.seconds - (Date.now() / 1000 - process.uptime())) > 5 ||
				own.seen.pgid !==
					Number(
						/^NSpgid:\s+([\d\t ]+)$/m
							.exec(readFileSync(`${proc}/self/status`, "utf8"))?.[1]
							?.trim()
							.split(/\s+/)
							.at(-1),
					)
			)
				throw new Error("proc self-check failed: incompatible stat or USER_HZ");
		},
		read: (pids) =>
			new Map<number, Observed>(
				pids.map((pid) => {
					try {
						return [
							pid,
							observed(pid, readFileSync(`${proc}/${pid}/stat`, "utf8"))
								?.seen ?? { state: "unknown" },
						];
					} catch (error) {
						return [pid, readError(error)];
					}
				}),
			),
		group: (pgid) =>
			stats.pipe(
				Effect.map((all) => {
					const result = new Map<number, Observed>();
					for (const [pid, stat] of all) {
						const seen =
							typeof stat === "string"
								? (observed(pid, stat)?.seen ?? { state: "unknown" })
								: readError(stat.error);
						if (seen.state === "unknown") return undefined;
						if (
							(seen.state === "running" || seen.state === "zombie") &&
							seen.pgid === pgid
						)
							result.set(pid, seen);
					}
					return result;
				}),
				Effect.catch(() => Effect.succeed(undefined)),
				Effect.catchDefect(() => Effect.succeed(undefined)),
			),
		signal: (target, signal) => {
			process.kill(target, signal);
		},
		argv(pid) {
			const bytes = readFileSync(`${proc}/${pid}/cmdline`, "utf8");
			if (!bytes.length || !bytes.endsWith("\0")) return undefined;
			return bytes.slice(0, -1).split("\0");
		},
		list: () =>
			stats.pipe(
				Effect.mapError(
					(error) =>
						new ProcessTableError({
							reason: "proc listing",
							cause: error.cause,
						}),
				),
				Effect.flatMap((all) => procListing(all, observed)),
			),
		listening: () =>
			Effect.tryPromise({
				try: () => procListening(proc),
				catch: (cause) =>
					cause instanceof ProcessTableError
						? cause
						: new ProcessTableError({
								reason: "proc listening sockets",
								cause,
							}),
			}),
		details: (pids) =>
			Effect.tryPromise({
				try: () => procDetails(proc, pids),
				catch: (cause) =>
					new ProcessTableError({ reason: "proc details", cause }),
			}),
	};
}

export function makeProductionProcessTable(
	warn: (message: string) => void = console.warn,
): ProcessTable {
	if (process.platform === "darwin" || process.platform === "linux") {
		try {
			const adapter =
				process.platform === "linux"
					? makeLinuxProcessAdapter()
					: makeDarwinProcessAdapter();
			adapter.selfCheck();
			// Exercise the formatter and its FFI binding as part of the one-time check.
			if (adapter.read([process.pid]).get(process.pid)?.state !== "running")
				throw new Error("native start-time self-check failed");
			return makeProcessTable(adapter);
		} catch (error) {
			warn(
				`Native process table unavailable; using ps: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return makeProcessTable(makePsProcessAdapter());
}

/**
 * The host's process table for code that reads processes and ports outside a runner: built on
 * first use, so importing it loads no FFI. Tests provide a table over a memory adapter.
 */
export class HostProcessTable extends Context.Reference<ProcessTable>(
	"HostProcessTable",
	{ defaultValue: () => makeProductionProcessTable() },
) {}
