// Command router and main entry point. The thin entry point (cli.ts) calls
// run() with process.argv. Command handlers and utilities live in sibling modules.

import { BUILD_ID } from "../lib/build-id.js";
import type { WsRpcRequest } from "../lib/contracts/ws-rpc.js";
import type { SendRPC } from "../lib/daemon/daemon-rpc-client.js";
import type { DaemonOptions } from "../lib/daemon/daemon-types.js";
import type { ForegroundDaemonHandle } from "../lib/domain/daemon/Layers/daemon-foreground.js";
import { formatErrorDetail } from "../lib/errors-utils.js";
import { isRecord } from "../lib/utils.js";
import type { CommandContext } from "./cli-command-handlers.js";
import {
	DEFAULT_SOCKET_PATH,
	generateQR,
	getNetworkAddress,
	HELP_TEXT,
	type ParsedArgs,
	parseArgs,
} from "./cli-utils.js";

// Each command imports its handler on demand: a static import of every
// handler loads the daemon graph (~1000 modules) just to print help.

// Re-exports (preserve public API)

export type { ParsedArgs } from "./cli-utils.js";
export {
	generateQR,
	getNetworkAddress,
	parseArgs,
} from "./cli-utils.js";

export interface CLIOptions {
	/** Config directory for server startup and local diagnostics. */
	configDir?: string;
	cwd?: string;
	stdout?: { write(s: string): void };
	stderr?: { write(s: string): void };
	exit?: (code: number) => void;
	sendRPC?: SendRPC;
	isDaemonRunning?: () => Promise<boolean>;
	startForegroundDaemon?: (
		opts: DaemonOptions,
	) => Promise<ForegroundDaemonHandle>;
	generateQR?: (url: string) => string;
	getNetworkAddress?: () => string | null;
	getTailscaleIP?: () => string | null;
}

const OWN_ARGS_HANDLERS: Partial<
	Record<ParsedArgs["command"], (context: CommandContext) => Promise<void>>
> = {
	mcp: async (context) =>
		(await import("./cli-mcp-command.js")).handleMcp(context),
	activity: async (context) =>
		(await import("./cli-worker-command.js")).handleActivity(context),
	drain: async (context) =>
		(await import("./cli-worker-command.js")).handleDrain(context),
};

