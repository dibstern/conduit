// CLI command handlers. Keep command output and failure paths local to each handler.

import { resolve } from "node:path";
import type { Rpc } from "effect/rpc";
import { BUILD_ID } from "../lib/build-id.js";
import {
	GetProjects,
	GetStatus,
	MarkServer,
	RemoveProject,
	SaveProject,
	SetPin,
	Shutdown,
} from "../lib/contracts/ws-rpc.js";
import type { SendRPC } from "../lib/daemon/daemon-rpc-client.js";
import { ENV } from "../lib/env.js";
import { formatErrorDetail } from "../lib/errors.js";
import { KEEPER_DAEMON_ENV } from "../lib/keeper/protocol.js";
import type { CLIOptions } from "./cli-core.js";
import {
	DEFAULT_PORT,
	DEFAULT_SOCKET_PATH,
	formatUptime,
	type ParsedArgs,
} from "./cli-utils.js";

export interface CommandContext {
	args: ParsedArgs;
	options: CLIOptions | undefined;
	cwd: string;
	stdout: { write(s: string): void };
	stderr: { write(s: string): void };
	exit: (code: number) => void;
	rpcSend: SendRPC;
	checkDaemon: () => Promise<boolean>;
	startForegroundDaemonFn: NonNullable<CLIOptions["startForegroundDaemon"]>;
	qr: NonNullable<CLIOptions["generateQR"]>;
	getAddr: NonNullable<CLIOptions["getNetworkAddress"]>;
	getTsIP: () => Promise<string | null>;
}

/** Serving runs a Keeper, which forks this same command as its Daemon Generation. */
export async function serve(
	ctx: CommandContext,
	onReady?: () => Promise<void>,
): Promise<void> {
	// Tests start their daemon in process.
	if (
		ctx.options?.startForegroundDaemon ||
		process.env[KEEPER_DAEMON_ENV] === "1"
	) {
		// The daemon's own children are not under the Keeper.
		delete process.env[KEEPER_DAEMON_ENV];
		return handleServe(ctx, onReady);
	}
	const [modulePath = "", ...args] = process.argv.slice(1);
	const { runKeeper } = await import("../lib/keeper/keeper.js");
	ctx.exit(
		await runKeeper({
			socketPath: DEFAULT_SOCKET_PATH,
			// What the generation reports as SERVER_BUILD_ID; the Keeper loads no Effect to import it.
			buildId: process.env["CONDUIT_SERVER_BUILD_ID"] ?? BUILD_ID,
			daemon: { modulePath, args },
			stderr: ctx.stderr,
		}),
	);
}

export async function handleServe(
	ctx: CommandContext,
	onReady?: () => Promise<void>,
): Promise<void> {
	const { args, options, stdout, stderr, exit, startForegroundDaemonFn } = ctx;
	const opencodeUrl = ENV.opencodeUrl || `http://localhost:${args.ocPort}`;
	if (
		process.env["CONDUIT_SERVICE"] === "1" &&
		(args.portExplicit || args.noHttps || args.tailscaleServe !== undefined)
	) {
		stderr.write(
			"Warning: this service's arguments override stored settings; re-run conduit service install to update it.\n",
		);
	}

	try {
		const daemon = await startForegroundDaemonFn({
			...(args.portExplicit ? { port: args.port } : {}),
			...(args.host ? { host: args.host } : {}),
			...(options?.configDir ? { configDir: options.configDir } : {}),
			...(args.claudeConfigDir
				? { claudeConfigDir: args.claudeConfigDir }
				: {}),
			opencodeUrl,
			...(args.noHttps ? { tlsEnabled: false } : { defaultTlsEnabled: true }),
			...(args.tailscaleServe !== undefined && {
				tailscaleServe: args.tailscaleServe,
			}),
			logLevel: args.logLevel,
			logFormat: args.logFormat ?? "pretty",
		});

		const status = daemon.startupStatus;
		const scheme = status.tlsEnabled ? "https" : "http";
		const tailscale = status.tailscaleServe;
		const host = status.host ?? "localhost";
		// TLS binds every interface unless --host was given.
		const wildcard = host === "0.0.0.0" || host === "::";
		const tsIP = await ctx.getTsIP();
		const tailscaleUrl =
			tailscale && "url" in tailscale
				? tailscale.url
				: tsIP && (wildcard || host === tsIP)
					? `${scheme}://${tsIP}:${daemon.port}`
					: null;
		stdout.write("\nConduit (foreground)\n");
		stdout.write(
			`  Local:     ${scheme}://${wildcard ? "localhost" : host}:${daemon.port}\n`,
		);
		if (tailscaleUrl) stdout.write(`  Tailscale: ${tailscaleUrl}\n`);
		if (tailscale && "url" in tailscale) {
			const code = ctx.qr(tailscale.url);
			if (code) stdout.write(`\n${code}\n`);
		} else if (tailscale && "error" in tailscale) {
			stderr.write(`  Tailscale Serve: ${tailscale.error}\n`);
		} else if (tsIP) {
			stdout.write(
				"  Tip: Use conduit serve --tailscale-serve for trusted HTTPS on your tailnet.\n",
			);
		}
		stdout.write("  Ready.\n\n");
		await onReady?.();

		// Exit codes belong to the Keeper; a stepped-down daemon has none to report.
		await daemon.stopped;
		exit(0);
	} catch (err) {
		stderr.write(`Server failed: ${formatErrorDetail(err)}\n`);
		exit(1);
	}
}

