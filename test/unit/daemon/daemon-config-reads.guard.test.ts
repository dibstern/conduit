import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
	daemonSettingsSection,
	makeDaemonConfigFromOptions,
} from "../../../src/lib/domain/daemon/Services/daemon-settings.js";

const root = process.cwd();
// Allowed disk boundaries and their loader call-site counts.
const diskLoaderSites = new Map([
	["src/lib/domain/daemon/Layers/daemon-foreground.ts", 1],
	// The writer rereads the destination before merging a section.
	["src/lib/domain/daemon/Layers/daemon-config-file-layer.ts", 1],
	["src/lib/domain/daemon/Services/account-directory.ts", 1],
	["src/bin/cli-doctor.ts", 1],
	// Service install/start runs without a daemon and injects the loader into its commands.
	["src/bin/cli-service.ts", 0],
	// Compatibility only: a new runner launched by an old daemon has no snapshot.
	// Once supplied, snapshots permanently disable this legacy disk sweep.
	["src/lib/provider/runner/runner-idle.ts", 1],
]);
const owner = "src/lib/daemon/config-persistence.ts";
const diskWriterSites = new Set([
	"src/lib/domain/daemon/Layers/daemon-config-file-layer.ts",
	owner, // Startup migration runs before the daemon's writer starts.
	"src/bin/cli-service.ts", // Service commands run with the daemon down.
]);
const configPathOwners = new Set([
	"src/lib/env.ts",
	// Lists the configuration directory, not daemon configuration contents.
	"src/lib/domain/project-services/Services/directory-listing-service.ts",
]);
const retiredIdentifiers = [
	"requestSave",
	"requestConfigSave",
	"saveConfig",
	"persistConfig",
	"publishConfigChanged",
	"ConfigPersistence",
	"ConfigPersistenceTag",
	"ConfigPersistenceLive",
	"ConfigSnapshot",
	"ConfigSnapshotTag",
	"buildDaemonConfigSnapshot",
	"DaemonConfigRefTag",
	"DaemonConfigRefLive",
	"DaemonRuntimeConfig",
	"commitDaemonRuntimeConfig",
	"PersistencePathTag",
	"ConfigChanged",
];
const retiredModules = [
	"config-persistence-service",
	"config-persistence-layer",
	"daemon-config-ref",
	"daemon-config-persistence",
];
const retiredIdentifier = new RegExp(
	`\\b(?:${retiredIdentifiers.join("|")})\\b`,
);
const retiredImport = new RegExp(
	`(?:\\bfrom\\s*|\\bimport\\s*(?:\\(\\s*)?)["'][^"'\\r\\n]*(?:${retiredModules.join("|")})(?:\\.[cm]?[jt]s)?["']`,
);
const daemonStatePath = "src/lib/domain/daemon/Services/daemon-state.ts";
const initialSettings = makeDaemonConfigFromOptions({});
const settingsFields = new Set([
	...Object.keys(initialSettings),
	...Object.keys(daemonSettingsSection(initialSettings)),
	"pendingSave",
	"needsResave",
]);
// ProjectRegistry and InstanceManagerState own these, seeded from the loaded config.
const ownedStateFields = new Set(["projects", "instances"]);

function sources(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		return entry.isDirectory()
			? sources(path)
			: /\.(?:ts|svelte)$/.test(entry.name)
				? [path]
				: [];
	});
}

