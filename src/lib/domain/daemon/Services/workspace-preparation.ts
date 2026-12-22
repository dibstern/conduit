/**
 * Workspace Preparation: the folder a new session runs in, prepared in three
 * steps by one of four adapters (Local, Existing, Scratch, New worktree).
 * Each adapter's `reserve` only reads: its intent is plain data naming everything
 * the launch will claim. `materialize` writes the intent. `undo` removes whatever
 * part of it exists, from the intent alone, and may run again. Only Session
 * Workspace calls these.
 */
import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { type Cause, Effect } from "effect";
import type {
	SessionWorktreeOwnership,
	WorkspaceIntent,
} from "../../../contracts/session-workspace.js";
import type { WorktreeCreationError } from "../../../contracts/worktree.js";
import {
	type LaunchStepReport,
	WorktreeServiceTag,
} from "./worktree-service.js";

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
		/** The session's earlier checkouts, which New worktree retires or reopens. */
		readonly claims?: readonly SessionWorktreeOwnership[] | undefined;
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
			plan.claims,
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

const removeScratchFolder = (directory: string) =>
	Effect.try(() => {
		try {
			rmdirSync(directory);
		} catch (cause) {
			// Missing is done; anything inside is not this launch's to delete.
			const code = cause instanceof Error && "code" in cause && cause.code;
			if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(String(code)))
				throw cause;
		}
	});

export const undo = (
	intent: WorkspaceIntent,
): Effect.Effect<
	void,
	WorktreeCreationError | Cause.UnknownError,
	WorktreeServiceTag
> => {
	switch (intent.kind) {
		case "local":
		case "existing":
			return Effect.void;
		case "scratch":
			return removeScratchFolder(intent.directory);
		case "new-worktree":
			return Effect.flatMap(WorktreeServiceTag, (worktrees) =>
				worktrees.undo(intent.worktree),
			);
	}
};
