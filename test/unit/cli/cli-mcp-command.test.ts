// `conduit mcp token ...` can fail its user in these ways:
// - A malformed command (wrong group, unknown action, a missing, unknown or
//   invalid flag, a stray positional, revoke with no name or two) reaches the
//   daemon instead of printing usage and exiting 1.
// - A command runs while the daemon is down.
// - A created token is printed with other text, so a script cannot capture it.
// - list misreports a token's last use, or prints nothing when there are none.
// - A daemon refusal (duplicate name, unknown token) exits 0.
// - A webhook URL that is not http or https reaches the daemon; the webhook
//   secret is never printed, or printed where a script cannot tell it from the
//   token; list hides the webhook URL.

import { describe, expect, it } from "vitest";
import { type CLIOptions, run } from "../../../src/bin/cli-core.js";
import type { WsRpcRequest } from "../../../src/lib/contracts/ws-rpc.js";
import type { SendRPC } from "../../../src/lib/daemon/daemon-rpc-client.js";

function mcpCli(reply: (request: WsRpcRequest) => unknown, daemonUp = true) {
	const state = {
		out: "",
		err: "",
		code: undefined as number | undefined,
		requests: [] as WsRpcRequest[],
	};
	const options: CLIOptions = {
		stdout: { write: (s) => void (state.out += s) },
		stderr: { write: (s) => void (state.err += s) },
		exit: (code) => void (state.code = code),
		sendRPC: (async (request: WsRpcRequest) => {
			state.requests.push(request);
			return reply(request);
		}) as SendRPC,
		isDaemonRunning: async () => daemonUp,
	};
	return {
		state,
		mcp: (...argv: string[]) => run(["mcp", ...argv], options),
	};
}

const create = [
	"create",
	"--name",
	"bot",
	"--access",
	"read",
	"--ceiling",
	"ask",
];

describe("conduit mcp token", () => {
	it.each([
		[[]],
		[["tokens", "list"]],
		[["token"]],
		[["token", "rotate"]],
		[["token", "create", "--name", "bot", "--access", "read"]],
		[
			[
				"token",
				"create",
				"--name",
				"bot",
				"--access",
				"admin",
				"--ceiling",
				"ask",
			],
		],
		[["token", "create", "--name", "", "--access", "read", "--ceiling", "ask"]],
		[["token", ...create, "--webhook", "https://example.com"]],
		[["token", ...create, "--webhook-url", "ftp://example.com/hook"]],
		[["token", ...create, "--webhook-url", "example.com/hook"]],
		[["token", ...create, "extra"]],
		[["token", "create", "--name"]],
		[["token", "list", "extra"]],
		[["token", "revoke"]],
		[["token", "revoke", "a", "b"]],
	])("refuses mcp %j without calling the daemon", async (argv) => {
		const cli = mcpCli(() => ({}));
		await cli.mcp(...argv);
		expect(cli.state.requests).toEqual([]);
		expect(cli.state.code).toBe(1);
		expect(cli.state.err).toContain("conduit mcp token create --name <name>");
		expect(cli.state.out).toBe("");
	});

	it("prints a created token alone on stdout", async () => {
		const cli = mcpCli(() => ({ token: "s3cret" }));
		await cli.mcp("token", ...create);
		expect(cli.state.requests).toEqual([
			{ _tag: "CreateMcpToken", name: "bot", access: "read", ceiling: "ask" },
		]);
		expect(cli.state.out).toBe("s3cret\n");
		expect(cli.state.code).toBeUndefined();
	});

	it("prints the webhook secret once, after the token", async () => {
		const cli = mcpCli(() => ({ token: "s3cret", webhookSecret: "h00k" }));
		await cli.mcp(
			"token",
			...create,
			"--webhook-url",
			"https://bot.example.com/hook",
		);
		expect(cli.state.requests).toEqual([
			{
				_tag: "CreateMcpToken",
				name: "bot",
				access: "read",
				ceiling: "ask",
				webhookUrl: "https://bot.example.com/hook",
			},
		]);
		expect(cli.state.out).toBe("s3cret\nwebhook secret: h00k\n");
	});

	it("lists each token's access, ceiling and last use", async () => {
		const cli = mcpCli(() => ({
			tokens: [
				{ name: "bot", access: "read", ceiling: "ask", createdAt: 0 },
				{
					name: "ci",
					access: "drive",
					ceiling: "auto",
					createdAt: 0,
					lastUsedAt: Date.UTC(2026, 0, 2),
					webhookUrl: "http://ci.example.com/hook",
				},
			],
		}));
		await cli.mcp("token", "list");
		expect(cli.state.out).toBe(
			"bot  read  ask  never\nci  drive  auto  2026-01-02T00:00:00.000Z  http://ci.example.com/hook\n",
		);
	});

	it("says so when there are no tokens", async () => {
		const cli = mcpCli(() => ({ tokens: [] }));
		await cli.mcp("token", "list");
		expect(cli.state.out).toBe("No MCP tokens.\n");
	});

	it("revokes a token by name", async () => {
		const cli = mcpCli(() => ({ ok: true }));
		await cli.mcp("token", "revoke", "bot");
		expect(cli.state.requests).toEqual([
			{ _tag: "RevokeMcpToken", name: "bot" },
		]);
		expect(cli.state.out).toBe('Revoked MCP token "bot"\n');
	});

	it("exits 1 with the daemon's refusal", async () => {
		const cli = mcpCli(() => {
			throw new Error('MCP token "bot" already exists');
		});
		await cli.mcp("token", ...create);
		expect(cli.state.code).toBe(1);
		expect(cli.state.err).toContain('MCP token "bot" already exists');
		expect(cli.state.out).toBe("");
	});

	it("exits 1 without calling a daemon that is down", async () => {
		const cli = mcpCli(() => ({ tokens: [] }), false);
		await cli.mcp("token", "list");
		expect(cli.state.code).toBe(1);
		expect(cli.state.err).toContain("Daemon is not running");
		expect(cli.state.requests).toEqual([]);
	});
});
