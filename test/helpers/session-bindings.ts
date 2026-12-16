import { Effect } from "effect";
import type { ProviderSessionBindingReadModel } from "../../src/lib/provider/provider-session-binding-read-model.js";

/** Stands in for the projected session_providers rows of sessions a test never creates. */
export class TestSessionBindings implements ProviderSessionBindingReadModel {
	private readonly bindings = new Map<string, string>();

	bind(sessionId: string, providerId: string): this {
		this.bindings.set(sessionId, providerId);
		return this;
	}

	getProviderForSession(sessionId: string): Effect.Effect<string | undefined> {
		return Effect.sync(() => this.bindings.get(sessionId));
	}
}
