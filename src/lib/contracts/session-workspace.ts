import { Schema } from "effect";

export const WorkspaceMoveCauseSchema = Schema.Literals([
	"launch",
	"agent",
	"user",
	"missing",
]);
export type WorkspaceMoveCause = typeof WorkspaceMoveCauseSchema.Type;

export const SessionWorkspaceSchema = Schema.Struct({
	cause: WorkspaceMoveCauseSchema,
	worktrees: Schema.Record(Schema.String, Schema.String),
	origin: Schema.Literals(["existing", "conduit"]),
});
export type SessionWorkspace = typeof SessionWorkspaceSchema.Type;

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