export async function handleStatus(ctx: CommandContext): Promise<void> {
	const { stdout, stderr, exit, checkDaemon, rpcSend } = ctx;

	const running = await checkDaemon();
	if (!running) {
		stderr.write("Daemon is not running.\n");
		stderr.write("Start with: conduit serve or conduit service install\n");
		exit(1);
		return;
	}

	let response: Rpc.Success<typeof GetStatus>;
	try {
		response = await rpcSend(
			GetStatus.payloadSchema.make({ _tag: "GetStatus" }),
		);
	} catch (err) {
		stderr.write(`Failed to get status: ${formatErrorDetail(err)}\n`);
		exit(1);
		return;
	}

	const uptime = typeof response.uptime === "number" ? response.uptime : 0;
	const port = typeof response.port === "number" ? response.port : DEFAULT_PORT;
	const projectCount =
		typeof response.projectCount === "number" ? response.projectCount : 0;
	const clientCount =
		typeof response.clientCount === "number" ? response.clientCount : 0;

	stdout.write(`Daemon Status\n`);
	stdout.write(`  Uptime:   ${formatUptime(uptime)}\n`);
	stdout.write(`  Port:     ${port}\n`);
	stdout.write(`  Projects: ${projectCount}\n`);
	stdout.write(`  Clients:  ${clientCount}\n`);
	return;
}

export async function handleStop(ctx: CommandContext): Promise<void> {
	const { stdout, stderr, exit, checkDaemon, rpcSend } = ctx;

	const running = await checkDaemon();
	if (!running) {
		stdout.write("Server is not running.\n");
		exit(0);
		return;
	}

	try {
		await rpcSend(Shutdown.payloadSchema.make({ _tag: "Shutdown" }));
		stdout.write("Server stopped.\n");
	} catch (err) {
		stderr.write(`Failed to stop daemon: ${formatErrorDetail(err)}\n`);
		exit(1);
	}
	return;
}

export async function handlePin(ctx: CommandContext): Promise<void> {
	const { args, stdout, stderr, exit, checkDaemon, rpcSend } = ctx;

	if (!args.pin || !/^\d{4,8}$/.test(args.pin)) {
		stderr.write("PIN must be 4-8 digits.\n");
		exit(1);
		return;
	}

	const running = await checkDaemon();
	if (!running) {
		stderr.write("Daemon is not running.\n");
		stderr.write("Start with: conduit serve or conduit service install\n");
		exit(1);
		return;
	}

	try {
		await rpcSend(SetPin.payloadSchema.make({ _tag: "SetPin", pin: args.pin }));
		stdout.write("PIN updated.\n");
	} catch (err) {
		stderr.write(`Failed to set PIN: ${formatErrorDetail(err)}\n`);
		exit(1);
	}
	return;
}

export async function handleAdd(ctx: CommandContext): Promise<void> {
	const { args, cwd, stdout, stderr, exit, checkDaemon, rpcSend } = ctx;

	const addDir = resolve(args.addPath ?? cwd);

	const running = await checkDaemon();
	if (!running) {
		stderr.write("Daemon is not running.\n");
		stderr.write("Start with: conduit serve or conduit service install\n");
		exit(1);
		return;
	}

	try {
		const { projects } = await rpcSend(
			GetProjects.payloadSchema.make({ _tag: "GetProjects" }),
		);
		const existing = projects.find((project) => project.folders[0] === addDir);
		const response = await rpcSend(
			SaveProject.payloadSchema.make({
				_tag: "SaveProject",
				...(existing ? { slug: existing.slug } : {}),
				folders: [addDir],
			}),
		);
		stdout.write(`Project added: ${response.savedSlug}\n`);
	} catch (err) {
		stderr.write(`Failed to add project: ${formatErrorDetail(err)}\n`);
		exit(1);
	}
	return;
}

