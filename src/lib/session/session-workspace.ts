import { Schema } from "effect";
import {
	type SessionWorkspace,
	SessionWorkspaceSchema,
} from "../contracts/session-workspace.js";

/**
 * Where a session's folders are. `Unplaced` has no folders yet: the caller
 * holds no session row, or the session is preparing, so every folder answer
 * for it is absent rather than the main checkout. Session Workspace's folder
 * lookup waits for a preparing session's launch to record its placement.
 */
export type WorkspacePlacement =
	| { readonly _tag: "Unplaced" }
	| { readonly _tag: "Main" }
	| { readonly _tag: "Workspace"; readonly workspace: SessionWorkspace };

/** A placement whose folders exist. */
export type PlacedWorkspace = Extract<
	WorkspacePlacement,
	{ readonly _tag: "Main" | "Workspace" }
>;

type PlacedSession = {
	readonly workspace?: SessionWorkspace | null | undefined;
};

/** A session row's launch columns. */
type LaunchColumns = {
	readonly launch_started_at?: number | null;
	readonly launch_ready_at?: number | null;
};

/** One rule decides the phase: a launch that started and is not ready is preparing. */
export const isPreparing = (session: LaunchColumns): boolean =>
	session.launch_started_at != null && session.launch_ready_at == null;

/** Undefined until the session has folders; a new placement must say whether it has them. */
const placedWorkspace = (
	placement: WorkspacePlacement,
): PlacedWorkspace | undefined =>
	placement._tag === "Unplaced" ? undefined : placement;

/**
 * A session row with no recorded workspace is in its main folders. No row, or a
 * preparing one, has none yet. A caller that passes no launch columns vouches the
 * session is not preparing, so its answer always has folders.
 */
export function workspacePlacement(
	session: PlacedSession & { readonly launch_started_at?: never },
): PlacedWorkspace;
export function workspacePlacement(
	session: (PlacedSession & LaunchColumns) | undefined,
): WorkspacePlacement;
export function workspacePlacement(
	session: (PlacedSession & LaunchColumns) | undefined,
): WorkspacePlacement {
	if (session === undefined || isPreparing(session))
		return { _tag: "Unplaced" };
	return session.workspace
		? { _tag: "Workspace", workspace: session.workspace }
		: { _tag: "Main" };
}

export interface EffectiveFolder {
	readonly root: string;
	readonly directory: string;
	readonly shared?: true;
}

/** Project order and identity stay stable while each directory follows its workspace. */
export function effectiveSessionFolders(
	folders: readonly string[],
	placement: PlacedWorkspace,
): EffectiveFolder[];
export function effectiveSessionFolders(
	folders: readonly string[],
	placement: WorkspacePlacement,
): EffectiveFolder[] | undefined;
export function effectiveSessionFolders(
	folders: readonly string[],
	placement: WorkspacePlacement,
): EffectiveFolder[] | undefined {
	const placed = placedWorkspace(placement);
	if (!placed) return undefined;
	const workspace = placed._tag === "Workspace" ? placed.workspace : undefined;
	return folders.map((root) => ({
		root,
		directory: workspace?.worktrees[root] ?? root,
		...(workspace?.origin === "conduit" &&
		workspace.worktrees[root] === undefined
			? { shared: true as const }
			: {}),
	}));
}

/** Conduit launches keep the primary folder; existing moves can choose one other folder. */
export function effectiveWorkingDirectory(
	primary: string,
	placement: PlacedWorkspace,
): string;
export function effectiveWorkingDirectory(
	primary: string,
	placement: WorkspacePlacement,
): string | undefined;
export function effectiveWorkingDirectory(
	primary: string,
	placement: WorkspacePlacement,
): string | undefined {
	const placed = placedWorkspace(placement);
	if (!placed) return undefined;
	if (placed._tag === "Main") return primary;
	const { worktrees, origin } = placed.workspace;
	if (worktrees[primary]) return worktrees[primary];
	if (origin === "conduit") return primary;
	const paths = Object.values(worktrees);
	return paths.length === 1 ? (paths[0] ?? primary) : primary;
}

export interface SessionFolders {
	readonly workspaceRoot: string;
	readonly effectiveFolders: EffectiveFolder[];
	readonly directories: string[];
	readonly extraFolders: string[];
}

/** One folder answer shared by launches, Files and Git publications. */
export function sessionFolders(
	folders: readonly string[],
	placement: PlacedWorkspace,
): SessionFolders;
export function sessionFolders(
	folders: readonly string[],
	placement: WorkspacePlacement,
): SessionFolders | undefined;
export function sessionFolders(
	folders: readonly string[],
	placement: WorkspacePlacement,
): SessionFolders | undefined {
	const placed = placedWorkspace(placement);
	if (!placed) return undefined;
	const workspaceRoot = effectiveWorkingDirectory(folders[0] ?? "", placed);
	const effectiveFolders = effectiveSessionFolders(folders, placed);
	const directories = [
		...new Set([
			workspaceRoot,
			...effectiveFolders.map(({ directory }) => directory),
		]),
	];
	return {
		workspaceRoot,
		effectiveFolders,
		directories,
		extraFolders: directories.filter(
			(directory) => directory !== workspaceRoot,
		),
	};
}

/** Resolve a stored session row's workspace column without checking or changing it. */
export function storedWorkingDirectory(
	primary: string,
	workspace: string | null | undefined,
): string {
	return effectiveWorkingDirectory(
		primary,
		workspacePlacement({
			workspace:
				workspace == null
					? null
					: Schema.decodeUnknownSync(
							Schema.fromJsonString(SessionWorkspaceSchema),
						)(workspace),
		}),
	);
}
