import { Schema } from "effect";

export const WorkspaceMoveCauseSchema = Schema.Literals([
	"launch",
	"agent",
	"user",
	"missing",
	"new-worktree",
]);
export type WorkspaceMoveCause = typeof WorkspaceMoveCauseSchema.Type;

export const SessionWorkspaceSchema = Schema.Struct({
	cause: WorkspaceMoveCauseSchema,
	worktrees: Schema.Record(Schema.String, Schema.String),
	origin: Schema.Literals(["existing", "conduit"]),
});
export type SessionWorkspace = typeof SessionWorkspaceSchema.Type;

/**
 * A transcript divider: a Worktree Closure with the project folders it moved to the main
 * folder, or the move into the New worktree created after one.
 */
export const WorktreeMarkerSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("closed"),
		at: Schema.Number,
		folders: Schema.Array(Schema.String),
	}),
	Schema.Struct({
		kind: Schema.Literal("new-worktree"),
		at: Schema.Number,
		branch: Schema.String,
	}),
]);
export type WorktreeMarker = typeof WorktreeMarkerSchema.Type;

/** Why a New worktree attempt failed. */
export const NewWorktreeFailureSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("branch-in-use"),
		branch: Schema.String,
		path: Schema.String,
	}),
	Schema.Struct({ kind: Schema.Literal("git-failed"), message: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("restarted") }),
]);
export type NewWorktreeFailure = typeof NewWorktreeFailureSchema.Type;

/** A closed session's New worktree: the closed folders and where their next worktree stands. */
export const NewWorktreeSchema = Schema.Struct({
	state: Schema.Literals(["open", "pending", "creating", "failed"]),
	folders: Schema.Array(Schema.String),
	reason: Schema.optionalKey(NewWorktreeFailureSchema),
});
export type NewWorktree = typeof NewWorktreeSchema.Type;

/** Claude's native workspace and the latest unconfirmed user intent. */
export const ClaudeWorktreeStateSchema = Schema.Struct({
	entered: Schema.Boolean,
	observed: Schema.optional(Schema.String),
	pending: Schema.optional(
		Schema.Struct({
			sequence: Schema.Number,
			path: Schema.String,
			needsDirective: Schema.Boolean,
			directiveSent: Schema.Boolean,
			turnEnded: Schema.Boolean,
		}),
	),
});
export type ClaudeWorktreeState = typeof ClaudeWorktreeStateSchema.Type;

export const WorktreeInfoSchema = Schema.Struct({
	path: Schema.String,
	branch: Schema.optional(Schema.String),
	main: Schema.Boolean,
});
export type WorktreeInfo = typeof WorktreeInfoSchema.Type;

/** Launch ownership with the latest Conduit branch name. `head` stays the launch base. */
export const SessionWorktreeOwnershipSchema = Schema.Struct({
	folder: Schema.String,
	path: Schema.String,
	branchName: Schema.String,
	head: Schema.String,
	/** Epoch ms the launch request began; absent on launches recorded before it. */
	startedAt: Schema.optionalKey(Schema.Number),
});
export type SessionWorktreeOwnership =
	typeof SessionWorktreeOwnershipSchema.Type;

/** Minimal operational evidence retained after the session's history is reclaimed. */
export const SessionWorktreeOwnershipSnapshotSchema = Schema.Union([
	Schema.Struct({
		_tag: Schema.Literal("Owned"),
		ownership: Schema.Array(SessionWorktreeOwnershipSchema),
		discoveryPaths: Schema.Array(Schema.String),
	}),
	Schema.Struct({
		_tag: Schema.Literal("Legacy"),
		worktrees: Schema.Record(Schema.String, Schema.String),
		discoveryPaths: Schema.Array(Schema.String),
	}),
	Schema.Struct({
		_tag: Schema.Literal("Conflict"),
		reason: Schema.Literals(["launch", "branch-rename", "malformed"]),
		discoveryPaths: Schema.Array(Schema.String),
	}),
]);
export type SessionWorktreeOwnershipSnapshot =
	typeof SessionWorktreeOwnershipSnapshotSchema.Type;

