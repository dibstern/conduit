#!/usr/bin/env node
// Reads the guards RunExecution.tla depends on from the reactor, the Run Ledger arm and the receipt
// read model, and writes one TLC config per row kind into OUT_DIR, beside a copy of the spec. A
// guard missing from the code is left out of the config, so the model checks the code as it now is.
// Usage: node .agents/skills/verify-run-execution/sync-guards.mjs OUT_DIR   (run from the repo root)
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2];
if (!out) {
	console.error("usage: node sync-guards.mjs OUT_DIR");
	process.exit(2);
}
if (existsSync(out) && readdirSync(out).length > 0) {
	console.error(`${out} must be new or empty`);
	process.exit(2);
}
const reactorPath = "src/lib/provider/orchestration-side-effect-reactor.ts";
const armPath = "src/lib/persistence/effect/run-ledger-arm.ts";
const readModelPath = "src/lib/provider/orchestration-read-model.ts";
const migrationsPath = "src/lib/persistence/effect/migrations.ts";
const source = readFileSync(reactorPath, "utf8");
const arm = readFileSync(armPath, "utf8");
const readModel = readFileSync(readModelPath, "utf8");
const migrations = readFileSync(migrationsPath, "utf8");
const squash = (text) => text?.replace(/\s+/g, " ") ?? "";