function violationsIn(path: string, source: string): string[] {
	const violations: string[] = [];
	if (retiredIdentifier.test(source) || retiredImport.test(source))
		violations.push(`${path}: contains a retired daemon config API`);
	if (path === daemonStatePath) {
		const body = source.match(/\binterface\s+DaemonState\s*\{([^}]*)\}/)?.[1];
		if (body === undefined)
			violations.push(`${path}: DaemonState interface was not found`);
		for (const [, field] of (body ?? "").matchAll(
			/(?:^|[;\n])\s*(?:readonly\s+)?(\w+)\??\s*:/g,
		)) {
			if (field !== undefined && settingsFields.has(field))
				violations.push(`${path}: DaemonState duplicates setting ${field}`);
			if (field !== undefined && ownedStateFields.has(field))
				violations.push(`${path}: DaemonState duplicates owned state ${field}`);
		}
	}
	if (path === owner) return violations;
	const loader =
		/\b(?:loadDaemonConfig(?:Startup)?Result|loadAccountsState|AccountDirectoryFromConfigLive)\b/;
	if (loader.test(source) && !diskLoaderSites.has(path))
		violations.push(`${path}: imports or uses a disk config loader`);
	const calls =
		source.match(
			/\b(?:loadDaemonConfig(?:Startup)?Result|loadAccountsState)\s*\(/g,
		)?.length ?? 0;
	if (diskLoaderSites.has(path) && calls !== diskLoaderSites.get(path))
		violations.push(
			`${path}: expected ${diskLoaderSites.get(path)} allowed loader sites, found ${calls}`,
		);
	if (
		/["'`][^"'`\r\n]*daemon\.json[^"'`\r\n]*["'`]/.test(source) &&
		path !== "src/lib/domain/daemon/Layers/daemon-config-file-layer.ts"
	)
		violations.push(
			`${path}: constructs a daemon.json path outside its disk owner`,
		);
	if (/\bDaemonConfigSchema\b/.test(source))
		violations.push(`${path}: decodes disk config outside its disk owner`);
	// This text guard fences known loaders, literals and sanctioned path accessors.
	// Arbitrary injected paths or deliberately assembled filenames can escape it;
	// process-harness fs instrumentation verifies actual runtime reads separately.
	if (
		/\b(?:PersistencePathTag|getConfigDir|resolveConfigDir)\b/.test(source) &&
		!configPathOwners.has(path)
	)
		violations.push(`${path}: obtains a config path outside its disk owner`);
	return violations;
}

describe("daemon config disk boundary", () => {
	it("confines disk loaders and config paths to explicit disk boundaries", () => {
		const violations: string[] = [];
		for (const file of sources(join(root, "src"))) {
			const path = relative(root, file);
			const source = readFileSync(file, "utf8");
			violations.push(...violationsIn(path, source));
			if (/\bsaveDaemonConfig\s*\(/.test(source) && !diskWriterSites.has(path))
				violations.push(
					`${path}: calls saveDaemonConfig outside its disk owner`,
				);
		}
		expect(violations).toEqual([]);
	});

	it.each(retiredIdentifiers)("rejects retired identifier %s", (identifier) => {
		expect(
			violationsIn("src/lib/provider/new-runtime.ts", `${identifier}();`),
		).not.toEqual([]);
	});

	it.each(retiredModules)("rejects retired module %s", (module) => {
		expect(
			violationsIn(
				"src/lib/provider/new-runtime.ts",
				`import { value } from "../${module}.js";`,
			),
		).not.toEqual([]);
	});

	it.each([
		"pinHash: string | null;",
		"keepAwake: boolean;",
		"configDir: string; pinHash: string | null;",
		"projects: DaemonProject[];",
		"instances: DaemonInstanceConfig[];",
	])("rejects DaemonState setting or owned state %s", (field) => {
		expect(
			violationsIn(daemonStatePath, `interface DaemonState {\n${field}\n}`),
		).not.toEqual([]);
	});

	it("accepts the daemon state interface", () => {
		expect(
			violationsIn(
				daemonStatePath,
				readFileSync(join(root, daemonStatePath), "utf8"),
			),
		).toEqual([]);
	});

	it.each([
		'import { PersistencePathTag } from "../daemon-config-persistence.js"; const path = yield* PersistencePathTag; yield* fs.readFileString(path);',
		'import { getConfigDir as configRoot } from "../config-persistence.js"; readFileSync(resolve(configRoot(), fileName));',
		"const path = resolveConfigDir(env, home); readFileSync(resolve(path, fileName));",
	])("rejects a sanctioned config path accessor outside its owner: %s", (source) => {
		expect(violationsIn("src/lib/provider/new-runtime.ts", source)).not.toEqual(
			[],
		);
	});
});
