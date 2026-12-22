import { Effect, Schema } from "effect";

export const WorktreeCleanupSchema = Schema.Struct({
	onSettle: Schema.Literals(["keep", "nothing-missing"]).pipe(
		Schema.withDecodingDefaultType(
			Effect.sync(() => "nothing-missing" as const),
		),
		Schema.withConstructorDefault(
			Effect.sync(() => "nothing-missing" as const),
		),
	),
	onDelete: Schema.Boolean.pipe(
		Schema.withDecodingDefaultType(Effect.sync(() => false)),
		Schema.withConstructorDefault(Effect.sync(() => false)),
	),
	settledAfterDays: Schema.NullOr(
		Schema.Number.pipe(
			Schema.check(Schema.isInt()),
			Schema.check(Schema.isBetween({ minimum: 0, maximum: 3650 })),
		),
	).pipe(
		Schema.withDecodingDefaultType(Effect.sync(() => null)),
		Schema.withConstructorDefault(Effect.sync(() => null)),
	),
	keepWhen: Schema.Literals([
		"any-local-files",
		"uncommitted-changes",
		"tracked-changes",
	]).pipe(
		Schema.withDecodingDefaultType(
			Effect.sync(() => "uncommitted-changes" as const),
		),
		Schema.withConstructorDefault(
			Effect.sync(() => "uncommitted-changes" as const),
		),
	),
});
export type WorktreeCleanup = typeof WorktreeCleanupSchema.Type;

export const ProjectWorktreeCleanupSchema = Schema.Union([
	Schema.Literal("off"),
	WorktreeCleanupSchema,
]);
export type ProjectWorktreeCleanup = typeof ProjectWorktreeCleanupSchema.Type;

export const resolveWorktreeCleanup = (
	globalRules: WorktreeCleanup,
	override: ProjectWorktreeCleanup | undefined,
): WorktreeCleanup | "off" => override ?? globalRules;

export const DEFAULT_WORKTREE_CLEANUP: WorktreeCleanup = {
	onSettle: "nothing-missing",
	onDelete: false,
	settledAfterDays: null,
	keepWhen: "uncommitted-changes",
};

const WorktreeCleanupEntrySchema = Schema.Struct({
	projectSlug: Schema.String,
	sessionId: Schema.String,
	path: Schema.String,
	reason: Schema.String,
});
export type WorktreeCleanupEntry = typeof WorktreeCleanupEntrySchema.Type;

export const WorktreeCleanupReportSchema = Schema.Struct({
	removed: Schema.Array(WorktreeCleanupEntrySchema),
	kept: Schema.Array(WorktreeCleanupEntrySchema),
	failed: Schema.Array(WorktreeCleanupEntrySchema),
});
export type WorktreeCleanupReport = typeof WorktreeCleanupReportSchema.Type;

export class WorktreeBranchRenameError extends Schema.TaggedError<WorktreeBranchRenameError>()(
	"WorktreeBranchRenameError",
	{
		folder: Schema.String,
		reason: Schema.Literals([
			"not-owned",
			"invalid-name",
			"already-exists",
			"worktree-missing",
			"head-mismatch",
			"git-failed",
		]),
		message: Schema.String,
	},
) {}

export class WorktreeCreationError extends Schema.TaggedError<WorktreeCreationError>()(
	"WorktreeCreationError",
	{
		reason: Schema.Literals([
			"branch-exists",
			"invalid-branch",
			"detached-head",
			"target-exists",
			"git-failed",
			"unsupported-project",
			"branch-in-use",
		]),
		path: Schema.String,
		message: Schema.String,
		/** With `branch-in-use`: the branch another checkout holds at `path`. */
		branch: Schema.optionalKey(Schema.String),
	},
) {}

export class WorktreeRecoveryError extends Schema.TaggedError<WorktreeRecoveryError>()(
	"WorktreeRecoveryError",
	{
		reason: Schema.Literals([
			"branch-missing",
			"branch-unknown",
			"branch-in-use",
			"target-exists",
			"git-failed",
			"not-owned",
		]),
		path: Schema.String,
		message: Schema.String,
	},
) {}
