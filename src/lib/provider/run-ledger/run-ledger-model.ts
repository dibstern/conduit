/**
 * Public contract (CONTRACT.md 3.1, 3.13). State and entries stay opaque behind the four ledger
 * functions in run-ledger-decider.ts.
 */
import { Schema } from "effect";
import {
	type CanonicalEvent,
	type InputRequest,
	ProcessEndCause,
	TaskRunEventSchema,
} from "../../contracts/stored-event.js";

// The types a stored record reaches are Schemas, so the stored shape has one owner
// (AMENDMENT-2026-12-09-DECIDED-RECORDS, "Stored shape"); run-ledger-records.ts builds on them.
export const ProviderKind = Schema.Literals([
	"claude",
	"codex",
	"cursor",
	"opencode",
]);
export type ProviderKind = typeof ProviderKind.Type;
/**
 * Opaque host string, never parsed; its issuer's (3.4). An effect main issues: each transmission's
 * from main's (commandId, transmission), a runner-held start or steer's from its run_dispatched (n
 * minted by holdRun, 4.11), any other's from its effect_outcome's `transmission` (n the claimed
 * outbox row's attempt_count); a direct start's is its run.requested runId. probe, stop_task and
 * cancel_request: from ctx.newId.
 */
export const SendToken = Schema.String.pipe(Schema.brand("SendToken"));
export type SendToken = typeof SendToken.Type;
/**
 * Host-owned `runnerId:querySeq`, or `runnerId` on an older host. Never minted here. Only L1 and
 * 3.4 split it, at the last `:`.
 */
export const Label = Schema.String;
export type Label = typeof Label.Type;
export const RunOutcome = Schema.Literals([
	"completed",
	"error",
	"interrupted",
]);
export type RunOutcome = typeof RunOutcome.Type;
export const InterruptBy = Schema.Literals(["stop", "run_now", "end"]);
export type InterruptBy = typeof InterruptBy.Type;
export const TaskKey = Schema.Struct({
	taskId: Schema.String,
	runId: Schema.optionalKey(Schema.String),
});
export type TaskKey = typeof TaskKey.Type;
/** 8.2: a listening process; pid reuse or a new process on the port is a new ServerKey. */
export const ServerKey = Schema.Struct({
	pid: Schema.Number,
	startedAt: Schema.Number,
	port: Schema.Number,
});
export type ServerKey = typeof ServerKey.Type;
export const Server = Schema.Struct({
	key: ServerKey,
	command: Schema.String,
	cwd: Schema.String,
	taskKey: Schema.optionalKey(TaskKey),
	source: Schema.Literals(["detected", "declared"]),
	role: Schema.Literals(["serving", "awaited"]),
});
export type Server = typeof Server.Type;
/**
 * Main's name for one transmission of an effect it issues: the commandId and its n (3.4); n 0 names
 * none, only an issue's end before any claim.
 */
export const MainTransmission = Schema.Struct({
	commandId: Schema.String,
	transmission: Schema.Number,
});
export type MainTransmission = typeof MainTransmission.Type;

export type InputState =
	| { readonly tag: "Queued" }
	| { readonly tag: "Dispatching" }
	/** unknown: probe, never resend. */
	| { readonly tag: "Delivered"; readonly certainty: "sent" | "unknown" }
	| { readonly tag: "Accepted"; readonly nativeMessageId?: string }
	| { readonly tag: "Failed"; readonly reason: string };

export type LedgerCommand =
	/** Main's handoff (`input.sent`, D58). */
	| {
			readonly verb: "admit";
			readonly inputId: string;
			readonly delivery: "queue" | "steer";
			readonly request: InputRequest;
	  }
	| { readonly verb: "observe"; readonly observation: Observation }
	| { readonly verb: "control"; readonly control: Control }
	| { readonly verb: "settle"; readonly settlement: Settlement }
	/**
	 * D64: an activity event folded only while a notice is outstanding, to withdraw it: `tool` for
	 * the session's tool event, its row and whether it ended; `subagent` for an event of the
	 * session's subagent, the child on the path to it (5dwwx.32.3).
	 */
	| {
			readonly verb: "activity";
			readonly tool?: { readonly id: string; readonly ended: boolean };
			readonly subagent?: string;
	  };

export type Observation =
	/** A kind the send cannot produce is Rejected at decide (3.4); SendToken carries no kind. */
	| ({ readonly tag: "Answer"; readonly token: SendToken } & Evidence)
	/** Main's run events the arm folds (3.4, D60); run.dispatched and run.released are Answers. */
	| ({ readonly tag: "Main"; readonly eventId: string } & MainRunEvent)
	| ({
			readonly tag: "Unsolicited";
			readonly label: Label;
			readonly eventId: string;
	  } & Unsolicited);

