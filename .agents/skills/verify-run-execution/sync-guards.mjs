#!/usr/bin/env node
// Reads the guards RunExecution.tla depends on from the reactor source and writes one TLC config
// per row kind into OUT_DIR, beside a copy of the spec. A guard missing from the code is left out
// of the config, so the model checks the code as it now is.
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
const source = readFileSync(reactorPath, "utf8");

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
	return source.slice(start, end < 0 ? undefined : start + 1 + end);
};
const squash = (text) => text?.replace(/\s+/g, " ") ?? "";

const markRunning = squash(method("markRunning"));
const recordControlOutcome = squash(method("recordControlOutcome"));
const runLedgerEffect = squash(method("runLedgerEffect"));
const prepareRecovery = squash(method("prepareRecovery"));
const refuseProjectCommand = squash(method("refuseProjectCommand"));

const checks = {
	ClaimStatus:
		/AND \(status = 'pending' OR \(status = 'retryable_failed' AND next_attempt_at <= \$\{updatedAt\}\)\)/.test(
			markRunning,
		),
	ClaimCas: /AND attempt_count = \$\{row\.attempt_count\}/.test(markRunning),
	ControlOutcome:
		/UPDATE provider_command_outbox SET status = .*AND \(status = 'running' OR \(.*AND status IN \('pending', 'retryable_failed'\)\)\) AND attempt_count = \$\{row\.attempt_count\}.*if \(changed\.length\) \{ yield\* this\.options \.sql`UPDATE command_receipts SET status = .*AND status = 'side_effect_requested'/.test(
			recordControlOutcome,
		),
	LedgerOutcome:
		/AND status = 'running' AND attempt_count = \$\{claimed\.attempt_count\} RETURNING command_id`; if \(!changed\.length/.test(
			runLedgerEffect,
		),
	RecoverySkipsRun:
		/command_id NOT IN \$\{this\.options\.sql\.in\(\[\.\.\.new Set\(\[[^\]]*\.\.\.this\.executingControls[^\]]*\]\)\]\)\}/.test(
			prepareRecovery,
		),
	SweepReceipt:
		/UPDATE command_receipts SET status = 'side_effect_failed'/.test(
			refuseProjectCommand,
		),
};
// LegacyWritesOutcome models writeFailure as unguarded (a legacy row never succeeds, so markCompleted is unused); say so if it gains a guard.
const unguarded = (name) => {
	const body = squash(method(name));
	return /WHERE request_sequence = \$\{row\.request_sequence\} AND project_key = \$\{row\.project_key\} RETURNING/.test(
		body,
	);
};
const legacyStillUnguarded = unguarded("writeFailure");

const present = Object.entries(checks)
	.filter(([, ok]) => ok)
	.map(([name]) => name);
const missing = Object.entries(checks)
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
			"INVARIANT OneOutcomePerAttempt",
			"INVARIANT TerminalStays",
			"INVARIANT ReceiptAgrees",
			"",
		].join("\n"),
	);
}
console.log(
	`guards found in ${reactorPath}: ${present.join(", ") || "(none)"}`,
);
console.log(`guards NOT found: ${missing.join(", ") || "(none)"}`);
console.log(
	`legacy writeFailure still unguarded: ${legacyStillUnguarded ? "yes" : "NO (update LegacyWritesOutcome)"}`,
);
console.log(
	`wrote ${join(out, "RunExecution.tla")} and control.cfg, ledger.cfg, legacy.cfg`,
);
process.exit(missing.length > 0 || !legacyStillUnguarded ? 1 : 0);