export async function run(argv: string[], options?: CLIOptions): Promise<void> {
	const args = parseArgs(argv);

	const cwd = options?.cwd ?? args.cwd;
	const stdout = options?.stdout ?? process.stdout;
	const stderr = options?.stderr ?? process.stderr;
	const exit = options?.exit ?? process.exit;
	if (args.skipPerms) {
		stderr.write(
			"Warning: --dangerously-skip-permissions is deprecated and has no effect.\n",
		);
	}

	if (args.command === "help") {
		stdout.write(HELP_TEXT);
		return;
	}

	const rpcSend: SendRPC =
		options?.sendRPC ??
		(async <R extends WsRpcRequest>(request: R) =>
			(await import("../lib/daemon/daemon-rpc-client.js")).sendRpcRequest(
				DEFAULT_SOCKET_PATH,
				request,
			));

	const checkDaemon =
		options?.isDaemonRunning ??
		(async () =>
			(await import("../lib/daemon/daemon-utils.js")).isDaemonRunning(
				DEFAULT_SOCKET_PATH,
			));

	// Reached only in a Daemon Generation, which serves through its Keeper.
	const startForegroundDaemonFn =
		options?.startForegroundDaemon ??
		(async (opts: DaemonOptions) => {
			const [{ startForegroundDaemon }, { fromKeeper }] = await Promise.all([
				import("../lib/domain/daemon/Layers/daemon-foreground.js"),
				import("../lib/domain/daemon/Services/keeper-link.js"),
			]);
			return startForegroundDaemon(opts, fromKeeper);
		});

	const qr = options?.generateQR ?? generateQR;
	const getAddr = options?.getNetworkAddress ?? getNetworkAddress;
	const getTsIP = async () =>
		(
			options?.getTailscaleIP ??
			(await import("../lib/cli/tls.js")).getTailscaleIP
		)();

	const context: CommandContext = {
		args,
		options,
		cwd,
		stdout,
		stderr,
		exit,
		rpcSend,
		checkDaemon,
		startForegroundDaemonFn,
		qr,
		getAddr,
		getTsIP,
	};

	// A daemon from another build may speak an RPC wire this CLI cannot decode,
	// so no command sends RPC to a mismatched daemon. The build comes from the
	// plain file beside the socket. On a mismatch, stop sends SIGTERM to the
	// recorded pid and waits for it to exit; every other command, --status
	// included, exits 1. Exempt: serve and doctor (own startup checks), help
	// (answered above), and service (install/uninstall replace the daemon).
	// "dev" builds and daemons that predate the file never mismatch.
	const daemonBuild =
		options?.sendRPC === undefined &&
		!["serve", "doctor", "service"].includes(args.command)
			? (await import("../lib/daemon/daemon-utils.js")).readDaemonBuild(
					DEFAULT_SOCKET_PATH,
				)
			: undefined;
	if (
		daemonBuild !== undefined &&
		daemonBuild.buildId !== "dev" &&
		BUILD_ID !== "dev" &&
		daemonBuild.buildId !== BUILD_ID
	) {
		if (args.command === "stop") {
			if (!(await checkDaemon()))
				return (await import("./cli-command-handlers.js")).handleStop(context);
			try {
				process.kill(daemonBuild.pid, "SIGTERM");
			} catch (err) {
				if (!isRecord(err) || err["code"] !== "ESRCH") {
					stderr.write(`Failed to stop daemon: ${formatErrorDetail(err)}\n`);
					exit(1);
					return;
				}
			}
			const { isProcessAlive } = await import(
				"../lib/instance/managed-opencode-process.js"
			);
			const deadline = Date.now() + 30_000;
			while (isProcessAlive(daemonBuild.pid)) {
				if (Date.now() > deadline) {
					stderr.write(
						`Failed to stop daemon: pid ${daemonBuild.pid} still running after 30s.\n`,
					);
					exit(1);
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			stdout.write("Server stopped.\n");
			return;
		}
		stderr.write(
			`Build mismatch: this CLI is build ${BUILD_ID}, the running server is build ${daemonBuild.buildId}.\n`,
		);
		stderr.write(
			"Restart the server: conduit stop, then conduit serve (an installed service restarts by itself).\n",
		);
		exit(1);
		return;
	}

	const ownArgsHandler = OWN_ARGS_HANDLERS[args.command];
	if (ownArgsHandler) return ownArgsHandler(context);
	switch (args.command) {
		case "service":
			return (await import("./cli-service.js")).handleService(context);
		case "doctor":
			return (await import("./cli-doctor.js")).handleDoctor({
				stdout,
				configDir: options?.configDir,
			});
		case "serve":
			return (await import("./cli-command-handlers.js")).serve(context);
		case "status":
			return (await import("./cli-command-handlers.js")).handleStatus(context);
		case "stop":
			return (await import("./cli-command-handlers.js")).handleStop(context);
		case "pin":
			return (await import("./cli-command-handlers.js")).handlePin(context);
		case "add":
			return (await import("./cli-command-handlers.js")).handleAdd(context);
		case "remove":
			return (await import("./cli-command-handlers.js")).handleRemove(context);
		case "list":
			return (await import("./cli-command-handlers.js")).handleList(context);
		case "title":
			return (await import("./cli-command-handlers.js")).handleTitle(context);
		case "server":
			return (await import("./cli-command-handlers.js")).handleServer(context);
		case "instance":
			return (await import("./cli-instance-command.js")).handleInstance(
				context,
			);
		default:
			return (await import("./cli-default-command.js")).handleDefault(context);
	}
}
