import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// cjak5.11: every launch kind goes through Session Launch. CreateSession's own
// workspace branches, the draft claim and the failure hook stay deleted.

function sources(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const file = join(directory, entry.name);
		if (entry.isDirectory()) return sources(file);
		return file.endsWith(".ts") ? [file] : [];
	});
}

const deletedNames = new Set([
	// The create helper and its workspace branches.
	"createSessionForClient",
	"handleNewSession",
	"initializeWorkspace",
	// The draft claim, its release and the startup claim sweep.
	"inputDraftClaimMarker",
	"releaseClaim",
	"demote",
	"releaseInputDraftClaims",
	"releaseCopiedInputDraftClaims",
	// The failure hook's switch.
	"promotionFailureInjected",
]);

/** Identifiers in code, never in comments or strings. */
function names(text: string): string[] {
	const source = ts.createSourceFile(
		"s.ts",
		text,
		ts.ScriptTarget.Latest,
		true,
	);
	const hits: string[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isIdentifier(node)) hits.push(node.text);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return hits;
}

const mentions = new RegExp([...deletedNames].join("|"));

// Only a file that mentions a name is parsed, as in the relay guard.
const deletedNamesIn = (text: string) =>
	mentions.test(text)
		? names(text).filter((name) => deletedNames.has(name))
		: [];

const files = sources("src/lib");

describe("the old launch path stays deleted (cjak5.11)", () => {
	it("has no draft claim module", () => {
		expect(existsSync("src/lib/persistence/input-drafts.ts")).toBe(false);
	});

	it("names no deleted helper in src", () => {
		expect(
			files.flatMap((file) =>
				deletedNamesIn(readFileSync(file, "utf8")).map(
					(name) => `${file}: ${name}`,
				),
			),
		).toEqual([]);
	});

	it("keeps the claim marker only in the migration that returns its drafts", () => {
		expect(
			files.filter((file) =>
				readFileSync(file, "utf8").includes(":input-draft-claim:"),
			),
		).toEqual(["src/lib/persistence/effect/migrations.ts"]);
	});

	it("reads no draft promotion failure hook, in src or the tests", () => {
		expect(
			[...files, ...sources("test")].filter((file) =>
				readFileSync(file, "utf8").includes(
					["CONDUIT_TEST", "DRAFT_PROMOTION_WRITE_FAILURE"].join("_"),
				),
			),
		).toEqual([]);
	});

	it("prepares no workspace in CreateSession; Session Launch does", () => {
		const source = ts.createSourceFile(
			"sessions.ts",
			readFileSync("src/lib/server/ws-rpc/sessions.ts", "utf8"),
			ts.ScriptTarget.Latest,
			true,
		);
		const handlers: ts.Node[] = [];
		const find = (node: ts.Node) => {
			if (
				ts.isPropertyAssignment(node) &&
				ts.isIdentifier(node.name) &&
				node.name.text === "CreateSession"
			)
				handlers.push(node);
			ts.forEachChild(node, find);
		};
		find(source);
		expect(handlers).toHaveLength(1);
		expect(
			names(handlers[0]?.getText(source) ?? "").filter((name) =>
				[
					"WorkspacePreparation",
					"WorktreeServiceTag",
					"SessionWorkspaceTag",
					"withLaunch",
				].includes(name),
			),
		).toEqual([]);
	});

	it.each([
		["drafts.releaseClaim(key)", "releaseClaim"],
		["import { inputDraftClaimMarker } from 'x'", "inputDraftClaimMarker"],
	])("finds %s in code", (text, hit) => {
		expect(deletedNamesIn(text)).toEqual([hit]);
	});

	it.each([
		"// createSessionForClient(options)",
		"const s = 'initializeWorkspace';",
	])("ignores comments and strings: %s", (text) => {
		expect(deletedNamesIn(text)).toEqual([]);
	});
});

// c1sda.1: Session Workspace owns Workspace Preparation and its journal; Session Launch only the
// launch's. Nothing outside Session Workspace can undo a Workspace Intent.

