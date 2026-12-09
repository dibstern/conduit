import { Schema } from "effect";

/** A new-worktree launch's Git steps, in the order they run. */
export const LAUNCH_STEP_IDS = [
	"fetch",
	"branch",
	"checkout",
	"submodules",
] as const;
export const LaunchStepIdSchema = Schema.Literals(LAUNCH_STEP_IDS);
export type LaunchStepId = typeof LaunchStepIdSchema.Type;

export const LaunchStepStatusSchema = Schema.Literals([
	"pending",
	"running",
	"done",
	"skipped",
	"warning",
	"failed",
]);
export type LaunchStepStatus = typeof LaunchStepStatusSchema.Type;

export const LAUNCH_STEP_DETAIL_MAX_LENGTH = 200;

export const LaunchStepSchema = Schema.Struct({
	id: LaunchStepIdSchema,
	status: LaunchStepStatusSchema,
	startedAt: Schema.optional(Schema.Number),
	endedAt: Schema.optional(Schema.Number),
	percent: Schema.optional(
		Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
	),
	detail: Schema.optional(
		Schema.String.check(Schema.isMaxLength(LAUNCH_STEP_DETAIL_MAX_LENGTH)),
	),
});
export type LaunchStep = typeof LaunchStepSchema.Type;

/**
 * One launch attempt, before its session exists. The browser names each attempt,
 * so a retry never hears the last one. `sequence` grows with every change daemon-wide.
 */
export const LaunchProgressSchema = Schema.Struct({
	launchId: Schema.NonEmptyString,
	phase: Schema.Literals(["running", "done", "failed"]),
	steps: Schema.Array(LaunchStepSchema),
	sequence: Schema.Int,
});
export type LaunchProgress = typeof LaunchProgressSchema.Type;
