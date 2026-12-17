import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Effect, HashMap, Option, Ref, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
	type SessionWorkspace,
	SessionWorkspaceSchema,
} from "../../contracts/session-workspace.js";
import {
	type WorkspaceMissing,
	WorkspaceMissingSchema,
} from "../../contracts/worktree.js";
import { ProjectRegistryTag } from "../../domain/daemon/Services/project-registry-service.js";
import { labelProjectFolders } from "../../project-folders.js";
import {
	type EffectiveFolder,
	sessionFolders,
	workspacePlacement,
} from "../../session/session-workspace.js";
import {
	type CanonicalDirectory,
	type WorkspaceDirectories,
	workspaceDirectories,
} from "../../session/workspace-directories.js";
import {
	type ProjectInfo,
	type SessionGit,
	SessionGitSchema,
} from "../../shared-types.js";
import { readSessionWorktreeOwnershipSnapshot } from "./session-worktree-ownership.js";

export {
	type CanonicalDirectory,
	canonicalDirectory,
} from "../../session/workspace-directories.js";

const decodeGit = Schema.decodeUnknownOption(
	Schema.fromJsonString(SessionGitSchema),
);
const decodeMissing = Schema.decodeUnknownOption(
	Schema.fromJsonString(WorkspaceMissingSchema),
);

const readPublications = (
	directories: readonly string[],
	workspace: SessionWorkspace | undefined,
	identities: WorkspaceDirectories["Service"],
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const keys = [
			...new Set(
				directories.flatMap((directory) => [
					resolve(directory),
					identities.workspaceDirectory(directory, workspace),
				]),
			),
		];
		const rows = yield* sql<{
			directory: string;
			git: string | null;
			workspace_missing: string | null;
			version: number;
		}>`SELECT directory, git, workspace_missing, version FROM session_git_published
			WHERE directory IN ${sql.in(keys)}`;
		return new Map(
			rows
				.map((row) => ({
					row,
					directory: identities.publicationDirectory(row.directory),
				}))
				.sort(
					(left, right) =>
						Number(left.row.directory === left.directory) -
						Number(right.row.directory === right.directory),
				)
				.map(
					({ row, directory }) =>
						[
							directory,
							{
								git:
									row.git === null
										? undefined
										: Option.getOrUndefined(decodeGit(row.git)),
								workspaceMissing:
									row.workspace_missing === null
										? undefined
										: Option.getOrUndefined(
												decodeMissing(row.workspace_missing),
											),
							},
						] as const,
				),
		);
	});

const decodeWorkspace = Schema.decodeUnknownOption(
	Schema.fromJsonString(SessionWorkspaceSchema),
);

type Publication = {
	git: SessionGit | undefined;
	workspaceMissing: WorkspaceMissing | undefined;
};

/** The folders of the session's project, when the daemon's registry holds it. */
const registeredFolders = (projectId: string) =>
	Effect.gen(function* () {
		const registry = yield* Effect.serviceOption(ProjectRegistryTag);
		if (Option.isNone(registry)) return undefined;
		const project = HashMap.get(yield* Ref.get(registry.value), projectId);
		return Option.isSome(project) ? project.value.project.folders : undefined;
	});

/** A Conduit launch's recorded ownership keeps its checkouts' own publication identities. */
const rememberOwnedCheckouts = (
	projectId: string,
	sessionId: string,
	workspace: SessionWorkspace | undefined,
	identities: WorkspaceDirectories["Service"],
) =>
	Effect.gen(function* () {
		if (workspace?.origin !== "conduit") return;
		const ownership = yield* readSessionWorktreeOwnershipSnapshot(
			projectId,
			sessionId,
		);
		if (ownership?._tag === "Owned")
			identities.rememberWorkspaceDirectories(workspace, ownership.ownership);
	});

/** Each folder's published git, and every shared folder even without one. */
const folderStatuses = (
	entries: readonly EffectiveFolder[],
	roots: readonly string[],
	publicationOf: (directory: string) => Publication | undefined,
) => {
	const labels = labelProjectFolders(roots);
	return entries.flatMap(({ root, directory, shared }, index) => {
		const git = publicationOf(directory)?.git;
		return git || shared
			? [
					{
						...git,
						root,
						label: labels[index]?.label ?? root,
						...(shared ? { shared } : {}),
					},
				]
			: [];
	});
};

