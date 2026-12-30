// Shared utilities used by CLI commands: arg parsing, network, QR, formatting.

import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { ExternalServe } from "../lib/contracts/environment.js";
import type { EnrollFrom } from "../lib/contracts/worker-pool.js";
import {
	DEFAULT_CONFIG_DIR,
	DEFAULT_OC_PORT,
	DEFAULT_PORT,
	ENV,
} from "../lib/env.js";
import type { LogFormat, LogLevel } from "../lib/logger.js";

export { DEFAULT_CONFIG_DIR, DEFAULT_OC_PORT, DEFAULT_PORT };
export const DEFAULT_SOCKET_PATH = join(DEFAULT_CONFIG_DIR, "relay.sock");

/** Commands that read the rest of the line themselves. */
const OWN_ARGS = ["mcp", "activity", "drain"] as const;

export interface ParsedArgs {
	command:
		| "default"
		| "doctor"
		| "serve"
		| "status"
		| "stop"
		| "pin"
		| "add"
		| "remove"
		| "list"
		| "title"
		| "instance"
		| "server"
		| (typeof OWN_ARGS)[number]
		| "service"
		| "help";
	cwd: string;
	port: number;
	/** True when --port was explicitly provided on the command line. */
	portExplicit?: boolean;
	/** Bind address. Undefined means "let the daemon decide" (127.0.0.1 without TLS, 0.0.0.0 with TLS). */
	host?: string;
	ocPort: number;
	pin?: string;
	addPath?: string;
	title?: string;
	instanceAction?: "list" | "add" | "remove" | "start" | "stop" | "status";
	instanceName?: string;
	instancePort?: number;
	instanceManaged?: boolean;
	instanceUrl?: string;
	serviceAction?: string;
	/** `server mark <port> --serving|--awaited`; absent when the arguments do not parse. */
	serverMark?: { port: number; role: "serving" | "awaited" };
	/** Everything after `mcp`, parsed by the mcp command itself. */
	ownArgs?: string[];
	noHttps: boolean;
	tailscaleServe?: boolean;
	/** Raw flag values; externalServeOption checks them. */
	externalServe?: string;
	serveStatus?: string;
	/** Raw flag value; enrollFromOption checks it. */
	enrollFrom?: string;
	skipPerms: boolean;
	/** Claude Code config dir (CLAUDE_CONFIG_DIR) for Claude SDK subprocesses; persisted in daemon.json. */
	claudeConfigDir?: string;
	logLevel: LogLevel;
	logFormat?: LogFormat;
}

const LOG_LEVELS: readonly LogLevel[] = [
	"error",
	"warn",
	"info",
	"verbose",
	"debug",
];

/** The word after a flag, unless that word is itself a flag. */
const textValue = (word: string | undefined) =>
	word?.startsWith("--") ? undefined : word;

