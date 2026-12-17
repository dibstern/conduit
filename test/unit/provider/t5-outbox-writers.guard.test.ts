// T5-writers (CONTRACT.md 3.12): the outbox's status machine is main's, and each
// writer's from and to statuses are pinned here against its SQL text. A new
// status write, a changed target or a dropped guard fails until the table and
// 3.12 agree. The ledger core stays pure: it imports no main write module.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const sources = readdirSync(join(root, "src/lib"), { recursive: true })
	.map(String)
	.filter((name) => name.endsWith(".ts"))
	.map((name) => join(root, "src/lib", name));

const parse = (file: string) =>
	ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);

const nodes = (node: ts.Node): ts.Node[] => {
	const children: ts.Node[] = [];
	ts.forEachChild(node, (child) => {
		children.push(child);
	});
	return [node, ...children.flatMap(nodes)];
};

const STATUSES = [
	"pending",
	"running",
	"completed",
	"failed",
	"retryable_failed",
	"cancelled",
	// 8.4 (2875-2899): an end_session the gate holds. 3.12 names no such status; gap, reported.
	"held",
] as const;
const statusesIn = (text: string) =>
	STATUSES.filter((value) => new RegExp(`['"]${value}['"]`).test(text));

/** The text after the statement's own WHERE, with every subquery removed. */
const outerWhere = (sql: string) => {
	let depth = 0;
	let start = -1;
	for (let index = 0; index < sql.length && start < 0; index++) {
		if (sql[index] === "(") depth++;
		else if (sql[index] === ")") depth--;
		else if (depth === 0 && /^\bWHERE\b/.test(sql.slice(index, index + 6)))
			start = index + 5;
	}
	if (start < 0) return "";
	let clause = sql.slice(start);
	for (;;) {
		const open = clause.search(/\(\s*SELECT\b/);
		if (open < 0) return clause;
		let close = open;
		for (let level = 0; close < clause.length; close++) {
			if (clause[close] === "(") level++;
			else if (clause[close] === ")" && --level === 0) break;
		}
		clause = clause.slice(0, open) + clause.slice(close + 1);
	}
};

const guard = (sql: string) => {
	const where = outerWhere(sql);
	const found = [
		...where.matchAll(/(?<![.\w])status\s*(?:=|<>|IN)\s*(\([^)]*\)|'[^']*')/g),
	].flatMap((match) => statusesIn(match[1] ?? ""));
	return found.length === 0 ? "any" : [...new Set(found)].join(",");
};

/**
 * The status assignment's expression, read to its depth-0 comma. 5dwwx.41: status is generated
 * from recorded_status and the transmissions, so a write names recorded_status.
 */
const assignment = (sql: string) => {
	const match = /(?:\bSET|,)\s*(?:recorded_)?status\s*=\s*/.exec(sql);
	if (!match) return undefined;
	let depth = 0;
	let end = match.index + match[0].length;
	for (; end < sql.length; end++) {
		const char = sql[end];
		if (char === "(" || char === "{") depth++;
		else if (char === ")" || char === "}") depth--;
		else if (
			depth === 0 &&
			(char === "," || /^\s(WHERE|RETURNING)\b/.test(sql.slice(end, end + 11)))
		)
			break;
	}
	return sql.slice(match.index + match[0].length, end).trim();
};

const writerName = (node: ts.Node): string => {
	for (let at: ts.Node | undefined = node; at; at = at.parent) {
		if (
			(ts.isMethodDeclaration(at) ||
				ts.isFunctionDeclaration(at) ||
				ts.isPropertyAssignment(at) ||
				ts.isVariableDeclaration(at)) &&
			at.name &&
			ts.isIdentifier(at.name) &&
			(!ts.isVariableDeclaration(at) ||
				(at.initializer !== undefined &&
					(ts.isArrowFunction(at.initializer) ||
						ts.isFunctionExpression(at.initializer) ||
						(ts.isCallExpression(at.initializer) &&
							/^Effect\.(gen|fn)\b/.test(
								at.initializer.expression.getText(),
							)))))
		)
			return at.name.text;
		// An anonymous body passed to a named call, as cancelControls is to retirePendingPrompts.
		if (
			at.parent &&
			ts.isCallExpression(at.parent) &&
			ts.isIdentifier(at.parent.expression) &&
			at.parent.arguments.some((argument) => argument === at)
		)
			return `${at.parent.expression.text}(argument ${at.parent.arguments.indexOf(at as ts.Expression)})`;
	}
	return "<module>";
};

/** Every SQL text that writes `table`, with its writer and verb. */
const writesOf = (table: string) =>
	sources.flatMap((file) => {
		const source = readFileSync(file, "utf8");
		if (!source.includes(table)) return [];
		const parsed = ts.createSourceFile(
			file,
			source,
			ts.ScriptTarget.Latest,
			true,
		);
		return nodes(parsed).flatMap((node) => {
			if (
				!ts.isTemplateExpression(node) &&
				!ts.isNoSubstitutionTemplateLiteral(node) &&
				!ts.isStringLiteral(node)
			)
				return [];
			const sql = node.getText(parsed);
			const verb = new RegExp(
				`\\b(INSERT(?:\\s+OR\\s+\\w+)?\\s+INTO|DELETE\\s+FROM|UPDATE)\\s+${table}\\b`,
			).exec(sql)?.[1];
			return verb
				? [{ site: `${relative(root, file)}#${writerName(node)}`, sql, verb }]
				: [];
		});
	});
const outboxWrites = writesOf("provider_command_outbox");

/** Every SQL text that writes outbox status, as `path#writer: from -> to`. */
const statusWrites = outboxWrites.flatMap(({ site, sql, verb }) => {
	if (verb.startsWith("DELETE")) return [`${site}: ${guard(sql)} -> deleted`];
	if (verb.startsWith("INSERT")) {
		// INSERT ... VALUES, or the ledger arm's INSERT ... SELECT.
		const values = sql.slice(sql.search(/\b(VALUES|SELECT)\b/));
		return [`${site}: new -> ${statusesIn(values).join(",") || "<dynamic>"}`];
	}
	const target = assignment(sql);
	if (target === undefined || /^(recorded_)?status$/.test(target)) return [];
	return [
		`${site}: ${guard(sql)} -> ${statusesIn(target).join(",") || "<dynamic>"}`,
	];
});

/** Every UPDATE that sets error_code or next_attempt_at, as `path#writer: columns`. */
const outcomeColumnWrites = outboxWrites.flatMap(({ site, sql, verb }) => {
	if (verb !== "UPDATE") return [];
	const columns = ["error_code", "next_attempt_at"].filter((column) =>
		new RegExp(`(?:\\bSET|,)\\s*${column}\\s*=`).test(sql),
	);
	return columns.length > 0 ? [`${site}: ${columns.join(",")}`] : [];
});

/** Every SQL text that writes a receipt's status or error_code, as `path#writer: verb`. */
const receiptStatusWrites = writesOf("command_receipts").flatMap(
	({ site, sql, verb }) => {
		const written = verb.startsWith("INSERT")
			? /\b(status|error_code)\b/.test(
					sql.slice(0, sql.search(/\b(VALUES|SELECT)\b/)),
				)
			: verb === "UPDATE" && /(?:\bSET|,)\s*(status|error_code)\s*=/.test(sql);
		return written ? [`${site}: ${verb}`] : [];
	},
);

describe("T5-writers", () => {
	it("pins every outbox status writer's from and to statuses (CONTRACT.md 3.12)", () => {
		expect(statusWrites.sort()).toEqual(
			[
				// The command commit replaces an open row with a fresh pending one.
				"src/lib/provider/orchestration-command-commit.ts#recordOutboxRequest: new -> pending",
				"src/lib/provider/orchestration-command-commit.ts#recordOutboxRequest: pending,retryable_failed -> deleted",
				// 5dwwx.41: no one writes running. The claim is a lease (attempt_count, lease_owner) and
				// running is derived from it, and a restart's lost claim is reclaimed, not requeued.
				// 5dwwx.39, .40: one writer ends every row, the arm's, as it folds a control's outcome
				// and for each send's settler (run terminal, Turn Settlement, Stop, refusal). Stop and
				// retirement end rows, never delete them.
				"src/lib/persistence/effect/run-ledger-arm.ts#settleOutboxRow: pending,running,retryable_failed,held -> completed,failed,retryable_failed,cancelled",
				// The ledger arm's keyed INSERT OR IGNORE of probe, stop_task and cancel_request.
				"src/lib/persistence/effect/run-ledger-arm.ts#project: new -> pending",
				// 8.4 (2875-2899): main's end_session waits held while the gate stores its step, runs once
				// the ledger issues it, and is dropped when the gate leaves without issuing it.
				"src/lib/persistence/effect/run-ledger-arm.ts#project: pending -> held",
				"src/lib/persistence/effect/run-ledger-arm.ts#project: held -> pending",
				"src/lib/persistence/effect/run-ledger-arm.ts#project: held -> cancelled",
				// Outside the machine (3.12): the two migration-time deletes, and 0122's one rewrite of a
				// stored running row to pending, whose unsettled transmission reads running again.
				"src/lib/persistence/effect/migrations.ts#runPurgeBackgroundShellSessionsMigration: any -> deleted",
				"src/lib/persistence/effect/migrations.ts#runPurgeLegacySkeletonSessionsMigration: any -> deleted",
				"src/lib/persistence/effect/migrations.ts#runAddColumnMigrationIfMissing(argument 2): pending,running,retryable_failed -> pending",
				// runner-recovery's lock (SET recorded_status = recorded_status) writes no status, so it
				// is not listed.
			].sort(),
		);
	});

	it("leaves error_code and next_attempt_at to the arm but for the claim (5dwwx.40)", () => {
		expect(outcomeColumnWrites.sort()).toEqual(
			[
				// The claim clears the last transmission's outcome as it opens the next.
				"src/lib/provider/orchestration-side-effect-reactor.ts#markRunning: error_code,next_attempt_at",
				"src/lib/persistence/effect/run-ledger-arm.ts#settleOutboxRow: error_code,next_attempt_at",
				// The arm's end_session drop (confirm_dropped) and its delivery_indeterminate marker.
				"src/lib/persistence/effect/run-ledger-arm.ts#project: error_code",
				"src/lib/persistence/effect/run-ledger-arm.ts#writeOutcomeRow: error_code",
			].sort(),
		);
	});

	it("leaves status to the arm but for row creation, and no one writes running (5dwwx.41)", () => {
		expect(
			statusWrites.filter(
				(write) =>
					!write.startsWith("src/lib/persistence/effect/run-ledger-arm.ts#") &&
					!write.startsWith("src/lib/persistence/effect/migrations.ts#") &&
					!write.includes(": new -> ") &&
					!write.endsWith(" -> deleted"),
			),
		).toEqual([]);
		expect(statusWrites.filter((write) => / -> .*running/.test(write))).toEqual(
			[],
		);
	});

	it("leaves receipt status to the command commit; side-effect status reads the outbox (5dwwx.42)", () => {
		// The commit stores the command's disposition as it accepts it. Once the command has an
		// outbox row, readers take status and error_code from its latest (COMMAND_RECEIPTS_AS_READ),
		// whose one writer is the arm; the receipt keeps only its error JSON.
		expect(receiptStatusWrites).toEqual([
			"src/lib/provider/orchestration-command-commit.ts#recordReceipt: INSERT INTO",
		]);
	});

	it("keeps the ledger core free of main's write modules", () => {
		const core = join(root, "src/lib/provider/run-ledger");
		const allowed = [core, join(root, "src/lib/contracts")];
		const imports = sources
			.filter((file) => file.startsWith(core))
			.flatMap((file) =>
				nodes(parse(file)).flatMap((node) =>
					(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
					node.moduleSpecifier &&
					ts.isStringLiteral(node.moduleSpecifier) &&
					node.moduleSpecifier.text.startsWith(".")
						? [resolve(dirname(file), node.moduleSpecifier.text)]
						: [],
				),
			);
		expect(imports.length).toBeGreaterThan(0);
		expect(
			imports
				.filter((target) => !allowed.some((dir) => target.startsWith(dir)))
				.map((target) => relative(root, target)),
		).toEqual([]);
	});
});