/** The registered project whose main folder is cwd; reports and exits 1 when there is none. */
async function findCwdProject(
	ctx: CommandContext,
): Promise<Rpc.Success<typeof GetProjects>["projects"][number] | undefined> {
	const { cwd, stderr, exit, rpcSend } = ctx;
	let listResponse: Rpc.Success<typeof GetProjects>;
	try {
		listResponse = await rpcSend(
			GetProjects.payloadSchema.make({ _tag: "GetProjects" }),
		);
	} catch {
		stderr.write("Failed to list projects.\n");
		exit(1);
		return undefined;
	}
	// Loaded here, not at the top: the registry module pulls in the whole
	// persistence graph, which every other command would pay for.
	const { normalizeProjectDirectory } = await import(
		"../lib/domain/daemon/Services/project-registry-service.js"
	);
	const directory = normalizeProjectDirectory(cwd);
	const match = listResponse.projects.find(
		(project) => project.folders[0] === directory,
	);
	if (!match) {
		stderr.write(`Current directory is not registered: ${cwd}\n`);
		exit(1);
	}
	return match;
}

export async function handleRemove(ctx: CommandContext): Promise<void> {
	const { stdout, stderr, exit, checkDaemon, rpcSend } = ctx;

	const running = await checkDaemon();
	if (!running) {
		stderr.write("Daemon is not running.\n");
		stderr.write("Start with: conduit serve or conduit service install\n");
		exit(1);
		return;
	}

	const match = await findCwdProject(ctx);
	if (!match) return;

	try {
		await rpcSend(
			RemoveProject.payloadSchema.make({
				_tag: "RemoveProject",
				slug: match.slug,
			}),
		);
		stdout.write(`Project removed: ${match.slug}\n`);
	} catch (err) {
		stderr.write(`Failed to remove project: ${formatErrorDetail(err)}\n`);
		exit(1);
	}
	return;
}

export async function handleList(ctx: CommandContext): Promise<void> {
	const { stdout, stderr, exit, checkDaemon, rpcSend } = ctx;

	const running = await checkDaemon();
	if (!running) {
		stderr.write("Daemon is not running.\n");
		stderr.write("Start with: conduit serve or conduit service install\n");
		exit(1);
		return;
	}

	let response: Rpc.Success<typeof GetProjects>;
	try {
		response = await rpcSend(
			GetProjects.payloadSchema.make({ _tag: "GetProjects" }),
		);
	} catch {
		stderr.write("Failed to list projects.\n");
		exit(1);
		return;
	}
	const projects = response.projects;

	if (projects.length === 0) {
		stdout.write("No projects registered.\n");
		return;
	}

	stdout.write(`Projects (${projects.length}):\n`);
	for (const p of projects) {
		const label = p.title ? `${p.slug} (${p.title})` : p.slug;
		stdout.write(`  ${label}\n    ${p.folders[0]}\n`);
	}
	return;
}

/** `conduit server mark` (8.7 Declared): this process's ancestry names the caller's session. */
export async function handleServer(ctx: CommandContext): Promise<void> {
	const { args, stdout, stderr, exit, checkDaemon, rpcSend } = ctx;
	if (!args.serverMark) {
		stderr.write("Usage: conduit server mark <port> --serving|--awaited\n");
		exit(1);
		return;
	}
	if (!(await checkDaemon())) {
		stderr.write("Daemon is not running.\n");
		exit(1);
		return;
	}
	const { port, role } = args.serverMark;
	try {
		await rpcSend(
			MarkServer.payloadSchema.make({
				_tag: "MarkServer",
				pid: process.pid,
				port,
				role,
			}),
		);
		stdout.write(`Marked port ${port} as ${role}\n`);
	} catch (err) {
		stderr.write(`${formatErrorDetail(err)}\n`);
		exit(1);
	}
}

export async function handleTitle(ctx: CommandContext): Promise<void> {
	const { args, stdout, stderr, exit, checkDaemon, rpcSend } = ctx;

	if (!args.title) {
		stderr.write("Title is required. Usage: --title <name>\n");
		exit(1);
		return;
	}

	const running = await checkDaemon();
	if (!running) {
		stderr.write("Daemon is not running.\n");
		stderr.write("Start with: conduit serve or conduit service install\n");
		exit(1);
		return;
	}

	const match = await findCwdProject(ctx);
	if (!match) return;

	try {
		await rpcSend(
			SaveProject.payloadSchema.make({
				_tag: "SaveProject",
				slug: match.slug,
				title: args.title,
				folders: match.folders,
			}),
		);
		stdout.write(`Title updated: ${args.title}\n`);
	} catch (err) {
		stderr.write(`Failed to set title: ${formatErrorDetail(err)}\n`);
		exit(1);
	}
	return;
}