export function parseArgs(argv: string[]): ParsedArgs {
	const result: ParsedArgs = {
		command: "default",
		cwd: process.cwd(),
		port: DEFAULT_PORT,
		...(ENV.hostExplicit ? { host: ENV.host } : {}),
		ocPort: DEFAULT_OC_PORT,
		noHttps: false,
		skipPerms: false,
		logLevel: ENV.logLevel,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const own = OWN_ARGS.find((command) => command === arg);
		if (own) {
			result.command = own;
			result.ownArgs = argv.slice(i + 1);
			break;
		}

		switch (arg) {
			case "service": {
				result.command = "service";
				const action = argv[i + 1];
				if (action && !action.startsWith("-")) {
					result.serviceAction = action;
					i++;
				}
				break;
			}

			case "doctor":
			case "--doctor":
				result.command = "doctor";
				break;

			case "serve":
			case "--foreground":
				result.command = "serve";
				break;

			case "--status":
				result.command = "status";
				break;

			case "stop":
			case "--stop":
				result.command = "stop";
				break;

			case "--pin": {
				result.command = "pin";
				const val = textValue(argv[i + 1]);
				if (val !== undefined) {
					result.pin = val;
					i++;
				}
				break;
			}

			case "--add": {
				result.command = "add";
				const val = textValue(argv[i + 1]);
				if (val !== undefined) {
					result.addPath = val;
					i++;
				}
				break;
			}

			case "--remove":
				result.command = "remove";
				break;

			case "--list":
				result.command = "list";
				break;

			case "--title": {
				result.command = "title";
				const val = textValue(argv[i + 1]);
				if (val !== undefined) {
					result.title = val;
					i++;
				}
				break;
			}

			case "--port":
			case "-p": {
				const val = argv[i + 1];
				if (val === undefined) break;
				const port = Number.parseInt(val, 10);
				// 0 binds a free port; status and the startup line report it.
				if (!Number.isNaN(port) && port >= 0 && port <= 65535) {
					result.port = port;
					result.portExplicit = true;
				}
				i++;
				break;
			}

			case "--host":
			case "-H": {
				const val = textValue(argv[i + 1]);
				if (val !== undefined) {
					result.host = val;
					i++;
				}
				break;
			}

			case "--claude-config-dir": {
				const val = textValue(argv[i + 1]);
				if (val !== undefined) {
					result.claudeConfigDir = val;
					i++;
				}
				break;
			}

			case "--oc-port": {
				const val = argv[i + 1];
				if (val === undefined) break;
				const port = Number.parseInt(val, 10);
				if (!Number.isNaN(port) && port >= 1 && port <= 65535) {
					result.ocPort = port;
				}
				i++;
				break;
			}

			case "--no-https":
				result.noHttps = true;
				break;

			case "--tailscale-serve":
				result.tailscaleServe = true;
				break;

			case "--no-tailscale-serve":
				result.tailscaleServe = false;
				break;

			case "--external-serve":
				result.externalServe = argv[++i] ?? "";
				break;

			case "--serve-status":
				result.serveStatus = argv[++i] ?? "";
				break;

			case "--enroll-from":
				result.enrollFrom = argv[++i] ?? "";
				break;

			case "--dangerously-skip-permissions":
				result.skipPerms = true;
				break;

			case "--managed":
				result.instanceManaged = true;
				break;

			case "--url": {
				const val = textValue(argv[i + 1]);
				if (val) {
					result.instanceUrl = val;
					i++;
				} else {
					console.warn(
						"Warning: --url flag provided without a value — ignoring",
					);
				}
				break;
			}

			case "--instance": {
				result.command = "instance";
				const action = textValue(argv[i + 1]);
				if (action) {
					const validActions = [
						"list",
						"add",
						"remove",
						"start",
						"stop",
						"status",
					] as const;
					if (validActions.includes(action as (typeof validActions)[number])) {
						result.instanceAction = action as Exclude<
							ParsedArgs["instanceAction"],
							undefined
						>;
					}
					i++;
					// For add/remove/start/stop/status, next arg is the name/id
					const nameOrId = argv[i + 1];
					if (nameOrId && !nameOrId.startsWith("--")) {
						result.instanceName = nameOrId;
						i++;
					}
				}
				break;
			}

			case "server": {
				result.command = "server";
				const [action, ...rest] = argv.slice(i + 1);
				i = argv.length;
				const ports = rest.filter((value) => /^\d+$/.test(value));
				const roles = rest.filter(
					(value) => value === "--serving" || value === "--awaited",
				);
				const port = Number(ports[0]);
				if (
					action === "mark" &&
					rest.length === 2 &&
					ports.length === 1 &&
					roles.length === 1 &&
					port > 0 &&
					port < 65536
				)
					result.serverMark = {
						port,
						role: roles[0] === "--serving" ? "serving" : "awaited",
					};
				break;
			}

			case "--log-level": {
				const level = LOG_LEVELS.find((valid) => valid === argv[i + 1]);
				if (level) result.logLevel = level;
				i++;
				break;
			}

			case "--log-format": {
				const val = argv[i + 1];
				if (val === "json" || val === "pretty") {
					result.logFormat = val;
				}
				i++;
				break;
			}

			case "--help":
			case "-h":
				result.command = "help";
				break;

			default:
				// Unknown flag — ignore
				break;
		}
	}

	// Post-processing: if command is "instance" and port was explicitly set,
	// use it as instancePort (handles --port before --instance ordering)
	if (
		result.command === "instance" &&
		(result.port !== DEFAULT_PORT || result.portExplicit)
	) {
		result.instancePort = result.port;
		result.port = DEFAULT_PORT;
	}

	return result;
}

/** Return the first non-internal IPv4 address, or null. */
export function getNetworkAddress(): string | null {
	const interfaces = networkInterfaces();
	for (const addrs of Object.values(interfaces)) {
		if (!addrs) continue;
		for (const addr of addrs) {
			if (addr.family === "IPv4" && !addr.internal) {
				return addr.address;
			}
		}
	}
	return null;
}

/**
 * Generate a QR code string from a URL using qrcode-terminal.
 * Returns the generated QR art as a string.
 *
 * Uses createRequire because qrcode-terminal is a CJS-only package
 * and the project uses ESM ("type": "module").
 */
export function generateQR(url: string): string {
	try {
		const esmRequire = createRequire(import.meta.url);
		const qrcode = esmRequire("qrcode-terminal") as {
			generate(
				url: string,
				opts: { small: boolean },
				cb: (code: string) => void,
			): void;
		};
		let result = "";
		qrcode.generate(url, { small: true }, (code: string) => {
			result = code;
		});
		return result;
	} catch {
		return `[QR code for: ${url}]`;
	}
}