/** The first missing folder's checkout, refused if any missing folder cannot be recreated. */
const workspaceMissingOf = (
	entries: readonly EffectiveFolder[],
	publicationOf: (directory: string) => Publication | undefined,
): WorkspaceMissing | undefined => {
	const missing = entries.flatMap(({ root, directory }) => {
		const state = publicationOf(directory)?.workspaceMissing;
		return state ? [{ folder: root, ...state }] : [];
	});
	const [first] = missing;
	if (!first) return undefined;
	const reason =
		missing.find((entry) => !entry.canRecreate)?.reason ?? first.reason;
	return {
		path: first.path,
		...(first.branch ? { branch: first.branch } : {}),
		canRecreate: missing.every((entry) => entry.canRecreate),
		...(reason ? { reason } : {}),
		...(entries.length > 1 ? { folders: missing } : {}),
	};
};

const sessionPublication = (
	sessionId: string,
	folders?: readonly [string, ...string[]],
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient;
		const [row] = yield* sql<{
			project_id: string;
			workspace: string | null;
			launch_started_at: number | null;
			launch_ready_at: number | null;
		}>`
			SELECT project_id, workspace, launch_started_at, launch_ready_at FROM sessions WHERE id = ${sessionId}`;
		if (!row) return undefined;
		const roots = folders ?? (yield* registeredFolders(row.project_id));
		if (!roots) return undefined;
		const workspace =
			row.workspace === null
				? undefined
				: Option.getOrUndefined(decodeWorkspace(row.workspace));
		const placed = sessionFolders(
			roots,
			workspacePlacement({ ...row, workspace }),
		);
		if (!placed) return undefined;
		const identities = yield* workspaceDirectories;
		yield* rememberOwnedCheckouts(
			row.project_id,
			sessionId,
			workspace,
			identities,
		);
		const { workspaceRoot, effectiveFolders, directories } = placed;
		const publications = yield* readPublications(
			directories,
			workspace,
			identities,
		);
		const publicationOf = (directory: string) =>
			publications.get(identities.workspaceDirectory(directory, workspace));
		const statuses = folderStatuses(effectiveFolders, roots, publicationOf);
		const git = publicationOf(workspaceRoot)?.git;
		return {
			git: git || statuses.length ? { ...git, folders: statuses } : undefined,
			workspaceMissing: workspaceMissingOf(effectiveFolders, publicationOf),
		};
	});

/** Read the committed publication in the caller's SQL snapshot. Never runs git. */
export const readPublishedSessionGit = (
	sessionId: string,
	folders?: readonly [string, ...string[]],
) =>
	sessionPublication(sessionId, folders).pipe(
		Effect.map((state): SessionGit | undefined => state?.git),
	);

export const readPublishedWorkspaceMissing = (
	sessionId: string,
	folders?: readonly [string, ...string[]],
) =>
	sessionPublication(sessionId, folders).pipe(
		Effect.map((state) => state?.workspaceMissing),
	);

/** Project rows have folder identities, rather than a session id. */
export const withPublishedProjectGit = <T extends ProjectInfo>(
	projects: readonly T[],
) =>
	Effect.gen(function* () {
		const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
		const identities = yield* workspaceDirectories;
		const publications = Option.isSome(sql)
			? yield* readPublications(
					projects.flatMap(({ folders }) => folders),
					undefined,
					identities,
				).pipe(Effect.provideService(SqlClient.SqlClient, sql.value))
			: new Map<CanonicalDirectory, Publication>();
		return projects.map((project) => {
			const labels = labelProjectFolders(project.folders);
			const folders = project.folders.flatMap((root, index) => {
				const git = publications.get(identities.canonicalDirectory(root))?.git;
				return git
					? [{ ...git, root, label: labels[index]?.label ?? root }]
					: [];
			});
			const primary = publications.get(
				identities.canonicalDirectory(project.folders[0]),
			)?.git;
			return {
				...project,
				missing: !existsSync(project.folders[0]),
				...(primary || folders.length ? { git: { ...primary, folders } } : {}),
			};
		});
	});
