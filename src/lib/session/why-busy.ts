/**
 * Why a session is busy (82tn.56): the shared module's reasons, from the session's row and its
 * root's message, with the open tool calls under it. It adds no busy source: tool rows only list
 * what is open.
 */
import {
	type BusyRow,
	busyReasons,
	type HeldRoot,
	type WhyBusyReason,
} from "../root-tasks.js";
import type { HistoryMessage } from "../shared-types.js";

export interface OpenToolCall {
	readonly callId: string;
	readonly tool: string;
	readonly since?: number;
}

export interface WhyBusy {
	readonly reasons: readonly WhyBusyReason[];
	readonly tools: readonly OpenToolCall[];
}

export interface WhyBusyDetail {
	readonly pending: readonly unknown[];
	readonly messages: readonly HistoryMessage[];
}

/** Open tool calls, once each: a stored tool runs until it ends (82tn.45). */
const openToolsOf = (messages: readonly HistoryMessage[]): OpenToolCall[] =>
	[
		...new Map(
			messages
				.flatMap((message) => message.parts ?? [])
				.filter(
					(part) => part.type === "tool" && part.state?.status === "running",
				)
				.map((part) => {
					const callId = part.callID ?? part.id;
					const since = part.time?.start;
					return [
						callId,
						{
							callId,
							tool: part.tool ?? "tool",
							...(since === undefined ? {} : { since }),
						},
					] as const;
				})
				.reverse(),
		).values(),
	].reverse();

/** Undefined while the busy indicator reads calm, so the view never shows beside a calm glyph. */
export const whyBusy = (
	row: BusyRow,
	held: HeldRoot | undefined,
	detail: WhyBusyDetail,
): WhyBusy | undefined => {
	const reasons = busyReasons(row, held, detail.pending.length);
	return reasons && { reasons, tools: openToolsOf(detail.messages) };
};