/** 8.2 (CONTRACT.md 2783-2786): a declared role wins over detection for its own ServerKey. */
export type ServerEvidence =
	| {
			readonly kind: "server_seen";
			readonly server: ServerKey;
			readonly command: string;
			readonly cwd: string;
			readonly taskKey?: TaskKey;
			readonly source: "detected" | "declared";
			readonly role?: "serving" | "awaited";
	  }
	| { readonly kind: "server_gone"; readonly server: ServerKey };

export type MainRunEvent =
	/**
	 * 3.4: reserves its input's Run under runId, or names the Run that holds it; direct
	 * (runsOpenCodeServer) is also a transmission, its token the runId.
	 */
	| {
			readonly kind: "run_requested";
			readonly runId: string;
			readonly inputId: string;
			readonly direct: boolean;
			/** 8.4 (hyx7k.9): the input Conduit wrote that takes the pending Restart Note to the agent. */
			readonly noteInputId?: string | undefined;
	  }
	/**
	 * 3.9: joins its input, requested under requestedRunId, into the run main started it in (runId,
	 * main's metadata.runId), or starts a steer's own Run. A runId the ledger does not know, a run
	 * main observed for a native message, names the requested Run (CONTRACT.md 148, 956).
	 */
	| {
			readonly kind: "run_started";
			readonly runId: string;
			readonly inputId: string;
			readonly requestedRunId: string;
	  }
	/** 3.9, L6: turn.completed, turn.error or turn.interrupted; ends its Run's work as main's (D59). */
	| {
			readonly kind: "run_terminal";
			readonly runId: string;
			readonly outcome: RunOutcome;
			readonly code?: string;
	  };

export type Unsolicited = Extract<
	Evidence,
	{
		readonly kind:
			| "tasks_snapshot"
			| "tasks_confirmed"
			| "task_event"
			| "main_thread_idle"
			| "turn_started"
			| "turn_ended"
			/** command_*: a native command's, by commandId (D61). */
			| "command_lifecycle"
			| "command_result"
			/** Its label's (3.10); resolved: natively or confirming an answer, never an Answer (D61). */
			| "interaction_requested"
			| "interaction_resolved"
			| "activity"
			| "result"
			| "query_ended";
	}
>;

