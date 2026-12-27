// The Keeper link's seven messages over the IPC channel (ADR-0020). A daemon
// signals failure only by exiting before the next expected message. Every
// message names itself in `keeper`, so the Keeper passes anything else a daemon
// sends up to its own parent.

/** Set in a Daemon Generation's environment: it serves through its Keeper. */
export const KEEPER_DAEMON_ENV = "CONDUIT_KEEPER_DAEMON";

// The Keeper's exit after a signal or restart. The generated units restart only
// on failure; 75 is the one "failure" systemd still counts as clean, so
// `systemctl stop` doesn't mark the unit failed.
export const SUPERVISED_RESTART_EXIT_CODE = 75;

/**
 * The build record: plain JSON beside the CLI socket, written by the Keeper
 * with the serving build and its own pid, so a client learns the build without RPC.
 */
export const daemonBuildPath = (socketPath: string): string =>
	`${socketPath}.build`;

/** A fixed endpoint, accepted only by the Keeper. */
export type KeeperEndpoint = "main" | "onboarding" | "cli";

/** The endpoints whose port comes from Daemon Settings; the CLI socket's path comes from the config directory. */
export type PortEndpoint = Exclude<KeeperEndpoint, "cli">;

export type PortRequest = { readonly port: number; readonly host: string };

/**
 * The port an endpoint is really bound to, or why it could not be bound. A
 * Replace that can't move an endpoint keeps it on its old port, with the error.
 */
export type PortBinding =
	| { readonly port: number; readonly bindError?: string }
	| { readonly bindError: string };

export type DaemonMessage =
	| { readonly keeper: "warmed"; readonly buildId: string }
	| {
			readonly keeper: "serving";
			readonly endpoints: Partial<Record<PortEndpoint, PortRequest>>;
	  }
	/** Startup ran: a generation that exits after this crashed, not failed to start. */
	| { readonly keeper: "started" }
	| { readonly keeper: "ask"; readonly ask: "replace" | "stop" };

export type KeeperMessage =
	| { readonly keeper: "takeOver" }
	| {
			readonly keeper: "listening";
			readonly endpoints: Partial<Record<PortEndpoint, PortBinding>>;
	  }
	/** Sent with the connection's socket, unread. */
	| { readonly keeper: "connection"; readonly endpoint: KeeperEndpoint }
	/** The next generation failed in Warm-up, so the one serving keeps serving. */
	| { readonly keeper: "replaceFailed" }
	| { readonly keeper: "stepDown"; readonly keepChildren: boolean };

/**
 * Where an endpoint binds, given the ports bound before it. Setup URLs look for
 * onboarding on the port after main's, so onboarding takes that one, also when
 * main is ephemeral or kept its old port.
 */
export const bindTarget = (
	endpoint: PortEndpoint,
	request: PortRequest,
	bound: Partial<Record<PortEndpoint, PortBinding>>,
): PortRequest =>
	endpoint === "onboarding" && bound.main && "port" in bound.main
		? { ...request, port: bound.main.port + 1 }
		: request;

/** Why an endpoint could not be bound, as the daemon reports it. */
export const describeBindError = (
	error: unknown,
	{ port, host }: PortRequest,
): string =>
	error instanceof Error && "code" in error && error.code === "EADDRINUSE"
		? `port ${port} is already in use (${host})`
		: String(error);

/** Narrows an IPC message to the link's own; the sender decides which side's. */
export const isLinkMessage = <M extends DaemonMessage | KeeperMessage>(
	message: unknown,
): message is M =>
	typeof message === "object" && message !== null && "keeper" in message;
