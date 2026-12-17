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
