// Replays the model's RepairBudget path against the real OpenCode ingress
// (opencode-runtime-ingress-service.ts) on a real SQLite event store.
//
// The session is synced. While the connection is down OpenCode finishes a
// message (msg-gap) that never reaches conduit, including the settling event.
// After onReconnect, each REST backfill races one live event for the same
// session; the live event bumps historyRevisions, so applyBackfill drops the
// snapshot as stale and counts a pending attempt. After
// BACKFILL_PENDING_MAX_ATTEMPTS (3) the background repair stops; with no
// settling event to come, nothing restarts it until a viewer opens the session.
//
// Exit 0: the finding reproduces (repair stopped after 3 fetches, msg-gap missing).
// Exit 1: the harness broke.
// Exit 2: the finding no longer reproduces (the background repair recovered msg-gap).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, ManagedRuntime } from "effect";
import { SqlClient } from "effect/sql";
import { makeEffectOpenCodeRuntimeIngress } from "../../../src/lib/domain/project-services/Services/opencode-runtime-ingress-service.js";
import { EventStoreEffectTag } from "../../../src/lib/persistence/effect/event-store-effect.js";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { createAllEffectProjectors } from "../../../src/lib/persistence/effect/projectors-effect.js";
import { ProviderRuntimeIngestionLive } from "../../../test/helpers/daemon-turns.js";
import { makeSSEEvent } from "../../../test/helpers/sse-factories.js";

const SESSION = "sess-replay-budget";
const dir = mkdtempSync(join(tmpdir(), "verify-provider-ingestion-"));
const persistence = makePersistenceEffectLayer(
	join(dir, "events.db"),
	"test-project",
	createAllEffectProjectors(),
);
const runtime = ManagedRuntime.make(
	Layer.mergeAll(
		persistence,
		ProviderRuntimeIngestionLive.pipe(Layer.provide(persistence)),
	),
);
const log = {
	warn: () => {},
	debug: () => {},
	info: () => {},
	verbose: () => {},
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settled = (id: string, created: number) => ({
	id,
	sessionID: SESSION,
	role: "assistant" as const,
	time: { created, completed: created + 1 },
	parts: [],
});

let rest = [settled("msg-1", 1)];
let fetches = 0;
let raceLive = false;
let liveCount = 0;
const live = () =>
	Effect.runPromise(
		ingress.onSSEEventEffect(
			makeSSEEvent("message.created", {
				sessionID: SESSION,
				messageID: "msg-1",
				info: { role: "assistant", parts: [] },
			}),
			SESSION,
			"opencode",
		),
	);

const ingress = await runtime.runPromise(
	makeEffectOpenCodeRuntimeIngress(
		log,
		() =>
			Effect.promise(async () => {
				fetches++;
				if (raceLive) {
					liveCount++;
					await live();
				}
				return rest;
			}),
		undefined,
		undefined,
		10,
	),
);
const query = <T>(f: (sql: SqlClient.SqlClient) => Effect.Effect<T, unknown>) =>
	runtime.runPromise(
		Effect.flatMap(SqlClient.SqlClient, f) as Effect.Effect<T>,
	);
const complete = () =>
	query(
		(sql) =>
			sql<{
				h: number;
			}>`SELECT history_complete AS h FROM sessions WHERE id = ${SESSION}`,
	).then((rows) => rows[0]?.h);
const storedMessages = async () =>
	(
		await runtime.runPromise(
			Effect.flatMap(EventStoreEffectTag, (s) => s.readBySession(SESSION)),
		)
	)
		.filter(
			(e) => e.type === "message.created" || e.type === "message.snapshot",
		)
		.map((e) => (e.data as { messageId: string }).messageId);
const waitFor = async (ok: () => Promise<boolean>, ms: number) => {
	const until = Date.now() + ms;
	while (!(await ok()) && Date.now() < until) await sleep(10);
	return ok();
};

let rc = 1;
try {
	await live();
	if (!(await waitFor(async () => (await complete()) === 1, 3000)))
		throw new Error("never synced");

	// The gap: OpenCode finished msg-gap while the connection was down.
	rest = [settled("msg-1", 1), settled("msg-gap", 2)];
	raceLive = true;
	const before = fetches;
	await Effect.runPromise(ingress.onReconnect("opencode"));
	await waitFor(async () => fetches - before >= 3, 5000);
	await sleep(1500); // backoff 10ms, 20ms, 40ms: a 4th attempt would have started
	const repairFetches = fetches - before;
	const missing = !(await storedMessages()).includes("msg-gap");
	console.log(
		JSON.stringify({
			repairFetches,
			liveRaces: liveCount,
			missing,
			historyComplete: await complete(),
		}),
	);

	// The mitigation outside the model: a viewer opening the session.
	raceLive = false;
	await Effect.runPromise(ingress.reconcileSession(SESSION));
	const healed = await waitFor(
		async () => (await storedMessages()).includes("msg-gap"),
		3000,
	);
	console.log(
		`after reconcileSession (session opened): msg-gap stored = ${healed}`,
	);

	const reproduces = repairFetches === 3 && missing;
	console.log(
		reproduces
			? "finding reproduces: background repair stopped after 3 stale attempts with msg-gap missing"
			: "finding no longer reproduces",
	);
	rc = reproduces ? 0 : 2;
} catch (error) {
	console.log(
		`harness: ${error instanceof Error ? error.stack : String(error)}`,
	);
	rc = 1;
} finally {
	ingress.shutdown();
	await runtime.dispose();
	rmSync(dir, { recursive: true, force: true });
}
process.exit(rc);
