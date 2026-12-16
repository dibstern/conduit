import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// conduit-test-cjak5.3: a request's folders come only from Session Workspace's
// `folders`. Its resolver stays private to the layer, and the folder reader it
// wraps is named nowhere else in src, so no caller can rebuild a session's
// folders and read "no session row" as the main checkout.

const owner =
	"src/lib/domain/project-services/Layers/session-workspace-layer.ts";

function sources(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const file = join(directory, entry.name);
		if (entry.isDirectory()) return sources(file);
		return file.endsWith(".ts") ? [file] : [];
	});
}

function parse(text: string): ts.SourceFile {
	return ts.createSourceFile("s.ts", text, ts.ScriptTarget.Latest, true);
}

/** Whether code, never a comment or string, names `name`. */
function names(text: string, name: string): boolean {
	if (!text.includes(name)) return false;
	const visit = (node: ts.Node): boolean =>
		(ts.isIdentifier(node) && node.text === name) ||
		(ts.forEachChild(node, visit) ?? false);
	return visit(parse(text));
}

/** Whether the module exports `name`, by declaration or by export list. */
function exports(text: string, name: string): boolean {
	return parse(text).statements.some((statement) => {
		if (ts.isExportDeclaration(statement))
			return (
				statement.exportClause !== undefined &&
				ts.isNamedExports(statement.exportClause) &&
				statement.exportClause.elements.some(
					(element) => element.name.text === name,
				)
			);
		const exported =
			ts.canHaveModifiers(statement) &&
			ts
				.getModifiers(statement)
				?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
		if (!exported) return false;
		if (ts.isVariableStatement(statement))
			return statement.declarationList.declarations.some(
				(declaration) => declaration.name.getText() === name,
			);
		return ts.isFunctionDeclaration(statement) && statement.name?.text === name;
	});
}

const filesNaming = (files: readonly string[], name: string) =>
	files.filter((file) => names(readFileSync(file, "utf8"), name));

describe("Session Workspace owns a request's folders (cjak5.3)", () => {
	it("names the request-folder resolver only inside the Session Workspace layer", () => {
		expect(
			filesNaming(
				[...sources("src/lib"), ...sources("test")],
				"resolveSessionRequestFolders",
			),
		).toEqual([owner]);
	});

	it("keeps the request-folder resolver unexported", () => {
		expect(
			exports(readFileSync(owner, "utf8"), "resolveSessionRequestFolders"),
		).toBe(false);
	});

	it("reads workspace folders only inside Session Workspace", () => {
		expect(
			filesNaming(sources("src/lib"), "readWorkspaceFolders").sort(),
		).toEqual(
			[
				owner,
				// Names the result type of SessionWorkspace.folders.
				"src/lib/domain/project-services/Services/session-workspace.ts",
				// Defines the reader.
				"src/lib/session/workspace-directories.ts",
			].sort(),
		);
	});

	it.each([
		["export const resolve = Effect.void;", true],
		["export function resolve() {}", true],
		["const resolve = 1; export { resolve };", true],
		["const resolve = Effect.void;", false],
		["export const other = resolve;", false],
	])("reads exports of %s", (text, exported) => {
		expect(exports(text, "resolve")).toBe(exported);
	});

	it.each([
		["// resolve(sessionId)", false],
		["const s = 'resolve';", false],
		["yield* resolve(sessionId);", true],
	])("reads code, not comments or strings: %s", (text, named) => {
		expect(names(text, "resolve")).toBe(named);
	});
});
