import { Schema } from "effect";

const TaskKeySchema = Schema.Struct({
	taskId: Schema.String,
	runId: Schema.optionalKey(Schema.String),
});

/**
 * One Task Run as a root message carries it (hyx7k.5): the Run Ledger's state, with what the run's
 * own owners say beside it (its Child Session and its launching tool call's detail).
 */
export const RootTaskRunSchema = Schema.Struct({
	key: TaskKeySchema,
	parent: Schema.optionalKey(TaskKeySchema),
	/** The tool call that launched this run, or resumed its task; absent when the provider named none. */
	toolCallId: Schema.optionalKey(Schema.String),
	/** The provider's own type; `kind` is the name the ledger gives it (8.2). */
	taskType: Schema.String,
	kind: Schema.String,
	class: Schema.Literals(["work", "monitoring", "serving"]),
	description: Schema.String,
	state: Schema.Literals(["open", "stopping", "ended"]),
	/** Open but unconfirmed (8.3). */
	checking: Schema.Boolean,
	paused: Schema.Boolean,
	/** The pause clock: paused time before `pausedAt`, and when the current pause began. */
	pausedMs: Schema.Number,
	pausedAt: Schema.optionalKey(Schema.Number),
	backgrounded: Schema.Boolean,
	ambient: Schema.Boolean,
	outcome: Schema.optionalKey(
		Schema.Literals(["completed", "failed", "stopped", "lost"]),
	),
	reason: Schema.optionalKey(Schema.String),
	openedAt: Schema.Number,
	/** The launching call's command, workflow name or agent type. */
	detail: Schema.optionalKey(Schema.String),
	/** An agent's Child Session. */
	childSessionId: Schema.optionalKey(Schema.String),
});
export type RootTaskRun = typeof RootTaskRunSchema.Type;

/** What a session row shows of its work: watchers, servers and unknown tasks read background. */
export const RootSessionStatusSchema = Schema.Literals([
	"working",
	"background",
	"paused",
	"idle",
]);
export type RootSessionStatus = typeof RootSessionStatusSchema.Type;

/**
 * One runtime root's Task Runs and its rows' statuses at one store version: every open run, the
 * ended runs that changed since this stream last sent (all of them when the root is opened), and
 * every session row's status. `applyRootMessage` is how a browser holds it.
 */
export const RootMessageSchema = Schema.Struct({
	rootId: Schema.String,
	version: Schema.Number,
	open: Schema.Array(RootTaskRunSchema),
	ended: Schema.Array(RootTaskRunSchema),
	statuses: Schema.Record(Schema.String, RootSessionStatusSchema),
});
export type RootMessage = typeof RootMessageSchema.Type;