export const HELP_TEXT = `Usage: conduit [command] [options]

  With no command, prints the server URL, starting the server in this process
  first if none is running.

Commands:
  serve                 Run the server in this process until stopped
  stop                  Shut down the server and its managed processes
  service install       Install a launchd/systemd user service (accepts server options)
  service uninstall     Stop and remove the user service
  service status        Show service state, PID and log paths
  activity              Print what the server is doing, as JSON
  drain                 Refuse new work so the machine can stop; prints a drain id
  drain --check <id>    Exit 0 only when that drain is safe to stop
  drain --cancel <id>   Take new work again
  doctor                Check registered projects' shell env and tools locally
  server mark <port> --serving|--awaited
                        From an agent's shell: declare a server the session runs
  mcp token create --name <name> --access read|drive --ceiling ask|acceptEdits|auto|full [--webhook-url <url>]
                        Mint an MCP bearer token; it is printed once, with the
                        webhook's signing secret (see conduit mcp for the format)
  mcp token list        List MCP tokens
  mcp token revoke <name>
                        Revoke an MCP token

Options:
  --status              Show server status
  --stop                Alias for stop
  --pin <PIN>           Set/update PIN (4-8 digit)
  --add <path>          Add project by path
  --remove              Remove current project
  --list                List all projects
  --title <name>        Set project display title
  --instance <action>   Manage OpenCode instances
                        Actions: list, add, remove, start, stop, status
                        Managed:   --instance add work --port 4097 --managed
                        Unmanaged: --instance add remote --url http://host:4096
  -p, --port <port>     HTTP server port (default: 2633, 0 picks a free port)
                        When used with --instance, sets the instance port
  -H, --host <addr>     Bind address (default: 127.0.0.1, or HOST env var)
  --oc-port <port>      OpenCode server port (default: 4096)
  --claude-config-dir <path>
                        Claude Code config dir (CLAUDE_CONFIG_DIR) for Claude
                        sessions; persisted in daemon.json for future starts
  --managed             Mark as managed (spawned by the conduit server; used with --instance add)
  --url <url>           External URL for unmanaged instances (used with --instance add)
  --log-level <level>   Set log level: error, warn, info (default), verbose, debug
  --log-format <format> Set output format: pretty (default), json
  --no-https            Disable TLS
  --tailscale-serve     Serve HTTPS on your tailnet through Tailscale Serve;
                        persisted in daemon.json for future starts
  --no-tailscale-serve  Turn Tailscale Serve off and remove Conduit's handler
  --external-serve <https origin> --serve-status <file>
                        A system service owns Tailscale Serve and writes its
                        status to <file>. Conduit verifies it and never runs
                        the Tailscale CLI. Needs a PIN. Persisted in daemon.json
  --enroll-from '<text>'
                        Let another Conduit machine's signed-in browsers add
                        this one without an invitation. Copy the text from
                        Settings > Server > Paired machines there, or use "off"
                        to stop. Needs a PIN. Persisted in daemon.json
  -h, --help            Show this help
`;

/** Throws on a half-given or invalid pair, so a typo never starts Conduit in another mode. */
export async function externalServeOption(
	args: ParsedArgs,
): Promise<{ externalServe?: ExternalServe }> {
	if (args.externalServe === undefined && args.serveStatus === undefined)
		return {};
	const { ExternalServe } = await import("../lib/contracts/environment.js");
	const { Schema } = await import("effect");
	const value = { origin: args.externalServe, statusFile: args.serveStatus };
	if (args.tailscaleServe !== undefined || !Schema.is(ExternalServe)(value))
		throw new Error(
			"External Serve needs --external-serve https://<machine>.<tailnet>.ts.net[:port] and --serve-status </absolute/path>, without --tailscale-serve or --no-tailscale-serve.",
		);
	return { externalServe: value };
}

/** Undefined keeps the saved choice and null turns it off. Throws on anything unreadable. */
export async function enrollFromOption({
	enrollFrom: text,
}: ParsedArgs): Promise<{ enrollFrom?: EnrollFrom | null }> {
	if (text === undefined) return {};
	if (text === "off") return { enrollFrom: null };
	const { parseEnrollFrom } = await import("../lib/contracts/worker-pool.js");
	const enrollFrom = parseEnrollFrom(text);
	if (!enrollFrom)
		throw new Error(
			`--enroll-from needs the quoted text from Settings > Server > Paired machines on the approving machine, or "off".`,
		);
	return { enrollFrom };
}

export function formatUptime(seconds: number): string {
	if (seconds < 60) return `${Math.floor(seconds)}s`;
	if (seconds < 3600)
		return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
	const hours = Math.floor(seconds / 3600);
	const mins = Math.floor((seconds % 3600) / 60);
	return `${hours}h ${mins}m`;
}