/** Event types a file writes: a canonicalEvent's first argument, or an event literal's `type`. */
function eventsWritten(text: string): string[] {
	const source = ts.createSourceFile(
		"s.ts",
		text,
		ts.ScriptTarget.Latest,
		true,
	);
	const hits: string[] = [];
	const visit = (node: ts.Node) => {
		const written =
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "canonicalEvent"
				? node.arguments[0]
				: ts.isPropertyAssignment(node) &&
						ts.isIdentifier(node.name) &&
						node.name.text === "type"
					? node.initializer
					: undefined;
		if (written && ts.isStringLiteral(written)) hits.push(written.text);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return hits;
}

const writers = (prefix: string) => [
	...new Set(
		files.flatMap((file) => {
			const text = readFileSync(file, "utf8");
			return text.includes(`"${prefix}`)
				? eventsWritten(text)
						.filter((type) => type.startsWith(prefix))
						.map((type) => `${file}: ${type}`)
				: [];
		}),
	),
];

const sessionWorkspace =
	"src/lib/domain/project-services/Services/session-workspace.ts";

function exportedNames(file: string): string[] {
	const source = ts.createSourceFile(
		file,
		readFileSync(file, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	return source.statements.flatMap((statement) => {
		if (ts.isExportDeclaration(statement))
			return statement.exportClause && ts.isNamedExports(statement.exportClause)
				? statement.exportClause.elements.map(({ name }) => name.text)
				: [];
		const exported =
			ts.canHaveModifiers(statement) &&
			ts
				.getModifiers(statement)
				?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword);
		if (!exported) return [];
		if (ts.isVariableStatement(statement))
			return statement.declarationList.declarations.flatMap(({ name }) =>
				ts.isIdentifier(name) ? [name.text] : [],
			);
		return (ts.isFunctionDeclaration(statement) ||
			ts.isClassDeclaration(statement) ||
			ts.isInterfaceDeclaration(statement) ||
			ts.isTypeAliasDeclaration(statement)) &&
			statement.name
			? [statement.name.text]
			: [];
	});
}

describe("Session Workspace owns Workspace Preparation (c1sda.1)", () => {
	it("leaves the launch's events to Session Launch", () => {
		expect(writers("session.launch_")).toEqual([
			"src/lib/domain/project-services/Services/session-launch.ts: session.launch_ready",
		]);
	});

	it("leaves the workspace's events to Session Workspace, and the provider's own declaration to it", () => {
		expect(writers("session.workspace_").sort()).toEqual([
			"src/lib/domain/project-services/Layers/session-workspace-layer.ts: session.workspace_changed",
			"src/lib/domain/project-services/Services/session-workspace-hint.ts: session.workspace_hint_changed",
			`${sessionWorkspace}: session.workspace_reserved`,
			`${sessionWorkspace}: session.workspace_undone`,
			"src/lib/provider/provider-runtime-event-to-domain.ts: session.workspace_started",
		]);
	});

	it("leaves New worktree's events to Session Workspace (c1sda.5)", () => {
		expect(writers("session.new_worktree_").sort()).toEqual([
			`${sessionWorkspace}: session.new_worktree_failed`,
			`${sessionWorkspace}: session.new_worktree_requested`,
		]);
	});

	it("prepares workspaces only in Session Workspace, which exports provision and no undo", () => {
		expect(
			files.filter((file) =>
				readFileSync(file, "utf8").includes("workspace-preparation.js"),
			),
		).toEqual([sessionWorkspace]);
		const exported = exportedNames(sessionWorkspace);
		expect(exported).toContain("provision");
		expect(exported.filter((name) => /undo/i.test(name))).toEqual([]);
	});

	it.each([
		[
			'canonicalEvent("session.launch_ready", id, data)',
			["session.launch_ready"],
		],
		[
			'store.append({ type: "session.workspace_hint_changed" })',
			["session.workspace_hint_changed"],
		],
		['if (event.type === "session.workspace_changed") {}', []],
	])("reads the events %s writes", (text, written) => {
		expect(eventsWritten(text)).toEqual(written);
	});
});
