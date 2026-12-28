import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Command } from "./workspace-peer.js";

export async function startPeer(mobile: boolean, local: string) {
	const target = process.env["CONDUIT_TEST_SSH"];
	const dir = process.env["CONDUIT_TEST_REMOTE_DIR"];
	const args = [
		"--import",
		"tsx",
		"test/e2e/helpers/tailnet-peer.ts",
		mobile ? "phone" : "desktop",
	];
	if (
		target &&
		(!/^(?:[\w.-]+@)?[\w.-]+$/.test(target) ||
			target.startsWith("-") ||
			!dir ||
			!/^\/[\w./-]+$/.test(dir))
	)
		throw new Error(
			"Supply an SSH host and absolute CONDUIT_TEST_REMOTE_DIR without spaces",
		);
	if (!target && dir) throw new Error("Missing CONDUIT_TEST_SSH");
	const child = target
		? spawn("ssh", [
				"-T",
				"-oBatchMode=yes",
				"-oStrictHostKeyChecking=yes",
				"-oConnectTimeout=8",
				target,
				`cd ${dir} && node scripts/source-hash.mjs check && exec node ${args.join(" ")}`,
			])
		: spawn(process.execPath, args);
	child.stderr.resume();
	child.stdin.on("error", () => {}); // A closed pipe is reported by the exit status.
	const exited = once(child, "close");
	const lines = createInterface({ input: child.stdout })[
		Symbol.asyncIterator
	]();
	async function read() {
		for (;;) {
			const { done, value } = await lines.next();
			if (done)
				throw new Error(
					"Peer closed its pipe. Check SSH trust, remote Node, dependencies, build and Serve.",
				);
			if (!value.startsWith("CONDUIT_FIXTURE ")) continue;
			const result: unknown = JSON.parse(
				value.slice("CONDUIT_FIXTURE ".length),
			);
			if (result && typeof result === "object" && "failure" in result)
				throw new Error(`Peer failed during ${String(result.failure)}`);
			return result;
		}
	}
	async function stop() {
		child.stdin.end();
		const [code] = await exited;
		if (code !== 0)
			throw new Error(
				"Peer failed. Check SSH access, runtime prerequisites and Serve cleanup on B.",
			);
	}
	try {
		const peer = (await read()) as {
			origin: string;
			pin: string;
			sessionId: string;
			sourceHash: string;
			codex: string;
		};
		const a = new URL(local),
			b = new URL(peer.origin);
		if (
			peer.sourceHash !==
			JSON.parse(readFileSync("dist/build-ready.json", "utf8")).sourceHash
		)
			throw new Error("Both hosts need the same build input");
		if (
			b.protocol !== "https:" ||
			b.origin !== peer.origin ||
			b.origin === a.origin ||
			!/^\d{8}$/.test(peer.pin) ||
			b.hostname.slice(b.hostname.indexOf(".")) !==
				a.hostname.slice(a.hostname.indexOf(".")) ||
			Boolean(target) !== (a.hostname !== b.hostname)
		)
			throw new Error("Unexpected test host or tailnet");
		return {
			...peer,
			stop,
			async command(cmd: Command, active?: string) {
				child.stdin.write(JSON.stringify({ cmd, active }) + "\n");
				const value = await read();
				if (typeof value !== "boolean" && typeof value !== "number")
					throw new Error("Unexpected test response");
				return value;
			},
		};
	} catch (error) {
		await stop().catch(() => {});
		throw error;
	}
}
