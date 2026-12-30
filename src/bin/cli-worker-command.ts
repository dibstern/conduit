import { parseArgs } from "node:util";
import {
	BeginDrain,
	CancelDrain,
	CheckDrain,
	GetActivity,
} from "../lib/contracts/ws-rpc.js";
import type { SendRPC } from "../lib/daemon/daemon-rpc-client.js";
import { formatErrorDetail } from "../lib/errors.js";
import type { CommandContext } from "./cli-command-handlers.js";

const DRAIN_USAGE = `Usage:
  conduit drain                Refuse new work and print the drain id
  conduit drain --check <id>   Exit 0 only when it is safe to stop the machine
  conduit drain --cancel <id>  Take new work again
`;

/**
 * Print the answer as JSON for a scheduler. Every failure exits 1 with no JSON,
 * so a server that is down or out of reach cannot read as idle.
 */
async function report<A>(
	{ stdout, stderr, exit, checkDaemon, rpcSend }: CommandContext,
	ask: (send: SendRPC) => Promise<A>,
	passed: (answer: A) => boolean = () => true,
): Promise<void> {
	if (!(await checkDaemon())) {
		stderr.write("Daemon is not running.\n");
		exit(1);
		return;
	}
	try {
		const answer = await ask(rpcSend);
		stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
		if (!passed(answer)) exit(1);
	} catch (error) {
		stderr.write(`${formatErrorDetail(error)}\n`);
		exit(1);
	}
}

export const handleActivity = (ctx: CommandContext) =>
	report(ctx, (send) =>
		send(GetActivity.payloadSchema.make({ _tag: "GetActivity" })),
	);

/** The one drain action the arguments name; anything else throws. */
function drainAction(args: string[]) {
	const { values } = parseArgs({
		args,
		options: { check: { type: "string" }, cancel: { type: "string" } },
	});
	if (values.check !== undefined && values.cancel !== undefined)
		throw new Error("Pass --check or --cancel, not both");
	return values;
}

export async function handleDrain(ctx: CommandContext): Promise<void> {
	let action: ReturnType<typeof drainAction>;
	try {
		action = drainAction(ctx.args.ownArgs ?? []);
	} catch {
		ctx.stderr.write(DRAIN_USAGE);
		ctx.exit(1);
		return;
	}
	const { check, cancel } = action;
	if (check !== undefined)
		return report(
			ctx,
			(send) =>
				send(
					CheckDrain.payloadSchema.make({ _tag: "CheckDrain", drainId: check }),
				),
			({ safeToStop }) => safeToStop,
		);
	if (cancel !== undefined)
		return report(ctx, (send) =>
			send(
				CancelDrain.payloadSchema.make({
					_tag: "CancelDrain",
					drainId: cancel,
				}),
			),
		);
	return report(ctx, (send) =>
		send(BeginDrain.payloadSchema.make({ _tag: "BeginDrain" })),
	);
}
