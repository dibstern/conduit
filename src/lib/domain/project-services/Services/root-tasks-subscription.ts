// Root Tasks Subscription (hyx7k.5)
// The SubscriptionSource behind a browser's Task Runs: one row, the runtime root of the session it
// was opened on. Each window carries every open run, the ended runs that changed inside it and every
// session row's status, all as of the version it was read at, where the next window opens. What was
// sent is the stream's own watermark and nothing else: an ended run belongs to the window its version
// falls in, and a base has no lower bound, so opening, reconnecting and an overflow all send every
// run. It reads the store alone, so a restart changes nothing here.

import { Effect, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { advanceTouchesScope } from "../../../contracts/read-model-advance.js";
import type { RootMessage } from "../../../contracts/root-tasks.js";
import {
	loadRootFacts,
	runtimeRootOf,
} from "../../../persistence/effect/root-tasks-store.js";
import { deriveRootMessage } from "../../../session/session-activity-view.js";
import { type Envelope, stream } from "./read-model-subscription.js";
import { ConfigTag } from "./services.js";
import { SessionEventBusTag } from "./session-event-bus.js";

export const subscribeRootTasks = (options: {
	readonly sessionId: string;
	readonly resumeFromSequence?: number;
}): Stream.Stream<
	Envelope<RootMessage>,
	SqlError,
	SessionEventBusTag | ConfigTag | SqlClient.SqlClient
> =>
	Stream.unwrap(
		Effect.gen(function* () {
			const bus = yield* SessionEventBusTag;
			const { slug } = yield* ConfigTag;
			const context = yield* Effect.context<SqlClient.SqlClient>();
			const rootId = yield* runtimeRootOf(options.sessionId);
			return stream<RootMessage, SqlError>({
				bus,
				source: {
					name: `root-tasks/${rootId}`,
					// A launching tool row, and so a run's detail, moves with its message.
					collections: ["sessions", "messages"],
					shareReads: true,
					readsAhead: true,
					read: (range) =>
						loadRootFacts(rootId, range?.after).pipe(
							Effect.map(({ version, root }) => ({
								version,
								rows: root
									? [{ item: deriveRootMessage(root, range?.after), version }]
									: [],
							})),
							Effect.provide(context),
						),
					route: (advance) => ({
						moved: advanceTouchesScope(advance, { projectIds: [slug] }),
						removed: advance.removedSessionIds.filter((id) => id === rootId),
					}),
					resume: "rebase",
				},
				...(options.resumeFromSequence === undefined
					? {}
					: { resumeFromSequence: options.resumeFromSequence }),
			});
		}),
	);
