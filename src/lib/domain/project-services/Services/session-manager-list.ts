import { type Context, Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
	type ReadQueryEffect,
	ReadQueryEffectTag,
} from "../../../persistence/effect/read-query-effect.js";
import { AccountDirectory } from "../../daemon/Services/account-directory.js";
import {
	type SessionActivity,
	SessionActivityTag,
} from "../../daemon/Services/session-activity.js";
import {
	makeSessionRows,
	type SessionRowsScope,
} from "../../daemon/Services/session-rows.js";
import { SessionManagerError } from "./session-manager-error.js";
import type {
	ListSessionsOptions,
	SessionManagerService,
} from "./session-manager-service.js";

/** List the project's sessions from the store. */
export const listSessions = (
	projectSlug: string,
	options: ListSessionsOptions | undefined,
	scope: SessionRowsScope,
) =>
	Effect.gen(function* () {
		const rows = yield* makeSessionRows(scope);
		return yield* rows
			.list({
				...(options?.roots !== undefined ? { roots: options.roots } : {}),
				...(options?.limit !== undefined ? { limit: options.limit } : {}),
			})
			.pipe(
				Effect.mapError(
					(cause) =>
						new SessionManagerError({ operation: "listSessions", cause }),
				),
			);
	}).pipe(
		Effect.annotateLogs({ operation: "listSessions", projectSlug }),
		Effect.withSpan("session.listSessions"),
	);

/** Whether this project has the requested session. */
export const sessionExists = (sessionId: string) =>
	Effect.gen(function* () {
		const readQuery = yield* ReadQueryEffectTag;
		const session = yield* readQuery
			.getSession(sessionId)
			.pipe(
				Effect.mapError(
					(cause) =>
						new SessionManagerError({ operation: "sessionExists", cause }),
				),
			);
		return session !== undefined;
	}).pipe(
		Effect.annotateLogs({ operation: "sessionExists", sessionId }),
		Effect.withSpan("session.sessionExists"),
	);

export const makeSessionListOperations = ({
	readQuery,
	sql,
	accounts,
	activity,
	projectFolders,
	projectSlug,
}: {
	readQuery: ReadQueryEffect;
	sql: SqlClient.SqlClient;
	accounts: Context.Service.Shape<typeof AccountDirectory>;
	activity: SessionActivity;
	projectFolders: readonly [string, ...string[]];
	projectSlug: string;
}) => {
	const serviceListSessions = (options?: ListSessionsOptions) =>
		listSessions(projectSlug, options, {
			slug: projectSlug,
			folders: projectFolders,
		}).pipe(
			Effect.provideService(SqlClient.SqlClient, sql),
			Effect.provideService(AccountDirectory, accounts),
			Effect.provideService(ReadQueryEffectTag, readQuery),
			Effect.provideService(SessionActivityTag, activity),
		);
	/** Child-to-parent edges, read from the session rows at call time. */
	const getSessionParentMap: SessionManagerService["getSessionParentMap"] = (
		options,
	) =>
		readQuery.getSessionLineage({ projectIds: [projectSlug] }).pipe(
			Effect.map(
				(rows) =>
					new Map(
						rows.flatMap((row) =>
							options?.activityOnly && row.side_thread === 1
								? []
								: [[row.id, row.parent_id] as const],
						),
					),
			),
			Effect.mapError(
				(cause) =>
					new SessionManagerError({ operation: "getSessionParentMap", cause }),
			),
			Effect.withSpan("session.getSessionParentMap"),
		);
	return { serviceListSessions, getSessionParentMap };
};
