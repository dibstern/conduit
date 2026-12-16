import { Effect } from "effect";
import type { SqlClient } from "effect/sql";

/**
 * Which provider instance a session runs on. The provider projector owns the
 * fact (`session.created`, `session.provider_changed` into `session_providers`);
 * this only reads it, so a switch or delete is visible the moment it projects.
 */
export interface ProviderSessionBindingReadModel {
	getProviderForSession(sessionId: string): Effect.Effect<string | undefined>;
}

/** A model with no sessions: the engine's default when none is injected. */
export const noProviderSessionBindings: ProviderSessionBindingReadModel = {
	getProviderForSession: () => Effect.succeed(undefined),
};

export class SqliteProviderSessionBindingReadModel
	implements ProviderSessionBindingReadModel
{
	constructor(private readonly sql: SqlClient.SqlClient) {}

	getProviderForSession(sessionId: string): Effect.Effect<string | undefined> {
		return this.sql<{ readonly provider: string }>`
			SELECT provider FROM session_providers
			WHERE session_id = ${sessionId} AND status = 'active'
			ORDER BY activated_at DESC, id DESC
			LIMIT 1`.pipe(
			Effect.map((rows) => rows[0]?.provider),
			Effect.orDie,
		);
	}
}
