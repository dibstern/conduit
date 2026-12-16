/**
 * Workspace Preparation: the folder a new session runs in, prepared in three
 * steps by one of four adapters (Local, Existing, Scratch, New worktree).
 * Each adapter's `reserve` only reads: its intent is plain data naming everything
 * the launch will claim. `materialize` writes the intent. `undo` removes whatever
 * part of it exists, from the intent alone, and may run again.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Cause, Effect } from "effect";
import type { SessionWorktreeOwnership } from "../../../contracts/session-workspace.js";
import type { WorktreeCreationError } from "../../../contracts/worktree.js";
import {
	type LaunchStepReport,
	type WorktreeIntent,
	WorktreeServiceTag,
} from "./worktree-service.js";

export type WorkspaceIntent =
	/** The session runs in the project folder itself. */
	| { readonly kind: "local" }
	/** The session runs in a folder that already exists. */
	| { readonly kind: "existing"; readonly directory: string }
	/** A No-project session runs in a new folder of its own. */
	| { readonly kind: "scratch"; readonly directory: string }
	/** The session runs in the project folder's new checkout, on a new branch in every Git project folder. */
	| {
			readonly kind: "new-worktree";
			readonly directory: string;
			readonly worktree: WorktreeIntent;
	  };

export const reserveLocal = () =>
	Effect.succeed<WorkspaceIntent & { readonly kind: "local" }>({
		kind: "local",
	});

export const reserveExisting = (directory: string) =>
	Effect.succeed<WorkspaceIntent & { readonly kind: "existing" }>({
		kind: "existing",
		directory,
	});

export const reserveScratch = (projectDir: string, sessionId: string) =>
	Effect.succeed<WorkspaceIntent & { readonly kind: "scratch" }>({
		kind: "scratch",
		directory: join(projectDir, sessionId),
	});

/** `folders` lists the project folder first; `base` names its local start branch. */
export const reserveNewWorktree = (
	plan: {
		readonly projectSlug: string;
		readonly sessionId: string;
		readonly folders: readonly string[];
		readonly base?: string | undefined;
		readonly fromOrigin?: boolean | undefined;
	},
	report?: LaunchStepReport,
) =>
	Effect.gen(function* () {
		const worktrees = yield* WorktreeServiceTag;
		const [projectDir = ""] = plan.folders;
		const worktree = yield* worktrees.plan(
			plan.folders.map((path) => ({
				path,
				projectSlug: plan.projectSlug,
				sessionId: plan.sessionId,
			})),
			plan.base === undefined ? undefined : { [projectDir]: plan.base },
			undefined,
			report,
			plan.fromOrigin,
		);
		return {
			kind: "new-worktree",
			directory: worktree.worktrees[projectDir] ?? projectDir,
			worktree,
		} satisfies WorkspaceIntent;
	});

/** Writes the intent; returns the checkouts the session will own. */
export const materialize = (
	intent: WorkspaceIntent,
	report?: LaunchStepReport,
): Effect.Effect<
	readonly SessionWorktreeOwnership[],
	WorktreeCreationError | Cause.UnknownError,
	WorktreeServiceTag
> => {
	switch (intent.kind) {
		case "local":
		case "existing":
			return Effect.succeed([]);
		case "scratch":
			// Not recursive: an existing folder is never shared.
			return Effect.try(() => mkdirSync(intent.directory)).pipe(Effect.as([]));
		case "new-worktree":
			return Effect.flatMap(WorktreeServiceTag, (worktrees) =>
				worktrees.materialize(intent.worktree, report),
			).pipe(Effect.map((created) => created.ownership));
	}
};

export const undo = (
	intent: WorkspaceIntent,
): Effect.Effect<void, WorktreeCreationError, WorktreeServiceTag> => {
	switch (intent.kind) {
		case "local":
		case "existing":
			return Effect.void;
		case "scratch":
			return Effect.sync(() =>
				rmSync(intent.directory, { recursive: true, force: true }),
			);
		case "new-worktree":
			return Effect.flatMap(WorktreeServiceTag, (worktrees) =>
				worktrees.undo(intent.worktree),
			);
	}
};
