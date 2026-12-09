// Head moves as a page makes them (82tn.51): preview the move, then commit the proposal it was
// shown. Works with any browser RPC client the tests hold.
import { Effect } from "effect";
import type { RpcClient } from "effect/rpc";
import type { MoveIntent, WsRpcGroup } from "../../src/lib/contracts/ws-rpc.js";

type HeadMoveRpc<E> = Pick<
	RpcClient.FromGroup<typeof WsRpcGroup, E>,
	"PreviewHeadMove" | "CommitHeadMove" | "GetHeadLog"
>;

export const moveHead = <E>(
	rpc: HeadMoveRpc<E>,
	sessionId: string,
	intent: MoveIntent,
) =>
	rpc
		.PreviewHeadMove({ sessionId, intent })
		.pipe(
			Effect.flatMap(({ moveId }) =>
				rpc.CommitHeadMove({ sessionId, intent, moveId }),
			),
		);

/** Back to before a message with only the conversation. */
export const rewindTo = <E>(
	rpc: HeadMoveRpc<E>,
	{ sessionId, messageId }: { sessionId: string; messageId: string },
) => moveHead(rpc, sessionId, { _tag: "rewind", messageId });

/** Undoes the Head Log's newest entry, as a new entry. */
export const undoNewestMove = <E>(
	rpc: HeadMoveRpc<E>,
	{ sessionId }: { sessionId: string },
) =>
	rpc
		.GetHeadLog({ sessionId })
		.pipe(
			Effect.flatMap(({ entries: [newest] }) =>
				newest
					? moveHead(rpc, sessionId, { _tag: "undo", moveId: newest.moveId })
					: Effect.die(new Error(`No head move to undo in ${sessionId}`)),
			),
		);
