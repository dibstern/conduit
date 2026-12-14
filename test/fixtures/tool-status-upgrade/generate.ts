// Writes events.db beside this file: history.ts's store as the build before migration 0105
// (conduit-test-819ve.3) left it, for tool-status-upgrade.test.ts.
//
// Regenerate only on purpose, from a checkout before 0105 with this directory copied in:
//
//   pnpm exec tsx test/fixtures/tool-status-upgrade/generate.ts [output path] </dev/null

import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { makePersistenceEffectLayer } from "../../../src/lib/persistence/effect/live.js";
import { writeHistory } from "./history.js";

const output =
	process.argv[2] ?? fileURLToPath(new URL("./events.db", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "tool-status-upgrade-"));
const store = join(dir, "events.db");
try {
	await Effect.runPromise(
		writeHistory.pipe(
			Effect.provide(makePersistenceEffectLayer(store, "test-project")),
		),
	);
	const db = new DatabaseSync(store);
	try {
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		db.exec("PRAGMA journal_mode = DELETE");
		db.exec("VACUUM");
	} finally {
		db.close();
	}
	copyFileSync(store, output);
	console.log(`Wrote ${output}`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
