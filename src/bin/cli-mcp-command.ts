import { parseArgs } from "node:util";
import { Option, Schema } from "effect";
import {
	CreateMcpToken,
	ListMcpTokens,
	RevokeMcpToken,
} from "../lib/contracts/ws-rpc.js";
import type { SendRPC } from "../lib/daemon/daemon-rpc-client.js";
import { formatErrorDetail } from "../lib/errors.js";
import type { CommandContext } from "./cli-command-handlers.js";

const USAGE = `Usage:
  conduit mcp token create --name <name> --access read|drive --ceiling ask|acceptEdits|auto|full [--webhook-url <url>]
  conduit mcp token list
  conduit mcp token revoke <name>

With --webhook-url (http or https), conduit POSTs JSON to the URL when a
session the token launched becomes idle, needs_answer or needs_approval:
{ eventId, kind, sessionId, projectSlug, token, title, runOutcome (idle only) }.
A retry resends the same eventId. Each POST carries
X-Conduit-Signature: sha256=<hex HMAC-SHA256 of the exact body bytes>, keyed
with the webhook secret printed once at create.
`;

/** The RPC that `conduit mcp token <action> ...` asks for, or undefined when the arguments do not parse. */
function parseTokenRequest(argv: readonly string[]) {
	const [group, action, ...rest] = argv;
	if (group !== "token") return undefined;
	switch (action) {
		case "create":
			try {
				// strict parseArgs throws on an unknown flag, a missing value or a positional.
				const { values } = parseArgs({
					args: rest,
					options: {
						name: { type: "string" },
						access: { type: "string" },
						ceiling: { type: "string" },
						"webhook-url": { type: "string" },
					},
				});
				const { "webhook-url": webhookUrl, ...flags } = values;
				return Option.getOrUndefined(
					Schema.decodeUnknownOption(CreateMcpToken.payloadSchema)({
						_tag: "CreateMcpToken",
						...flags,
						webhookUrl,
					}),
				);
			} catch {
				return undefined;
			}
		case "list":
			return rest.length === 0
				? ListMcpTokens.payloadSchema.make({ _tag: "ListMcpTokens" })
				: undefined;
		case "revoke":
			return Option.getOrUndefined(
				Schema.decodeUnknownOption(RevokeMcpToken.payloadSchema)({
					_tag: "RevokeMcpToken",
					// A name and nothing after it.
					name: rest.length === 1 ? rest[0] : undefined,
				}),
			);
		default:
			return undefined;
	}
}

/**
 * Sends the request and renders its reply. A created token is printed alone,
 * the only time it is shown, followed by its webhook secret when it has one.
 */
async function sendTokenRequest(
	rpcSend: SendRPC,
	request: NonNullable<ReturnType<typeof parseTokenRequest>>,
): Promise<string> {
	switch (request._tag) {
		case "CreateMcpToken": {
			const { token, webhookSecret } = await rpcSend(request);
			return webhookSecret === undefined
				? `${token}\n`
				: `${token}\nwebhook secret: ${webhookSecret}\n`;
		}
		case "ListMcpTokens": {
			const { tokens } = await rpcSend(request);
			return tokens.length === 0
				? "No MCP tokens.\n"
				: tokens
						.map(
							({ name, access, ceiling, lastUsedAt, webhookUrl }) =>
								`${name}  ${access}  ${ceiling}  ${lastUsedAt === undefined ? "never" : new Date(lastUsedAt).toISOString()}${webhookUrl === undefined ? "" : `  ${webhookUrl}`}\n`,
						)
						.join("");
		}
		case "RevokeMcpToken":
			await rpcSend(request);
			return `Revoked MCP token "${request.name}"\n`;
	}
}

export async function handleMcp(ctx: CommandContext): Promise<void> {
	const { args, stdout, stderr, exit, rpcSend, checkDaemon } = ctx;
	const request = parseTokenRequest(args.mcpArgs ?? []);
	if (!request) {
		stderr.write(USAGE);
		exit(1);
		return;
	}
	if (!(await checkDaemon())) {
		stderr.write("Daemon is not running.\n");
		exit(1);
		return;
	}
	try {
		stdout.write(await sendTokenRequest(rpcSend, request));
	} catch (err) {
		stderr.write(`${formatErrorDetail(err)}\n`);
		exit(1);
	}
}
