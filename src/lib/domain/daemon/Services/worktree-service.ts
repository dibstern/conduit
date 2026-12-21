import { Context, type Effect, type Stream } from "effect";
import type {
	LaunchStepId,
	SessionWorktreeOwnership,
	WorktreeIntent,
} from "../../../contracts/session-workspace.js";
import type {
	WorktreeBranchRenameError,
	WorktreeCleanup,
	WorktreeCreationError,
	WorktreeRecoveryError,
} from "../../../contracts/worktree.js";
import type { LaunchStepUpdate } from "../../../session/session-launch-steps.js";

export interface WorktreeFolder {
	readonly path: string;
	readonly projectSlug: string;
	readonly sessionId: string;
}

export interface CreatedWorktrees {
	readonly branchName: string;
	readonly worktrees: Readonly<Record<string, string>>;
	/** Checkout roots and original refs, retained by the canonical launch event. */
	readonly ownership: readonly SessionWorktreeOwnership[];
	/** The plan these were made from; `rollback` undoes by it. */
	readonly intent: WorktreeIntent;
}

export type LaunchStepReport = (
	step: LaunchStepId,
	update: LaunchStepUpdate,
) => Effect.Effect<void>;

export interface WorktreeSetupResult {
	readonly _tag: "finished";
	readonly status: "succeeded" | "failed" | "timed_out";
	readonly exitCode?: number;
	readonly message?: string;
}

export type WorktreeSetupUpdate =
	| { readonly _tag: "output"; readonly output: string }
	| WorktreeSetupResult;

export interface WorktreeService {
	/** Serialize cleanup with terminal creation, including from other projects. */
	readonly withCheckoutUse: <A, E, R>(
		effect: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E, R>;
	/** Validate all owned checkouts before renaming; restore refs on a Git failure. */
	readonly renameBranch: (
		ownership: readonly SessionWorktreeOwnership[],
		newName: string,
	) => Effect.Effect<void, WorktreeBranchRenameError>;
	/** Own the setup process group until completion or stream interruption. */
	readonly runSetup: (
		effectiveWorkingDirectory: string,
		script: string,
		env: Readonly<Record<string, string | undefined>>,
	) => Stream.Stream<WorktreeSetupUpdate>;
	/** Read-only proof for historical launch events that predate ownership metadata. */
	readonly legacyOwnership: (
		folder: WorktreeFolder,
		directory: string,
	) => Effect.Effect<
		SessionWorktreeOwnership | undefined,
		WorktreeRecoveryError
	>;
	/** Read local Git state for the exact launch-owned checkout; no fetch or prune. */
	readonly inspectRemoval: (
		folder: WorktreeFolder,
		owned: SessionWorktreeOwnership,
	) => Effect.Effect<readonly string[], WorktreeRecoveryError>;
	/** Recheck dirtiness and remove without force; guarded branch deletion follows removal. */
	readonly remove: <R = never>(
		folder: WorktreeFolder,
		owned: SessionWorktreeOwnership,
		inUse?: Effect.Effect<boolean, WorktreeRecoveryError, R>,
	) => Effect.Effect<void, WorktreeRecoveryError, R>;
	/** Inspect checkout ownership and local files without changing its refs. */
	readonly inspectCheckoutCleanup: (
		folder: WorktreeFolder,
		owned: SessionWorktreeOwnership,
		keepWhen: WorktreeCleanup["keepWhen"],
	) => Effect.Effect<
		{ readonly head?: string; readonly keepReason?: string },
		WorktreeRecoveryError
	>;
	/** Remove only the checkout. A returned reason means it was kept. Never delete its branch. */
	readonly removeCheckout: <E, R>(
		folder: WorktreeFolder,
		owned: SessionWorktreeOwnership,
		keepWhen: WorktreeCleanup["keepWhen"],
		head: string,
		changed: Effect.Effect<boolean, E, R>,
	) => Effect.Effect<string | undefined, WorktreeRecoveryError | E, R>;
	/** Reads only: names the branch and paths `create` would claim, skipping any path already on disk. Fails as `create` does on bases and branch names. */
	readonly plan: (
		folders: readonly WorktreeFolder[],
		baseBranches?: Readonly<Record<string, string>>,
		branchName?: string,
		report?: LaunchStepReport,
		fromOrigin?: boolean,
		/** The session's earlier checkouts: their paths are skipped, and a surviving branch is checked out again. */
		claims?: readonly SessionWorktreeOwnership[],
	) => Effect.Effect<WorktreeIntent, WorktreeCreationError>;
	/** Writes a planned launch's branches and checkouts. Failure undoes the intent. */
	readonly materialize: (
		intent: WorktreeIntent,
		report?: LaunchStepReport,
	) => Effect.Effect<CreatedWorktrees, WorktreeCreationError>;
	/**
	 * Removes whatever part of `intent` exists, from the intent alone, so it may run again
	 * or after a restart. A branch is deleted only while its newest reflog entry is the creation marker.
	 */
	readonly undo: (
		intent: WorktreeIntent,
	) => Effect.Effect<void, WorktreeCreationError>;
	/** One branch in every git folder; optional bases name local branches. Non-git folders stay in place. Failure rolls back all ownership. */
	readonly create: (
		folders: readonly WorktreeFolder[],
		baseBranches?: Readonly<Record<string, string>>,
		branchName?: string,
		/** Each step's progress, aggregated across folders, for a launch the browser watches. */
		report?: LaunchStepReport,
		/** Start from each base branch's fetched upstream commit instead of the local one. */
		fromOrigin?: boolean,
	) => Effect.Effect<CreatedWorktrees, WorktreeCreationError>;
	/** Undo an uncommitted launch by its intent, as `undo` does; this is not the session deletion policy. */
	readonly rollback: (
		created: CreatedWorktrees,
	) => Effect.Effect<void, WorktreeCreationError>;
	/** Keeps a note of a launch until `settle`, so a restart in between can undo it (82tn.54). */
	readonly hold: (
		created: CreatedWorktrees,
	) => Effect.Effect<void, WorktreeCreationError>;
	readonly settle: (
		created: CreatedWorktrees,
	) => Effect.Effect<void, WorktreeCreationError>;
	/** At startup: rolls back each held launch no session `owns`, then forgets them all. */
	readonly recoverHeld: <E, R>(
		owns: (
			created: Pick<CreatedWorktrees, "worktrees">,
		) => Effect.Effect<boolean, E, R>,
	) => Effect.Effect<void, never, R>;
}

export class WorktreeServiceTag extends Context.Service<
	WorktreeServiceTag,
	WorktreeService
>()("WorktreeService") {}
