/* Failure modes: a scheduler reads "safe to stop" from anything but a passing
 * check (the server is down, the drain id is void, the request fails, the
 * snapshot is busy); a mistyped flag closes the gate instead of printing usage;
 * --check or --cancel reaches the server as a new drain, or with another id.
 */

import { describe, expect, it } from "vitest";
import { run } from "../../../src/bin/cli-core.js";
import type { WsRpcRequest } from "../../../src/lib/contracts/ws-rpc.js";
import type { SendRPC } from "../../../src/lib/daemon/daemon-rpc-client.js";

async function conduit(
	argv: string[],
	answer: () => unknown = () => ({}),
	running = true,
) {
	const seen = {
		out: "",
		err: "",
		exit: 0,
		requests: new Array<WsRpcRequest>(),
	};
	await run(argv, {
		stdout: { write: (text) => void (seen.out += text) },
		stderr: { write: (text) => void (seen.err += text) },
		exit: (code) => void (seen.exit = code),
		isDaemonRunning: async () => running,
		sendRPC: (async (request: WsRpcRequest) => {
			seen.requests.push(request);
			return answer();
		}) as SendRPC,
	});
	return seen;
}

describe("conduit activity and conduit drain", () => {
	it.each([
		{ argv: ["activity"], sends: { _tag: "GetActivity" } },
		{ argv: ["drain"], sends: { _tag: "BeginDrain" } },
		{
			argv: ["drain", "--cancel", "d1"],
			sends: { _tag: "CancelDrain", drainId: "d1" },
		},
	])("$argv prints the server's answer as JSON", async ({ argv, sends }) => {
		const seen = await conduit(argv, () => ({ answered: true }));
		expect(seen.requests).toEqual([sends]);
		expect(JSON.parse(seen.out)).toEqual({ answered: true });
		expect(seen.exit).toBe(0);
	});

	it.each([
		{ safeToStop: true, exit: 0 },
		{ safeToStop: false, exit: 1 },
	])("--check exits $exit when safeToStop is $safeToStop", async (row) => {
		const seen = await conduit(["drain", "--check", "d1"], () => ({
			safeToStop: row.safeToStop,
		}));
		expect(seen.requests).toEqual([{ _tag: "CheckDrain", drainId: "d1" }]);
		expect(JSON.parse(seen.out)).toEqual({ safeToStop: row.safeToStop });
		expect(seen.exit).toBe(row.exit);
	});

	it.each([
		["activity"],
		["drain"],
		["drain", "--check", "d1"],
	])("%s %s fails with no JSON when the server is down or refuses", async (...argv) => {
		const down = await conduit(argv, undefined, false);
		expect(down).toMatchObject({ out: "", exit: 1, requests: [] });
		const refused = await conduit(argv, () => {
			throw new Error("This drain is no longer in force.");
		});
		expect(refused).toMatchObject({ out: "", exit: 1 });
		expect(refused.err).toContain("no longer in force");
	});

	it.each([
		[["drain", "--chekc", "d1"]],
		[["drain", "--check"]],
		[["drain", "d1"]],
		[["drain", "--check", "d1", "--cancel", "d1"]],
	])("%j prints usage and leaves the gate alone", async (argv) => {
		const seen = await conduit(argv);
		expect(seen).toMatchObject({ out: "", exit: 1, requests: [] });
		expect(seen.err).toContain("Usage:");
	});
});