// The body of one class method: from its declaration to the next member at class indent.
const method = (name) => {
	const start = source.search(
		new RegExp(`^\\t(?:private )?${name}(?:<[^>]*>)?\\(`, "m"),
	);
	if (start < 0) return undefined;
	const rest = source.slice(start + 1);
	const end = rest.search(
		/^\t(?:private |readonly |async |static |get |[A-Za-z_]+(?:<[^>]*>)?\()/m,
	);
	return squash(source.slice(start, end < 0 ? undefined : start + 1 + end));
};
// The body of one top-level `export const`: up to the next top-level declaration or doc comment.
const exported = (text, name) => {
	const start = text.search(new RegExp(`^export const ${name}\\b`, "m"));
	if (start < 0) return "";
	const rest = text.slice(start + 1);
	const end = rest.search(/^(?:export |const |function |\/\*\*)/m);
	return squash(text.slice(start, end < 0 ? undefined : start + 1 + end));
};

const markRunning = method("markRunning");
const recordControlOutcome = method("recordControlOutcome");
const runLedgerEffect = method("runLedgerEffect");
const endRefusedRow = method("endRefusedRow");
const refuseProjectCommand = method("refuseProjectCommand");
const settleOutboxRow = exported(arm, "settleOutboxRow");
const writeOutcomeRow = exported(arm, "writeOutcomeRow");

const checks = {
	ClaimStatus:
		/AND \(status = 'pending' OR \(status = 'retryable_failed' AND next_attempt_at <= \$\{updatedAt\}\)(?: OR \$\{this\.reclaimable\("provider_command_outbox"\)\})?\)/.test(
			markRunning,
		),
	ClaimCas: /AND attempt_count = \$\{row\.attempt_count\}/.test(markRunning),
	ReclaimForeignLease:
		/AND \$\{row\}\.lease_owner IS NOT '\$\{lease\}'/.test(squash(source)) &&
		/private readonly lease = randomUUID\(\);/.test(source) &&
		/reclaimableControl\(row, this\.lease\)/.test(method("reclaimable")),
	ControlOutcome:
		/SELECT 1 AS held FROM provider_command_outbox WHERE request_sequence = \$\{row\.request_sequence\} AND project_key = \$\{row\.project_key\} AND \(status = 'running' OR \(.*AND status IN \('pending', 'retryable_failed'\)\)\) AND attempt_count = \$\{row\.attempt_count\}`; if \(held\) \{.*this\.appendInWrite\(/.test(
			recordControlOutcome,
		),
	LedgerOutcome:
		/AND status = 'running' AND attempt_count = \$\{claimed\.attempt_count\}`; if \(!held\) return;.*this\.appendInWrite\(/.test(
			runLedgerEffect,
		),
	RefusalHeld:
		/AND attempt_count = \$\{row\.attempt_count\} AND status IN \('pending', 'running', 'retryable_failed', 'held'\)`; if \(!control\) return false; yield\* this\.appendInWrite\(/.test(
			endRefusedRow,
		) && /this\.endRefusedRow\(/.test(refuseProjectCommand),
	ArmSettles:
		/AND attempt_count = \$\{row\.transmission\} AND status IN \('pending', 'running', 'retryable_failed', 'held'\) AND \(\$\{!retryable\} OR settled_transmission IS NULL OR settled_transmission < \$\{row\.transmission\}\)/.test(
			settleOutboxRow,
		) && /yield\* settleOutboxRow\(/.test(writeOutcomeRow),
	ReceiptDerived:
		/CASE WHEN row\.status = 'completed' THEN 'side_effect_completed' WHEN row\.status IN \('failed', 'cancelled'\) OR \(row\.status = 'retryable_failed' AND row\.effect_type = 'send_turn'[^`]*ELSE 'side_effect_requested' END`/.test(
			squash(readModel),
		) &&
		/ELSE \$\{receiptStatusOfOutboxRow\("latest"\)\} END AS status/.test(
			squash(readModel),
		) &&
		/FROM \$\{this\.options\.sql\.literal\(COMMAND_RECEIPTS_AS_READ\)\} receipt/.test(
			method("receiptOutcome"),
		),
};

// Shapes the model assumes outright; a change here means the model must change, not a guard.
const shapes = {
	// LegacyWritesOutcome: writeFailure appends its outcome with no held check (finding F4).
	"legacy writeFailure still unguarded":
		/this\.appendInWrite\(/.test(method("writeFailure")) &&
		!/SELECT/.test(method("writeFailure")),
	// 5dwwx.41 removed the start-time running -> pending requeue; the model has no recovery action.
	"recovery writes no outbox row": !/provider_command_outbox/.test(
		method("prepareRecovery"),
	),
	// FiberClaimsRow: the claim writes attempt_count and the lease, never the status.
	"claim writes lease and attempt, no status":
		/UPDATE provider_command_outbox SET lease_owner = \$\{this\.lease\}, attempt_count = attempt_count \+ 1,/.test(
			markRunning,
		) &&
		!/SET (?:recorded_)?status|, (?:recorded_)?status = /.test(markRunning),
	// Status: the generated column (0122) reads running while attempt_count is ahead of settled.
	"status derived from attempt > settled":
		/ADD COLUMN status TEXT GENERATED ALWAYS AS \( CASE WHEN recorded_status IN \('pending', 'retryable_failed'\) AND attempt_count > COALESCE\(settled_transmission, 0\) THEN 'running' ELSE recorded_status END\)/.test(
			squash(migrations),
		),
};

const present = Object.entries(checks)
	.filter(([, ok]) => ok)
	.map(([name]) => name);
const missing = Object.entries(checks)
	.filter(([, ok]) => !ok)
	.map(([name]) => name);
const brokenShapes = Object.entries(shapes)
	.filter(([, ok]) => !ok)
	.map(([name]) => name);

mkdirSync(out, { recursive: true });
copyFileSync(join(here, "RunExecution.tla"), join(out, "RunExecution.tla"));
for (const kind of ["control", "ledger", "legacy"]) {
	writeFileSync(
		join(out, `${kind}.cfg`),
		[
			"SPECIFICATION Spec",
			"CONSTANTS",
			`    Kind = "${kind}"`,
			`    Guards = {${present.map((g) => `"${g}"`).join(", ")}}`,
			"    MaxAttempts = 2",
			'    Execs = {"e1", "e2"}',
			'    LaneExec = "e1"',
			"INVARIANT TypeOK",
			"INVARIANT OneDeliveryAtATime",
			"INVARIANT NoUnaskedRedelivery",
			"INVARIANT NoSendAfterEnd",
			"INVARIANT OneOutcomePerAttempt",
			"INVARIANT TerminalStays",
			"INVARIANT ReceiptAgrees",
			"",
		].join("\n"),
	);
}
console.log(
	`guards found in ${reactorPath}, ${armPath}, ${readModelPath}, ${migrationsPath}: ${present.join(", ") || "(none)"}`,
);
console.log(`guards NOT found: ${missing.join(", ") || "(none)"}`);
for (const [name, ok] of Object.entries(shapes))
	console.log(`${name}: ${ok ? "yes" : "NO (update the model)"}`);
console.log(
	`wrote ${join(out, "RunExecution.tla")} and control.cfg, ledger.cfg, legacy.cfg`,
);
process.exit(missing.length > 0 || brokenShapes.length > 0 ? 1 : 0);
