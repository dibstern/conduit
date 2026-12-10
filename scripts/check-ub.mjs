#!/usr/bin/env node

/**
 * ub-mode's static checkers, held strictly against a baseline that may only shrink.
 *
 *   crapper  every function in a changed src file scores CRAP <= 10.
 *   dryer    no two src functions are >= 0.8 similar.
 *   mutator  (--mutate) every covered mutant in a changed src file is killed.
 *
 * scripts/check-ub.baseline.json lists the offenders that existed when this
 * check landed. A listed function may keep failing, but its complexity may not
 * rise; a listed file pair may keep its duplicates, but not gain more. Anything
 * unlisted fails. An entry that now passes fails the check until `--update`
 * removes it, and the baseline may never gain an entry against the merge-base,
 * so the list only shrinks.
 *
 * Usage: pnpm check:ub [--update] [--mutate]
 *        pnpm check:ub --init    rebuild the baseline from a full coverage run
 *
 * Complexity, not CRAP, is what a listed function is held to: it does not
 * depend on which tests ran. CRAP decides whether a function is an offender.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

const BASELINE = "scripts/check-ub.baseline.json";
const CRAP_LIMIT = 10;
const ROOT = process.cwd();
const flags = new Set(process.argv.slice(2));
const init = flags.has("--init");
const update = flags.has("--update");

const env = {
	...process.env,
	// The checkers are pinned in mise.toml. Agent shells skip mise's prompt hook,
	// so their PATH can hold an unpinned build that scores differently.
	PATH: (() => {
		try {
			return JSON.parse(
				execFileSync("mise", ["env", "--json"], { encoding: "utf8" }),
			).PATH;
		} catch {
			throw new Error(
				"check:ub needs mise (https://mise.jdx.dev) to run the pinned checkers.",
			);
		}
	})(),
	NODE_OPTIONS: "--max-old-space-size=8192",
	// Its own Vite cache, so running beside `pnpm test:unit` in verify cannot race it.
	CONDUIT_VITEST_CACHE_DIR: "node_modules/.vite-ub",
	// Coverage slows the suite about 4x; vitest.config.ts reads this, because its
	// per-project timeouts would override --testTimeout and --hookTimeout.
	CONDUIT_VITEST_TIMEOUT_MS: "60000",
};
const COVERAGE_FLAGS = [
	"--coverage.enabled",
	"--coverage.reporter=lcovonly",
	"--coverage.thresholds.lines=0",
	"--coverage.thresholds.branches=0",
];

const git = (...args) =>
	execFileSync("git", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
const lines = (text) => text.split("\n").filter(Boolean);
const scorable = (file) =>
	/^src\/.*\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(file) &&
	!/\.d\.ts$|\.(test|spec)\.[a-z]+$/.test(file) &&
	existsSync(file);

function tool(name, args, options = {}) {
	const result = spawnSync(name, args, { encoding: "utf8", env, ...options });
	if (result.error?.code === "ENOENT") {
		throw new Error(
			`${name} is not installed. Run \`mise install\`: mise.toml pins it.`,
		);
	}
	return result;
}

const base = (() => {
	for (const ref of ["origin/main", "main"]) {
		try {
			return git("merge-base", "HEAD", ref);
		} catch {}
	}
	throw new Error("No main or origin/main to diff against.");
})();

const touched = init
	? lines(git("ls-files", "src"))
	: [
			...lines(git("diff", "--name-only", base)),
			...lines(git("ls-files", "--others", "--exclude-standard")),
		];

// old path -> new path for each file git sees as renamed since the merge-base.
const renames = new Map(
	lines(git("diff", "--name-status", "-M", base))
		.filter((line) => line.startsWith("R"))
		.map((line) => line.split("\t").slice(1)),
);
// crapper's namespace for a file: its path under src, without the extension.
const namespace = (file) =>
	file
		.replace(/^src\//, "")
		.replace(/\.[^.]+$/, "")
		.replaceAll("/", ".");
/** A baseline with renamed files' entries keyed by their new paths. */
const carry = ({ crap, dry }) => ({
	crap: Object.fromEntries(
		Object.entries(crap).map(([file, allowed]) => {
			const to = renames.get(file);
			if (!to) return [file, allowed];
			const [from, into] = [`${namespace(file)}.`, `${namespace(to)}.`];
			return [
				to,
				Object.fromEntries(
					Object.entries(allowed).map(([key, cc]) => [
						key.startsWith(from) ? into + key.slice(from.length) : key,
						cc,
					]),
				),
			];
		}),
	),
	dry: Object.fromEntries(
		Object.entries(dry).map(([key, count]) => [
			key
				.split(" <-> ")
				.map((file) => renames.get(file) ?? file)
				.sort()
				.join(" <-> "),
			count,
		]),
	),
});

