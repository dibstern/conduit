// Launch recovery: a launch still preparing when the daemon starts or stops will never become
// ready, so it ends as a failed one does and its draft is handed back. Session Workspace's own
// recovery undoes its folder; the two run in either order.

import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { PersistenceStore } from "../../../persistence/effect/live.js";
import { endLaunch } from "../../project-services/Services/session-launch.js";
import { OwnerScopes } from "../Services/owner-scopes.js";
import { ProjectServices } from "../Services/project-services.js";

const RESTARTED = "Conduit restarted while preparing this session";

/**
 * Ends every preparing launch, in every project, before the servers start and again once they
 * stop. Each session's owner closes first, so a live preparation stops before its ending runs.
 */
export const LaunchRecoveryLive = Layer.effectDiscard(
	Effect.gen(function* () {
		const store = yield* PersistenceStore;
		const projects = yield* ProjectServices;
		const owners = yield* OwnerScopes;
		const endAll = Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient;
			const preparing = yield* sql<{ id: string; project_id: string }>`
				SELECT id, project_id FROM sessions
				WHERE launch_started_at IS NOT NULL AND launch_ready_at IS NULL`;
			yield* Effect.forEach(
				preparing,
				({ id, project_id }) =>
					owners.close({ kind: "session", sessionId: id }, "detach").pipe(
						Effect.ignore,
						Effect.andThen(projects.forProject(project_id)),
						Effect.flatMap((project) =>
							Effect.provide(endLaunch(id, RESTARTED), project),
						),
						Effect.catchCause((cause) =>
							Effect.logWarning(`Launch ${id} could not end`, cause),
						),
					),
				{ discard: true },
			);
		}).pipe(
			Effect.provide(store),
			Effect.catch((cause) =>
				Effect.logError("Preparing launches could not be read", cause),
			),
		);
		yield* endAll;
		yield* Effect.addFinalizer(() => endAll);
	}),
);
