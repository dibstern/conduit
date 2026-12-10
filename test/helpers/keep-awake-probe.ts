import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";

export const isProcessAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH")
			return false;
		throw error;
	}
};

/** A harmless long-lived command that reports its own PID, without process enumeration. */
export const createKeepAwakeProbe = async () => {
	const root = mkdtempSync("/tmp/awake-probe-");
	const socketPath = join(root, "probe.sock");
	const script = join(root, "child.cjs");
	writeFileSync(
		script,
		`const net = require("node:net");
const socket = net.createConnection(process.argv[2], () => socket.write(String(process.pid) + "\\n"));
socket.on("error", () => process.exit(1));
setInterval(() => {}, 1000);
`,
	);
	const events = new EventEmitter();
	const sockets = new Set<Socket>();
	const children: Array<{ pid: number; closed: Promise<void> }> = [];
	const active = new Set<number>();
	const server = createServer((socket) => {
		sockets.add(socket);
		let buffer = "";
		const closed = new Promise<void>((resolve) =>
			socket.once("close", () => resolve()),
		);
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			buffer += chunk.toString();
			if (!buffer.endsWith("\n")) return;
			const pid = Number(buffer.trim());
			active.add(pid);
			children.push({ pid, closed });
			events.emit("child");
		});
		socket.on("close", () => {
			sockets.delete(socket);
			active.delete(Number(buffer.trim()));
		});
	});
	server.listen(socketPath);
	await once(server, "listening");
	let consumed = 0;
	return {
		command: process.execPath,
		args: (label: string) => [script, socketPath, label],
		active: () => [...active],
		nextChild: async () => {
			while (children.length <= consumed) {
				await once(events, "child", { signal: AbortSignal.timeout(5_000) });
			}
			const child = children[consumed++];
			if (!child) throw new Error("No keep-awake child reported");
			return child;
		},
		close: async () => {
			const remaining = children.map(({ pid }) => pid).filter(isProcessAlive);
			// Only these probe commands can report PIDs. Clean up leaks, then fail.
			for (const pid of remaining) process.kill(pid, "SIGKILL");
			for (const socket of sockets) socket.destroy();
			const closed = once(server, "close");
			server.close();
			await closed;
			rmSync(root, { recursive: true, force: true });
			if (remaining.length > 0)
				throw new Error(
					`Keep-awake children survived daemon shutdown: ${remaining.join(", ")}`,
				);
		},
	};
};