const kind = <K extends string>(name: K) => Schema.Literal(name);
/** A Task Run's provider evidence: started, updated or ended (8.3, hyx7k.4). */
export const TaskRunEvent = TaskRunEventSchema;
export type TaskRunEvent = typeof TaskRunEvent.Type;
const SnapshotTask = Schema.Struct({
	key: TaskKey,
	taskType: Schema.String,
	subagentType: Schema.optionalKey(Schema.String),
	description: Schema.String,
	ambient: Schema.Boolean,
});
export const Evidence = Schema.Union([
	Schema.Struct({ kind: kind("started") }),
	Schema.Struct({
		kind: kind("input_accepted"),
		nativeMessageId: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({ kind: kind("input_declined"), reason: Schema.String }),
	Schema.Struct({ kind: kind("activity") }),
	Schema.Struct({
		kind: kind("interaction_requested"),
		interactionId: Schema.String,
		interactionKind: Schema.Literals(["permission", "question"]),
	}),
	Schema.Struct({
		kind: kind("interaction_resolved"),
		interactionId: Schema.String,
	}),
	Schema.Struct({
		kind: kind("result"),
		outcome: RunOutcome,
		error: Schema.optionalKey(
			Schema.Struct({ code: Schema.String, retryable: Schema.Boolean }),
		),
	}),
	Schema.Struct({ kind: kind("query_ended") }),
	Schema.Struct({ kind: kind("accounting") }),
	/**
	 * transmission: present for an effect main issues with no hold but a direct start, its outbox
	 * row's command_id and attempt_count from every writer of its outcome, a sweep's included; n 0
	 * when no claim reached the row, which ends the issue never transmitted (3.4); absent for the
	 * three effects decide issues.
	 */
	Schema.Struct({
		kind: kind("effect_outcome"),
		transmission: Schema.optionalKey(MainTransmission),
		outcome: Schema.Union([
			Schema.Struct({ tag: Schema.Literal("succeeded") }),
			/** code: main's receipt error_code, an answer's lastRefusal (3.10). */
			Schema.Struct({
				tag: Schema.Literal("retryable"),
				retryAt: Schema.Number,
				code: Schema.optionalKey(Schema.String),
			}),
			/** Includes "native_resume_rejected". */
			Schema.Struct({ tag: Schema.Literal("permanent"), code: Schema.String }),
			/**
			 * Host never called the provider (H4): an effect decide issues only, never with a
			 * transmission, as main's gate precedes its claim (3.4); retryAt is the outcome time.
			 */
			Schema.Struct({
				tag: Schema.Literal("not_sent"),
				retryAt: Schema.Number,
			}),
			Schema.Struct({ tag: Schema.Literal("delivery_unknown") }),
		]),
	}),
	Schema.Struct({
		kind: kind("probe_result"),
		finding: Schema.Union([
			Schema.Struct({
				tag: Schema.Literal("input_present"),
				nativeMessageId: Schema.optionalKey(Schema.String),
			}),
			Schema.Struct({ tag: Schema.Literal("input_absent") }),
			Schema.Struct({ tag: Schema.Literal("native_idle") }),
			Schema.Struct({ tag: Schema.Literal("native_busy") }),
		]),
	}),
	// background work (section 8)
	Schema.Struct({
		kind: kind("tasks_snapshot"),
		tasks: Schema.Array(SnapshotTask),
		/** When the daemon received it, by the clock its alarms use. Absent: when it was made. */
		receivedAt: Schema.optionalKey(Schema.Number),
	}),
	/** hyx7k.16: a connection's backlog has landed, so its runner's last list stands. */
	Schema.Struct({
		kind: kind("tasks_confirmed"),
		receivedAt: Schema.optionalKey(Schema.Number),
	}),
	/**
	 * 8.3 (hyx7k.4): one Task Run's provider evidence, by task id and the provider's run id. A
	 * runner's list is tasks_snapshot; the ledger alone decides what each fact does to the run.
	 * hyx7k.16: a runner's task facts arrive once each, in the order it reported them.
	 */
	Schema.Struct({
		kind: kind("task_event"),
		key: TaskKey,
		event: TaskRunEvent,
	}),
	Schema.Struct({
		kind: kind("turn_started"),
		wakeTask: Schema.optionalKey(TaskKey),
	}),
	/** 8.3 (hyx7k.15): the main thread waits on nothing, so no run it waited for goes on. */
	Schema.Struct({
		kind: kind("main_thread_idle"),
		interrupted: Schema.Boolean,
	}),
	/** A Claude wake's end (8.3). */
	Schema.Struct({ kind: kind("turn_ended") }),
	Schema.Struct({
		kind: kind("command_lifecycle"),
		commandId: Schema.String,
		state: Schema.Literals(["queued", "started", "completed", "cancelled"]),
	}),
	Schema.Struct({ kind: kind("command_result"), commandId: Schema.String }),
	// Hold facts of a runner-held send (4.11): read from the existing event stream, never copied
	// into a second store. runId names the Run, commandId its issue (3.4).
	Schema.Struct({
		kind: kind("run_dispatched"),
		runId: Schema.String,
		runnerId: Schema.String,
		commandId: Schema.String,
		transmission: Schema.Number,
	}),
	Schema.Struct({
		kind: kind("run_released"),
		reason: Schema.Union([
			Schema.Struct({
				tag: Schema.Literal("Refused"),
				why: Schema.Literals(["exiting", "retiring", "interrupted"]),
			}),
			Schema.Literals(["NotSent", "JournalAbsent", "ResumeRejected"]),
		]),
	}),
	/** The effect row's marker; Settle writes it. */
	Schema.Struct({ kind: kind("delivery_indeterminate") }),
	Schema.Struct({
		kind: kind("runner_reply"),
		outcome: Schema.Union([
			Schema.Struct({ tag: Schema.Literal("succeeded") }),
			Schema.Struct({ tag: Schema.Literal("failed"), code: Schema.String }),
		]),
	}),
	Schema.Struct({
		kind: kind("journal_answer"),
		answer: Schema.Literals(["running", "finished", "uncertain", "absent"]),
	}),
]);
export type Evidence = typeof Evidence.Type;

/**
 * commandId on each control main issues an effect for: its commit event's metadata.commandId, its
 * outbox row's command_id (3.4).
 */
export type Control =
	| {
			readonly kind: "stop";
			readonly commandId: string;
			readonly deadlineAt: number | null;
	  }
	/**
	 * deadlineAt: the commit's payload.stop.deadlineAt; null for a commit L6 does not fold (no
	 * stop, or U2's retire), which opens and joins no deadline (L6).
	 */
	| {
			readonly kind: "end";
			readonly commandId: string;
			readonly deadlineAt: number | null;
			/** 8.4: the snapshot entry the user confirmed this step at, re-asked only once it changed. */
			readonly confirmed?: number;
	  }
	/** The interrupt main's `interruptForInput` asks for (5.1, D58); deadlineAt as stop's (L6). */
	| {
			readonly kind: "run_now";
			readonly commandId: string;
			readonly inputId: string;
			readonly deadlineAt: number | null;
	  }
	| {
			readonly kind: "answer";
			readonly commandId: string;
			readonly interactionId: string;
			readonly answer: unknown;
	  }
	/** deadlineAt: when a run it stops that nothing has confirmed ends lost (8.4). */
	| {
			readonly kind: "stop_tasks";
			readonly tasks: "all" | readonly TaskKey[];
			readonly deadlineAt: number;
	  }
	| { readonly kind: "confirm_escalation"; readonly snapshotEntry: number }
	/** Gap: 8.4 (2870-2899) gives the gate no cancel; a send's held close goes with its send. */
	| { readonly kind: "dismiss_escalation"; readonly commandId: string }
	| {
			readonly kind: "native_command";
			readonly commandId: string;
			readonly text: string;
	  };

/**
 * D64 (3.7): the arm's reading at an alarm, from the event log (the one owner of activity) and the
 * tool rows (the one owner of a tool's progress).
 */
export interface SilenceReading {
	/** The newest stored activity of the session before the alarm, if any. */
	readonly lastActivityAt?: number;
	/** The session's open tools; absent or empty when none is open. */
	readonly tools?: readonly QuietTool[];
}

/** D64 (5dwwx.4): an open tool, quiet since its last progress or, without any, its start. */
export interface QuietTool {
	readonly toolId: string;
	readonly name: string;
	readonly startedAt: number;
	readonly quietSince: number;
	/** The subagent session a Task row names (5dwwx.5); its progress is the row's (5dwwx.32.3). */
	readonly subagent?: string;
}

export type Settlement =
	| { readonly kind: "alarm_fired"; readonly reading?: SilenceReading }
	| { readonly kind: "hold_exhausted"; readonly commandId: string }
	/** A runner-held try that ended before any hold: no token (3.4, 4.4). */
	| {
			readonly kind: "unheld_outcome";
			readonly runId: string;
			readonly commandId: string;
			readonly outcome:
				| { readonly tag: "retryable"; readonly retryAt: number }
				/** Includes "project_inactive". */
				| { readonly tag: "permanent"; readonly code: string }
				| { readonly tag: "not_sent"; readonly retryAt: number };
	  }
	| {
			readonly kind: "process_started";
			readonly label: Label;
			readonly reattached: boolean;
	  }
	/** 8.3: the daemon started, so no runner has reattached and listed its tasks to it yet. */
	| { readonly kind: "daemon_started" }
	/**
	 * Retires runnerId (L1, 3.3); one per (runnerId, retiredAt) (6.5). Its stop commit's
	 * run.released events precede it in that transaction and fold first (4.5). An event from before
	 * hyx7k.8 has no cause, and reads as a crash.
	 */
	| {
			readonly kind: "process_lost";
			readonly runnerId: string;
			readonly retiredAt: number;
			readonly cause?: ProcessEndCause;
	  }
	/**
	 * 8.3 (hyx7k.8): the provider process that served this label's query is gone, so every Task Run its
	 * runner has open ends. `asked` says how those end, and nothing else. It is always true for a
	 * replaced query, and for one Conduit never read, which opened none; otherwise the reader of the
	 * query's messages says, when they end, whether the session was closing or a Stop was out. No turn
	 * and no send ends by it, unlike by the `query_ended` evidence of a provider's own report.
	 */
	| {
			readonly kind: "query_ended";
			readonly label: Label;
			readonly asked: boolean;
	  }
	/** No producer at 1ba91324 or 6c9ff950: unbuilt (3.4). */
	| {
			readonly kind: "session_ended";
			readonly cause: "native_session_vanished";
	  }
	/**
	 * 8.2, 8.7: the PortWatcher's daemon observations name the session, never a label. Gap: 8.2 lists
	 * them with the Evidence additions; a settlement is the one command that names only a session.
	 */
	| ServerEvidence;

/**
 * decide issues only probe, stop_task and cancel_request (3.12), each Tokened; every other kind
 * is a main call the arm folds into `live` as Main (3.5, 3.10, 8.4, 8.5), a start or steer from its
 * Main observation or its run.dispatched Answer, any other from its Control, and decide never issues.
 */
const RunIdOrNull = Schema.NullOr(Schema.String);
export const RunEffect = Schema.Union([
	Schema.Struct({
		kind: kind("start"),
		runId: Schema.String,
		inputId: Schema.String,
		mode: Schema.Literals(["resume", "fresh"]),
	}),
	Schema.Struct({
		kind: kind("steer"),
		runId: Schema.String,
		inputId: Schema.String,
	}),
	/** A Stop or Run now commit's `payload.stop.owners` (L6), as runIds only (4.6); runId null with no active Run. */
	Schema.Struct({
		kind: kind("interrupt"),
		runId: RunIdOrNull,
		runIds: Schema.Array(Schema.String),
	}),
	/** label: the runner's latest label, a projection of the send's address (L2, 3.3); null while it has none. */
	Schema.Struct({
		kind: kind("end_session"),
		runId: RunIdOrNull,
		label: Schema.NullOr(Label),
	}),
	/** runId null: no Run reads the label (3.10, L6). */
	Schema.Struct({
		kind: kind("deliver_answer"),
		runId: RunIdOrNull,
		label: Label,
		interactionId: Schema.String,
		answer: Schema.Unknown,
	}),
	/** OpenCode Stop fallback; the fence stays held. */
	Schema.Struct({ kind: kind("cancel_request"), runId: RunIdOrNull }),
	Schema.Struct({
		kind: kind("probe"),
		runId: RunIdOrNull,
		target: Schema.Union([
			Schema.Struct({ tag: Schema.Literal("input"), inputId: Schema.String }),
			/** No answer probe: main's answer outcome is never Unknown (3.4, 3.10). */
			Schema.Struct({ tag: Schema.Literal("native_session") }),
		]),
	}),
	Schema.Struct({ kind: kind("stop_task"), key: TaskKey }),
	Schema.Struct({
		kind: kind("send_native_command"),
		commandId: Schema.String,
		text: Schema.String,
	}),
]);
export type RunEffect = typeof RunEffect.Type;

export interface DecideContext {
	readonly now: number;
	/**
	 * Mints a wake Run's id and the tokens of probe, stop_task and cancel_request (3.4) from the
	 * folded event's sequence and a counter within the decision, so a replay mints the same ids;
	 * never repeats.
	 */
	readonly newId: () => string;
	/** The folded event's sequence: a silence notice's row id is minted from it (D64). */
	readonly sequence: number;
	readonly policy: {
		readonly settleMs: number;
		readonly probeMs: number;
		readonly nativeCommandMs: number;
		/** D64 (3.7): the silence deadline's budgets; a log decided without it has none. */
		readonly silence?: {
			readonly modelMs: number;
			readonly toolMs: number;
			readonly dormantMs: number;
			readonly lateMs: number;
		};
		/** 3.10 (AMENDMENT-2026-12-18): a permission's timeout from its ask; a log decided without it has none. */
		readonly permissionMs?: number;
	};
}

/** D64 (3.7): a Run's silence the decision noticed, the model's or an open tool's; the arm words and writes it. */
export type Silence = { readonly runId: string } & (
	| { readonly subject: "model" }
	| { readonly subject: "tool"; readonly tool: QuietTool }
);

export type IssuedEffect =
	/**
	 * Every effect main issues (D60), named by its commandId, each transmission by main's
	 * (commandId, transmission) (3.4): a runner-held start or steer from its run.dispatched, under
	 * its runId; a direct start by its run.requested runId; any other from its effect_outcome. Hold
	 * facts are valid only on a runner-held start or steer.
	 */
	| {
			readonly tag: "Main";
			readonly commandId: string;
			readonly effect: RunEffect;
	  }
	/** probe, stop_task and cancel_request, which decide issues; each token from ctx.newId(). */
	| {
			readonly tag: "Tokened";
			readonly token: SendToken;
			readonly effect: RunEffect;
	  };
export interface RunEnded {
	readonly runId: string;
	readonly outcome: RunOutcome;
	readonly reason: EndReason;
}
/** 3.8. */
export const EndReason = Schema.Union([
	Schema.Struct({ tag: Schema.Literal("completed") }),
	/** code: the fold's first specific (10A). */
	Schema.Struct({
		tag: Schema.Literals(["process_lost", "session_ended"]),
		code: Schema.optionalKey(Schema.String),
	}),
	/** forced: only the ledger stop deadline's alarm ended the work (3.8, L6). */
	Schema.Struct({ tag: Schema.Literal("interrupted"), forced: Schema.Boolean }),
	Schema.Struct({
		tag: Schema.Literal("provider_error"),
		code: Schema.String,
		retryable: Schema.Boolean,
	}),
	Schema.Struct({ tag: Schema.Literal("refused"), code: Schema.String }),
]);
export type EndReason = typeof EndReason.Type;

export interface ScopeEnded {
	readonly label: Label;
	readonly runs: readonly string[];
}

export type Decision<Event> =
	| {
			readonly tag: "Accepted";
			readonly events: readonly Event[];
			readonly effects: readonly IssuedEffect[];
			readonly ended: readonly RunEnded[];
			/**
			 * The provider task ids this decision's Known snapshot dropped from its label's last Known
			 * list. Empty on Unknown, on a new label and on the first Known after an Unknown.
			 */
			readonly delisted: readonly string[];
			/** L5: each runner scope this decision ended, for every provider, with its label's Runs. */
			readonly lost: readonly ScopeEnded[];
			/** D64: each silence this decision's alarm noticed, at most once per due. */
			readonly silences: readonly Silence[];
			/** D64: the row ids of the silence notices this decision withdrew. */
			readonly withdrawn: readonly string[];
			readonly alarmAt?: number;
			readonly diagnostic?: string;
	  }
	| { readonly tag: "Rejected"; readonly diagnostic: string };

// Send chains (3.5): separate unions.
export const Transport = Schema.Union([
	Schema.Struct({ tag: Schema.Literal("Retrying"), at: Schema.Number }),
	Schema.Struct({ tag: Schema.Literal("Failed"), code: Schema.String }),
	Schema.Struct({ tag: Schema.Literals(["Issued", "Unknown", "Sent"]) }),
]);
export type Transport = typeof Transport.Type;
export const Consumption = Schema.Union([
	Schema.Struct({ tag: Schema.Literal("None") }),
	Schema.Struct({
		tag: Schema.Literal("NotConsumed"),
		why: Schema.Literals(["declined", "absent", "released", "cancelled"]),
	}),
	Schema.Struct({ tag: Schema.Literal("Observed") }),
	Schema.Struct({ tag: Schema.Literal("Accepted") }),
]);
export type Consumption = typeof Consumption.Type;

/**
 * Run: Settling only; Send: a probe or a delivery recovery (3.7); Stop: the ledger stop deadline,
 * one per session row, its target the row, no field (3.7, L6).
 */
export type DeadlineOwner = "Run" | "Send" | "NativeCommand" | "Stop";
/** Tagged by owner, with a required target; alarmAt is the earliest (3.7). */
export type Deadline = { readonly at: number } & (
	| { readonly owner: "Run"; readonly runId: string }
	/** A probe or a delivery recovery (3.7). */
	| { readonly owner: "Send"; readonly token: SendToken }
	| { readonly owner: "NativeCommand"; readonly commandId: string }
	/** The ledger stop deadline: one per session row, its target the row, no field (3.7, L6). */
	| { readonly owner: "Stop" }
);

export type InteractionView =
	| {
			readonly tag: "Pending";
			readonly interactionId: string;
			readonly kind: "permission" | "question";
			/** The refused answer transmission (3.10). */
			readonly lastRefusal?: {
				readonly attempt: MainTransmission;
				readonly code: string;
			};
	  }
	| {
			readonly tag: "Answered";
			readonly interactionId: string;
			readonly kind: "permission" | "question";
			readonly delivery: "queued" | "sent" | "unknown" | "settled";
	  };

export interface InputView {
	readonly inputId: string;
	readonly state: InputState;
}

/** What main's units read of one input (2.1 rows 202, 206, 207, 210-212). */
export interface InputPlacement {
	/** It opened its Run, so it is sent as a start (3.9). */
	readonly start: boolean;
	/** Main handed it off as a steer (`input.sent`); declined, `steerDeclined` returns it (3.9). */
	readonly steer: boolean;
	/** Its Run has not ended: the open Run, or its own pending Run (AMENDMENT-2026-11-16 J1). */
	readonly runOpen: boolean;
	/** D53: `sent` when reached, or possibly reached and not unconsumed; `failed` is final (3.9). */
	readonly place: "sent" | "failed" | "unplaced";
	/** 4.8: its transmissions in its reservation, but `not_sent` ones and the claim's own. */
	readonly transmissions: number;
	/** 8.4 (hyx7k.9): the Restart Note its Run takes, or took, to the agent with it. */
	readonly noteInputId?: string;
}

/**
 * A union by Run tag (3.6); `by` only on Interrupting. The stop owns the deadline while the Run
 * has work in it or its start waits on that work (3.7 End); Settling owns its own.
 */
export type ActiveRunView = {
	readonly runId: string;
	/** In admission order. */
	readonly inputs: readonly InputView[];
} & (
	| { readonly origin: "input" }
	| { readonly origin: "wake"; readonly wakeTask?: TaskKey }
) &
	(
		| {
				readonly tag: "Queued";
				readonly deadline?: Extract<Deadline, { readonly owner: "Stop" }>;
				/** After an unlaunch, the unlaunching outcome's retryAt: a field, not a Deadline (3.6, 3.7). */
				readonly retryAt?: number;
		  }
		| {
				readonly tag: "Starting" | "Running";
				readonly deadline?: Extract<Deadline, { readonly owner: "Stop" }>;
		  }
		| {
				readonly tag: "Interrupting";
				readonly by: InterruptBy;
				readonly deadline?: Extract<Deadline, { readonly owner: "Stop" }>;
		  }
		| {
				readonly tag: "Settling";
				readonly deadline: Extract<Deadline, { readonly owner: "Run" }>;
		  }
	);

/** By port, per session; survives labels, queries and restarts (8.2). */
export type Servers = ReadonlyMap<number, Server>;
/** kind from taskType; class per 8.2. */
export type Task = typeof SnapshotTask.Type & {
	readonly kind: string;
	readonly class: "monitoring" | "serving" | "work";
};
/**
 * 8.2 (CONTRACT.md 2778-2781): a snapshot task's kind and class, read alike by the decider and the
 * runner host's idle check (8.3, 2812). Serving is derived from linked servers at view time.
 */
export const ledgerTask = (
	task: Extract<Evidence, { readonly kind: "tasks_snapshot" }>["tasks"][number],
): Task => ({
	...task,
	kind:
		{
			local_bash: "shell",
			local_agent: "subagent",
			local_workflow: "workflow",
		}[task.taskType] ?? task.taskType,
	class: task.ambient || task.taskType === "monitor" ? "monitoring" : "work",
});
export type TasksView =
	| { readonly tag: "none"; readonly tasks?: undefined }
	| {
			readonly tag: "unknown";
			readonly label: Label;
			/** Its open background runs, when only a list entry the ledger cannot name makes it unknown. */
			readonly tasks?: readonly Task[];
	  }
	| {
			readonly tag: "live";
			readonly label: Label;
			readonly tasks: readonly Task[];
	  };
/** The gate stores its step, never its addresses (L3, 8.4). */
export interface PendingConfirm {
	/** A restart is a retire, then main's relaunch (8.4). */
	readonly step: "retire" | "end_session";
	/** A view: the labels the step's addresses have now; one confirm covers them all. */
	readonly labels: readonly Label[];
	readonly snapshotEntry: number;
	readonly tasks: Exclude<TasksView, { readonly tag: "none" }>;
}
/** 8.4, L5: background work that ended lost with its process, or a label that may have lost some. */
export type LostWork =
	| {
			readonly label: Label;
			readonly tag: "known";
			readonly tasks: readonly Task[];
	  }
	| { readonly label: Label; readonly tag: "unknown" };
/** Only the waiting variants carry a deadline (8.5). */
export type NativeCommand = { readonly commandId: string } & (
	| {
			readonly tag: "Sent" | "Started";
			readonly deadline: Extract<Deadline, { readonly owner: "NativeCommand" }>;
	  }
	/** Queued suspends confirmation; Unconfirmed has already expired. */
	| { readonly tag: "Queued" }
	| { readonly tag: "Unconfirmed" }
	| { readonly tag: "Completed" }
	| { readonly tag: "Cancelled" }
	| { readonly tag: "Failed"; readonly code: string }
);
export type NativeCommandView = NativeCommand;

/** Every way the ledger, not the provider, ends a Task Run lost or stopped (F6). */
export const TaskRunReason = Schema.Literals([
	"off list",
	"stop unconfirmed",
	"Run ended",
	...ProcessEndCause.literals,
]);
export type TaskRunReason = typeof TaskRunReason.Type;
export const TaskRunOutcome = Schema.Literals([
	"completed",
	"failed",
	"stopped",
	"lost",
]);
export type TaskRunOutcome = typeof TaskRunOutcome.Type;
/** 8.3 (hyx7k.4): one Task Run as the ledger shows it; kind is derived from taskType (8.2). */
export interface LedgerTaskRun {
	readonly key: TaskKey;
	readonly parent?: TaskKey;
	readonly toolCallId?: string;
	/** The directory a Codex command runs in: the port watcher's task link reads it (8.7). */
	readonly cwd?: string;
	readonly taskType: string;
	readonly kind: string;
	readonly description: string;
	/** Stopping: a person asked, and the provider has yet to say. It counts as open (F11, F14). */
	readonly state: "open" | "stopping" | "ended";
	/** Open but unconfirmed: off its runner's Known list, or that list is Unknown. */
	readonly checking: boolean;
	readonly paused: boolean;
	/** The pause clock: paused time before `pausedAt`, and when the current pause began. */
	readonly pausedMs: number;
	readonly pausedAt?: number;
	readonly backgrounded: boolean;
	readonly ambient: boolean;
	readonly outcome?: TaskRunOutcome;
	readonly reason?: TaskRunReason;
	/**
	 * 8.4 (hyx7k.9): it is in the session's Restart Note: whether it was work when its process died,
	 * and the open Run taking the note to the agent; no `runId` while the note is pending.
	 */
	readonly restartNote?: { readonly work: boolean; readonly runId?: string };
	readonly openedAt: number;
}

export interface LedgerView {
	readonly active?: ActiveRunView;
	/** Work that may still act, in issue order. */
	readonly live: readonly IssuedEffect[];
	readonly tasks: TasksView;
	/** 8.3 (hyx7k.4): the session's Task Runs in open order, every state; absent while it has none. */
	readonly taskRuns?: readonly LedgerTaskRun[];
	/**
	 * 8.4 (hyx7k.9): the Restart Notes' inputs that no agent had, by what is known now of the ended
	 * Runs that took them; absent while there are none.
	 */
	readonly unreadNotes?: readonly string[];
	/**
	 * 8.7: the session's live servers. Absent means none, so a view with no server equals one built
	 * before 32.33.1 (3.13's model has none, 8.2).
	 */
	readonly servers?: Servers;
	readonly anythingMayAct: boolean;
	readonly pendingConfirm?: PendingConfirm;
	readonly lostWork: readonly LostWork[];
	readonly nativeCommands: readonly NativeCommandView[];
	/** The session's, each its label's (3.10). */
	readonly interactions: readonly InteractionView[];
}

/** Intake runs where the event is appended, never in decide (3.2). */
export interface ProviderIntake {
	readonly terminal: (
		event: CanonicalEvent,
		streamsSessionLifecycle: boolean,
		identity: { readonly runId: string; readonly token: SendToken },
	) => Extract<Observation, { readonly tag: "Answer" }> | undefined;
}
/**
 * Plain data and pure predicates over recorded evidence (3.2, section 9). The stop's deadline step
 * is U2's and the ledger's alarm is the same for every provider (L6), so no rule carries it.
 */
export interface ProviderDecisionRules {
	readonly fences: (effect: RunEffect) => boolean;
	readonly idleCovers: (
		effect: RunEffect,
		deliveryConfirmed: boolean,
	) => boolean;
	readonly workEnded: (evidence: readonly Evidence[]) => boolean;
}
/** Each provider's own row (section 9, OPEN-6): never another provider's rules with flags. */
export interface ProviderPolicy {
	readonly capabilities: {
		readonly backgroundTasks: boolean;
		/** 4.10: a runner hosts its Runs; L2 case 2 addresses a Run's sends to its execution's runner. */
		readonly runnerHost: boolean;
		/** D46, 9: command receipts and a wake's turn_ended are this provider's evidence (CONTRACT.md 519-520). */
		readonly commandReceipts: boolean;
		/** 8.3: an unsolicited turn_started is this provider's evidence; Cursor starts none (CONTRACT.md 2808). */
		readonly wakeTurns: boolean;
		/** 8.3: a task's run ids sort in the order its runs opened; Codex's are item ids, which do not. */
		readonly orderedTaskRunIds: boolean;
	};
	readonly runEnd: "result" | "query_ended";
	readonly intake: ProviderIntake;
	readonly rules: ProviderDecisionRules;
	/** 8.4 (hyx7k.9): how the agent can take up a run its process took with it, by kind; absent, it cannot. */
	readonly resumeHints?: {
		readonly [kind: string]: string;
		readonly other: string;
	};
}
export type ProviderPolicyTable = {
	readonly [P in ProviderKind]: ProviderPolicy;
};