/** How a session's workspace was launched; Session Launch owns `local` today. */
export const SessionLaunchKindSchema = Schema.Literals([
	"local",
	"existing",
	"new-worktree",
	"scratch",
]);
export type SessionLaunchKind = typeof SessionLaunchKindSchema.Type;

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

/** One Git step of a preparing launch, as its session row's overlay carries it. */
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
 * The session.created metadata source of a launch that predates session.created's `launch`
 * (cjak5.4). The projector derives those launches' columns from it.
 */
export const LAUNCHED_SOURCE = "conduit.launch";

/**
 * A checkout's branch: one the intent creates, which only its creation marker lets an undo
 * delete, or one that already exists, which no undo deletes.
 */
export const BranchPlanSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("create"),
		name: Schema.String,
		creationMarker: Schema.String,
	}),
	Schema.Struct({ kind: Schema.Literal("reuse"), name: Schema.String }),
]);
export type BranchPlan = typeof BranchPlanSchema.Type;

/** One repository's checkout in a planned launch. */
export const PlannedCheckoutSchema = Schema.Struct({
	/** The real path of the first project folder in this repository; Git runs here. */
	folder: Schema.String,
	/** The owned directory the checkout goes in. */
	path: Schema.String,
	/** The local branch the checkout starts from. */
	base: Schema.String,
	/** `base`'s local commit when planned; with `fromOrigin`, its fetched upstream replaces it. */
	head: Schema.String,
	/** Absent, as every launch plans it: create the intent's `branchName` with its `creationMarker`. */
	branch: Schema.optionalKey(BranchPlanSchema),
});
export type PlannedCheckout = typeof PlannedCheckoutSchema.Type;

/** Everything a worktree launch will claim, known before Git writes anything. Plain data. */
export const WorktreeIntentSchema = Schema.Struct({
	branchName: Schema.String,
	/** The branch's first reflog message. It proves, even after a restart, that this launch made the branch. */
	creationMarker: Schema.String,
	fromOrigin: Schema.Boolean,
	/** Each requested Git folder's path in its new checkout. */
	worktrees: Schema.Record(Schema.String, Schema.String),
	checkouts: Schema.Array(PlannedCheckoutSchema),
});
export type WorktreeIntent = typeof WorktreeIntentSchema.Type;

export const WorkspaceIntentSchema = Schema.Union([
	/** The session runs in the project folder itself. */
	Schema.Struct({ kind: Schema.Literal("local") }),
	/** The session runs in a folder that already exists. */
	Schema.Struct({ kind: Schema.Literal("existing"), directory: Schema.String }),
	/** A No-project session runs in a new folder of its own. */
	Schema.Struct({ kind: Schema.Literal("scratch"), directory: Schema.String }),
	/** The session runs in the project folder's new checkout, on its planned branch in every Git project folder. */
	Schema.Struct({
		kind: Schema.Literal("new-worktree"),
		directory: Schema.String,
		worktree: WorktreeIntentSchema,
	}),
]);
export type WorkspaceIntent = typeof WorkspaceIntentSchema.Type;

export const SessionWorktreeInspectionSchema = Schema.Struct({
	folder: Schema.String,
	path: Schema.String,
	reasons: Schema.Array(Schema.String),
	inUse: Schema.Boolean,
});
export type SessionWorktreeInspection =
	typeof SessionWorktreeInspectionSchema.Type;

export class WorkspaceMoveError extends Schema.TaggedError<WorkspaceMoveError>()(
	"WorkspaceMoveError",
	{
		path: Schema.String,
		reason: Schema.Literals([
			"missing",
			"not-a-worktree",
			"other-repository",
			"unsupported-provider",
		]),
	},
) {
	get message(): string {
		return {
			missing: "That worktree no longer exists.",
			"not-a-worktree": "That folder is not a git worktree.",
			"other-repository": "That worktree belongs to another repository.",
			"unsupported-provider": "This provider does not support worktrees.",
		}[this.reason];
	}
}