// The tests vitest's unit projects run (vitest.config.ts). They import src by
// relative path, so a test's imports name the files it covers directly.
const isUnitTest = (file) => /^test\/(unit|fixture)\/.*\.test\.ts$/.test(file);
const unitTests = lines(
	git("ls-files", "--cached", "--others", "--exclude-standard", "test"),
).filter((file) => isUnitTest(file) && existsSync(file));
// A module's import path: no extension, and a directory for its index file.
const stem = (file) => file.replace(/\.[^./]+$/, "").replace(/\/index$/, "");
const importsOf = (test) =>
	[
		...readFileSync(test, "utf8").matchAll(
			/(?:from|import|mock|require)\s*\(?\s*["'](\.\.?\/[^"']+)["']/g,
		),
	].map(([, specifier]) => stem(join(dirname(test), specifier)));

const listed = existsSync(BASELINE)
	? carry(JSON.parse(readFileSync(BASELINE, "utf8"))).crap
	: {};
// A changed test can clear a listed file's offenders without touching the
// file, so those files are scored too and --update can shrink their entries.
const retested = new Set(
	touched.filter((file) => unitTests.includes(file)).flatMap(importsOf),
);
const files = [
	...new Set([
		...touched.filter(scorable),
		...Object.keys(listed).filter(
			(file) => retested.has(stem(file)) && scorable(file),
		),
	]),
].sort();

// Dryer compares whole trees only: scoped to the changed files it would miss a
// copy of a helper that already lives elsewhere. It is the slow part (~2.5 min),
// so it runs while the tests do.
const dryRun = touched.some((file) => file.startsWith("src/"))
	? new Promise((done) => {
			const child = spawn("dryer", ["-s", "src", "--threshold", "0.8"], {
				env,
				stdio: "ignore",
			});
			child.on("error", () => done(1));
			child.on("close", done);
		})
	: null;

/** LCOV from the vitest run `scope` selects. */
function measureCoverage(scope) {
	rmSync("coverage/lcov.info", { force: true });
	mkdirSync(".metrics", { recursive: true });
	// The suite logs megabytes, past spawnSync's 1 MB buffer, so it goes to a file.
	const log = ".metrics/vitest.log";
	const fd = openSync(log, "w");
	const result = spawnSync(
		"pnpm",
		["exec", "vitest", ...scope, ...COVERAGE_FLAGS],
		{ env, stdio: ["ignore", fd, fd] },
	);
	closeSync(fd);
	if (result.status !== 0) {
		// crapper would read a failed run as 0% coverage and still exit 0.
		throw new Error(
			`Tests failed, so coverage is unknown. Tail of ${log}:\n${readFileSync(log, "utf8").slice(-3000)}`,
		);
	}
}

/** file -> [{ key, cc, crap }]. One crapper run per file, so every entry maps to its file. */
function scoreFunctions(targets) {
	const scores = {};
	for (const file of targets) {
		const result = tool("crapper", ["--use-existing-coverage", file]);
		if (result.status !== 0)
			throw new Error(
				`crapper failed on ${file}:\n${result.stderr.slice(-2000)}`,
			);
		const edn = readFileSync(".metrics/crap.edn", "utf8");
		scores[file] = [
			...edn.matchAll(
				/:name "([^"]*)", :namespace "([^"]*)", :complexity (\d+), :coverage \S+, :crap ([\d.]+|nil)/g,
			),
		].map(([, name, namespace, cc, crap]) => ({
			key: `${namespace}.${name}`,
			cc: Number(cc),
			// No coverage line for the file means no test touched it.
			crap: crap === "nil" ? Number(cc) ** 2 + Number(cc) : Number(crap),
		}));
	}
	return scores;
}

/** "a <-> b" -> [pair description], for every pair at or above the threshold. */
function readDuplicates() {
	const edn = readFileSync(".metrics/dry.edn", "utf8");
	const side = String.raw`\{:file "([^"]+)", :start-line (\d+), :end-line (\d+)\}`;
	const pairs = {};
	for (const [, score, lf, ls, le, rf, rs, re] of edn.matchAll(
		new RegExp(
			String.raw`:score ([\d.]+)\s+:language "[^"]*"\s+:left ${side}\s+:right ${side}`,
			"g",
		),
	)) {
		const [left, right] = [relative(ROOT, lf), relative(ROOT, rf)];
		const key = [left, right].sort().join(" <-> ");
		(pairs[key] ??= []).push(
			`${score}  ${left}:${ls}-${le}  ${right}:${rs}-${re}`,
		);
	}
	return pairs;
}

/** key -> worst complexity, for the functions in `entries` over the CRAP limit. */
function offenders(entries) {
	const worst = {};
	for (const { key, cc, crap } of entries) {
		if (crap > CRAP_LIMIT) worst[key] = Math.max(worst[key] ?? 0, cc);
	}
	return worst;
}

const sortKeys = (object) =>
	Object.fromEntries(
		Object.entries(object).sort(([a], [b]) => a.localeCompare(b)),
	);
const writeBaseline = (baseline) =>
	writeFileSync(
		BASELINE,
		`${JSON.stringify({ crap: sortKeys(baseline.crap), dry: sortKeys(baseline.dry) }, null, "\t")}\n`,
	);

const scores = {};
if (init) {
	measureCoverage(["run"]);
	Object.assign(scores, scoreFunctions(files));
} else if (files.length > 0) {
	// The tests that import a file directly first: they take seconds where
	// `related` takes minutes. More coverage only lowers CRAP, so whatever
	// passes here passes the full run too. mutator reuses this coverage to pick
	// its mutants, so --mutate keeps the full run.
	const direct = flags.has("--mutate")
		? []
		: unitTests.filter((test) =>
				importsOf(test).some((imported) =>
					files.some((file) => stem(file) === imported),
				),
			);
	if (direct.length > 0) {
		measureCoverage(["run", ...direct]);
		Object.assign(scores, scoreFunctions(files));
	}
	// An unlisted function over the limit fails the check, so its file is
	// rescored with every test that reaches it before that is final. A listed
	// one is held to its complexity, which no test run changes.
	const unsure = files.filter(
		(file) =>
			!scores[file] ||
			Object.keys(offenders(scores[file])).some(
				(key) => listed[file]?.[key] === undefined,
			),
	);
	if (unsure.length > 0) {
		measureCoverage(["related", "--run", ...unsure]);
		Object.assign(scores, scoreFunctions(unsure));
	}
}
const failures = [];

if (flags.has("--mutate") && files.length > 0) {
	const testCommand = `pnpm exec vitest related --run ${files.join(" ")}`;
	const result = tool(
		"mutator",
		["--reuse-coverage", "--test-command", testCommand, ...files],
		{ stdio: "inherit" },
	);
	if (result.status === 3)
		failures.push(
			"mutator: surviving mutants above. Kill them or delete the dead code.",
		);
	else if (result.status !== 0)
		failures.push(`mutator exited ${result.status}.`);
}

if (dryRun && (await dryRun) !== 0)
	throw new Error(
		"dryer failed. Run `dryer -s src --threshold 0.8` to see why.",
	);
const duplicates = dryRun ? readDuplicates() : null;

if (init) {
	const crap = Object.fromEntries(
		Object.entries(scores)
			.map(([file, entries]) => [file, sortKeys(offenders(entries))])
			.filter(([, worst]) => Object.keys(worst).length > 0),
	);
	const dry = Object.fromEntries(
		Object.entries(duplicates ?? {}).map(([key, pairs]) => [key, pairs.length]),
	);
	writeBaseline({ crap, dry });
	console.log(
		`Wrote ${BASELINE}: ${Object.keys(crap).length} files over CRAP ${CRAP_LIMIT}, ${Object.keys(dry).length} duplicate file pairs.`,
	);
	// No exit: a list rebuilt from these scores passes the checks below
	// unchanged, and the grow guard still holds it to the merge-base.
}

const stored = JSON.parse(readFileSync(BASELINE, "utf8"));
const baseline = carry(stored);
const shrunk = { crap: {}, dry: duplicates ? {} : baseline.dry };

for (const [file, allowed] of Object.entries(baseline.crap)) {
	if (!existsSync(file)) continue;
	if (!scores[file]) {
		shrunk.crap[file] = allowed;
		continue;
	}
	const worst = offenders(scores[file]);
	const kept = Object.entries(allowed)
		.filter(([key]) => key in worst)
		.map(([key, cc]) => [key, Math.min(cc, worst[key])]);
	if (kept.length > 0) shrunk.crap[file] = Object.fromEntries(kept);
}

for (const [file, entries] of Object.entries(scores)) {
	for (const { key, cc, crap } of entries) {
		if (crap <= CRAP_LIMIT) continue;
		const allowed = baseline.crap[file]?.[key];
		if (allowed === undefined)
			failures.push(
				`crapper: CRAP ${crap} (CC ${cc}) > ${CRAP_LIMIT}  ${key}  ${file}`,
			);
		else if (cc > allowed)
			failures.push(
				`crapper: CC ${cc} > baselined ${allowed}  ${key}  ${file}`,
			);
	}
}

if (duplicates) {
	for (const [key, pairs] of Object.entries(duplicates)) {
		const allowed = baseline.dry[key] ?? 0;
		if (pairs.length > allowed) {
			failures.push(
				`dryer: ${pairs.length} duplicates, baseline allows ${allowed}:\n    ${pairs.join("\n    ")}`,
			);
		}
	}
	for (const [key, count] of Object.entries(baseline.dry)) {
		const now = Math.min(count, duplicates[key]?.length ?? 0);
		if (now > 0) shrunk.dry[key] = now;
	}
}

// shrunk walks the baseline in its stored order, so equal text means nothing
// shrank and no renamed file needs its entries re-keyed.
if (JSON.stringify(shrunk) !== JSON.stringify(stored)) {
	if (update) {
		writeBaseline(shrunk);
		console.log(`Shrank ${BASELINE}. Commit it.`);
	} else {
		failures.push(
			`baseline: entries now pass or moved with a renamed file. Run \`pnpm check:ub --update\` and commit ${BASELINE}.`,
		);
	}
}

// Only ever shrink: an entry the merge-base did not allow is a new offender
// written into the list by hand or by --init. Both sides carry renames, so a
// moved file's entries are the same entries.
const current = carry(JSON.parse(readFileSync(BASELINE, "utf8")));
const baseText = spawnSync("git", ["show", `${base}:${BASELINE}`], {
	encoding: "utf8",
});
if (baseText.status === 0) {
	const previous = carry(JSON.parse(baseText.stdout));
	for (const [file, allowed] of Object.entries(current.crap)) {
		for (const [key, cc] of Object.entries(allowed)) {
			const was = previous.crap[file]?.[key];
			if (was === undefined || cc > was)
				failures.push(`baseline: grew  ${key}  ${file}`);
		}
	}
	for (const [key, count] of Object.entries(current.dry)) {
		const was = previous.dry[key];
		if (was === undefined || count > was)
			failures.push(`baseline: grew  ${key}`);
	}
}

if (failures.length > 0) {
	console.error(failures.join("\n"));
	console.error(
		`\ncheck:ub: ${failures.length} failures in ${files.length} scored files.`,
	);
	process.exit(1);
}
console.log(
	`check:ub: ${files.length} scored files pass${duplicates ? ", no new duplicates" : ""}.`,
);
