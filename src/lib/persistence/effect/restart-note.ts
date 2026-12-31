import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { isKnownDriverKind } from "../../contracts/provider-instance.js";
import {
	inputPlacement,
	pendingNote,
} from "../../provider/run-ledger/run-ledger-decider.js";
import type { LedgerTaskRun } from "../../provider/run-ledger/run-ledger-model.js";
import { nativePolicies } from "../../provider/run-ledger/run-ledger-policy-adapters.js";
import { type SendTurnInput, userTextOf } from "../../provider/types.js";
import { isSlashCommand } from "../../skill-recognition.js";
import { type CanonicalEvent, canonicalEvent } from "../events.js";
import { loadLedger } from "./run-ledger-store.js";

const NAMED_RUNS = 10;
const DESCRIPTION_CHARS = 200;

type Hints = { readonly [kind: string]: string };

/** One run on one line. Its description is the model's own words, so they are quoted and capped. */
const runLine = (
	{ kind, description, key }: LedgerTaskRun,
	hints: Hints | undefined,
) => {
	const words = description.replace(/\s+/g, " ").trim();
	const shown =
		words.length > DESCRIPTION_CHARS
			? `${words.slice(0, DESCRIPTION_CHARS)}…`
			: words;
	const hint = hints?.[kind] ?? hints?.["other"];
	return `- ${kind} ${JSON.stringify(shown)}, id ${key.taskId}${hint ? `: ${hint}.` : ""}`;
};

/** What the agent is told of the runs its process took with it: the note's one writer. */
const noteText = (
	runs: ReturnType<typeof pendingNote>,
	{ hints, runnerIds }: Effect.Success<ReturnType<typeof resumeHints>>,
) =>
	[
		"[Conduit restart note]",
		"Conduit wrote this, not the user. The process running this session's agent ended unexpectedly, and these runs ended with it. Conduit saw no result for any of them, so check what each had done before you start it again.",
		...runs
			.slice(0, NAMED_RUNS)
			.map((run) =>
				runLine(run, runnerIds.has(run.runnerId) ? hints : undefined),
			),
		...(runs.length > NAMED_RUNS
			? [`and ${runs.length - NAMED_RUNS} more`]
			: []),
	].join("\n");

/** A Restart Note's words, from the Run Input that owns them. */
export const readRestartNote = (sessionId: string, noteInputId: string) =>
	SqlClient.SqlClient.pipe(
		Effect.flatMap(
			(sql) => sql<{ text: string }>`
				SELECT json_extract(data, '$.request.text') AS text FROM events
				WHERE session_id = ${sessionId} AND type = 'input.admitted'
					AND json_extract(data, '$.inputId') = ${noteInputId}`,
		),
		Effect.map(([admitted]) => admitted?.text ?? ""),
	);

type Send = Pick<
	SendTurnInput,
	"sessionId" | "inputId" | "prompt" | "text" | "sideThread" | "continuation"
> & { readonly steer: boolean };

/**
 * How the provider a send goes to takes up its own runs again, and the runners that were its own: a
 * run lost under another provider gets no hint. A Side Thread has no SendMessage, so it gets none.
 */
const resumeHints = (send: Send, driver: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const own = yield* sql<{ runner_id: string }>`
			SELECT json_extract(data, '$.runnerId') AS runner_id FROM events
			WHERE session_id = ${send.sessionId} AND type = 'evidence.process_started'
				AND json_extract(data, '$.driver') = ${driver}`;
		const hints: Hints | undefined =
			send.sideThread || !isKnownDriverKind(driver)
				? undefined
				: nativePolicies[driver].resumeHints;
		return { hints, runnerIds: new Set(own.map((row) => row.runner_id)) };
	});

/** The one send that carries both: the note, a blank line, then what the user sent. */
const sendWith = (
	send: Send,
	inputId: string,
	note: string,
	events: readonly CanonicalEvent[],
) => ({
	inputId,
	payload: {
		prompt: [note, send.prompt].filter(Boolean).join("\n\n"),
		text: userTextOf(send),
	},
	events,
});

const WITHOUT_NOTE = { inputId: undefined, payload: {}, events: [] };

/**
 * 8.4 (hyx7k.9): the Restart Note that goes with a user's message, decided and written in the
 * transaction that commits its handoff. A handoff committed again takes the words it had. A steer
 * starts no Run, a hidden continuation is no user's message, and a command must open the prompt:
 * the note waits.
 */
export const carryRestartNote = (send: Send, driver: string, nowMs: number) =>
	Effect.gen(function* () {
		const { sessionId } = send;
		if (
			send.steer ||
			send.continuation ||
			isSlashCommand(userTextOf(send).trimStart())
		)
			return WITHOUT_NOTE;
		const ledger = yield* loadLedger(sessionId);
		if (!ledger) return WITHOUT_NOTE;
		const runs = pendingNote(ledger.state);
		if (runs.length === 0) {
			const carried = inputPlacement(ledger.state, send.inputId)?.noteInputId;
			if (carried === undefined) return WITHOUT_NOTE;
			const words = yield* readRestartNote(sessionId, carried);
			return sendWith(send, carried, words, []);
		}
		const inputId = randomUUID();
		const text = noteText(runs, yield* resumeHints(send, driver));
		return sendWith(send, inputId, text, [
			canonicalEvent(
				"input.admitted",
				sessionId,
				{
					sessionId,
					inputId,
					delivery: "queue",
					request: { text, images: [] },
					author: "conduit",
				},
				{ createdAt: nowMs },
			),
		]);
	});
