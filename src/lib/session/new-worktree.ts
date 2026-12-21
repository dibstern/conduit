import { Schema } from "effect";
import {
	type NewWorktree,
	type NewWorktreeFailure,
	NewWorktreeSchema,
	type SessionWorkspace,
	SessionWorkspaceSchema,
} from "../contracts/session-workspace.js";
import type {
	CanonicalEventType,
	SessionWorkspaceChangedPayload,
	StoredEvent,
} from "../contracts/stored-event.js";

/**
 * A closed session's New worktree. A Worktree Closure opens it; a request makes it pending
 * until the session is idle; the attempt's reservation makes it creating; the attempt ends
 * failed, or with the move that gives the closed folders their new worktree.
 */
export type NewWorktreeFact =
	| { readonly kind: "closed"; readonly folders: readonly string[] }
	| { readonly kind: "requested" }
	| { readonly kind: "reserved" }
	| { readonly kind: "failed"; readonly reason: NewWorktreeFailure }
	| {
			readonly kind: "moved";
			readonly folders: readonly string[];
			readonly newWorktree: boolean;
	  };

export const NEW_WORKTREE_EVENTS = new Set<CanonicalEventType>([
	"session.workspace_changed",
	"session.new_worktree_requested",
	"session.workspace_reserved",
	"session.new_worktree_failed",
]);

export const decodeNewWorktree = Schema.decodeUnknownSync(
	Schema.fromJsonString(NewWorktreeSchema),
);
const decodeWorkspace = Schema.decodeUnknownSync(
	Schema.fromJsonString(SessionWorkspaceSchema),
);

const ADMITTED_FROM = {
	requested: ["open", "failed"],
	reserved: ["pending"],
	failed: ["pending", "creating"],
	// The attempt's own move; any other move applies whatever the state.
	moved: ["creating"],
} as const satisfies Record<string, readonly NewWorktree["state"][]>;

/** Whether Session Workspace may append the fact's event to a session whose New worktree is `state`. */
export const admits = (
	state: NewWorktree | null,
	kind: keyof typeof ADMITTED_FROM,
): state is NewWorktree =>
	state !== null &&
	(ADMITTED_FROM[kind] as readonly string[]).includes(state.state);

export function evolve(
	state: NewWorktree | null,
	fact: NewWorktreeFact,
): NewWorktree | null {
	switch (fact.kind) {
		case "closed":
			return close(state, fact.folders);
		case "moved":
			return move(state, fact);
		default:
			return advance(state, fact);
	}
}

/** A closure adds its folders; one that closes none changes nothing. */
function close(
	state: NewWorktree | null,
	folders: readonly string[],
): NewWorktree | null {
	if (folders.length === 0) return state;
	return state === null
		? { state: "open", folders: [...new Set(folders)] }
		: { ...state, folders: [...new Set([...state.folders, ...folders])] };
}

/** A move takes its folders out; the attempt's own move leaves the rest open for another. */
function move(
	state: NewWorktree | null,
	fact: Extract<NewWorktreeFact, { kind: "moved" }>,
): NewWorktree | null {
	if (state === null) return null;
	const folders = state.folders.filter(
		(folder) => !fact.folders.includes(folder),
	);
	if (folders.length === 0) return null;
	if (fact.newWorktree) return { state: "open", folders };
	return folders.length === state.folders.length
		? state
		: { ...state, folders };
}

const ADVANCES_TO = {
	requested: "pending",
	reserved: "creating",
	failed: "failed",
} as const;

/** A request, reservation or failure moves an admitting state on; any other state stays. */
function advance(
	state: NewWorktree | null,
	fact: Extract<NewWorktreeFact, { kind: keyof typeof ADVANCES_TO }>,
): NewWorktree | null {
	if (!admits(state, fact.kind)) return state;
	return {
		state: ADVANCES_TO[fact.kind],
		folders: state.folders,
		...(fact.kind === "failed" ? { reason: fact.reason } : {}),
	};
}

/** The `sessions.new_worktree` column after `event`, folded from the session's columns before it. */
export function projectNewWorktree(
	columns: {
		readonly new_worktree: string | null;
		readonly workspace: string | null;
	},
	event: StoredEvent,
): string | null {
	const fact = newWorktreeFact(
		event,
		columns.workspace === null ? null : decodeWorkspace(columns.workspace),
	);
	if (fact === undefined) return columns.new_worktree;
	const next = evolve(
		columns.new_worktree === null
			? null
			: decodeNewWorktree(columns.new_worktree),
		fact,
	);
	return next === null ? null : JSON.stringify(next);
}

/** The fact `event` records, read against the session's workspace before it. */
function newWorktreeFact(
	event: StoredEvent,
	workspace: SessionWorkspace | null,
): NewWorktreeFact | undefined {
	switch (event.type) {
		case "session.new_worktree_requested":
			return { kind: "requested" };
		case "session.workspace_reserved":
			return event.data.intent.kind === "new-worktree"
				? { kind: "reserved" }
				: undefined;
		case "session.new_worktree_failed":
			return { kind: "failed", reason: event.data.reason };
		case "session.workspace_changed":
			return workspaceFact(event.data, workspace);
		default:
			return undefined;
	}
}

/** A missing worktree closes the folders it leaves unmapped; a rename is no fact; any other change moves its folders. */
function workspaceFact(
	{ cause, worktrees }: SessionWorkspaceChangedPayload,
	workspace: SessionWorkspace | null,
): NewWorktreeFact | undefined {
	const mapped = Object.keys(worktrees);
	if (cause === "branch-rename") return undefined;
	if (cause === "missing")
		return {
			kind: "closed",
			folders: Object.keys(workspace?.worktrees ?? {}).filter(
				(folder) => !mapped.includes(folder),
			),
		};
	return {
		kind: "moved",
		folders: mapped,
		newWorktree: cause === "new-worktree",
	};
}
