// Pins how the stuck detector reads a reason: which tokens supply identity,
// which are noise, how polarity splits evidence, and the option and ordering
// contracts. The corpus digest pins every verdict, run and representative
// reason and the goal summary key and prompt over a seeded mix of those
// features, so a refactor that changes any decision fails here.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	type Check,
	createGoalStuckTracker,
	detectGoalStuck,
	detectStuck,
	type Options,
} from "../../../src/lib/persistence/goal-stuck-detector.js";
import {
	goalSummaryKey,
	goalSummaryPrompt,
} from "../../../src/lib/persistence/goal-summary-input.js";

const checks = (values: readonly (string | null)[]): Check[] =>
	values.map((reason, index) => ({
		iteration: index + 1,
		at: (index + 1) * 100,
		reason,
	}));
const product: Options = { minChecks: 3 };
const prose = (detail: string) =>
	`The synthetic measurement review remains blocked ${detail} while approval is missing.`;
const sentence = (detail: string) =>
	`The synthetic measurement review remains blocked while approval is missing. ${detail}`;
/** Three checks of one reason, then one changed by a single detail. */
const drift = (first: string, next: string, wrap = prose) => [
	wrap(first),
	wrap(first),
	wrap(first),
	wrap(next),
];
/** Run ids per check: a new id or null marks where the detector split the evidence. */
const blockers = (values: readonly (string | null)[], options = product) =>
	detectStuck(checks(values), options).verdicts.map(
		({ blockerId }) => blockerId,
	);

describe("stuck evidence identity", () => {
	it.each([
		["seven-digit hex", "abcdefa", "abcdefb"],
		["64-letter hex word", "a".repeat(64), "b".repeat(64)],
		["snake symbol", "foo_bar", "foo_baz"],
		["double underscore symbol", "foo__bar", "foo__baz"],
		["absolute path", "/srv", "/opt"],
		["home path", "~/notes", "~/drafts"],
		["relative path", "./notes", "./drafts"],
		["parent path", "../notes", "../drafts"],
		["nested path", "docs/api/intro", "docs/api/outro"],
		["file name", "report.md", "summary.md"],
		["quoted literal", '"Alpha"', '"Gamma"'],
		["smart-quoted literal", "“Alpha”", "“Gamma”"],
		["markdown literal", '"**Alpha**"', '"**Gamma**"'],
		["backtick literal", "`Alpha`", "`Gamma`"],
	])("a new %s starts new work", (_kind, first, next) => {
		const values = drift(first, next);
		expect(blockers(values)).toEqual([null, null, "1@100", null]);
		expect(blockers(values, { ...product, contextGuards: false })).toEqual([
			null,
			null,
			"1@100",
			"1@100",
		]);
	});

	it.each([
		["six-digit hex word", "abcdef", "abcdeb"],
		["65-letter hex word", "f".repeat(65), "e".repeat(65)],
		["digits without letters", "1234567", "7654321"],
		["leading underscore", "_alpha", "_gamma"],
		["trailing underscore", "alpha_", "gamma_"],
		["one-slash path", "docs/alpha", "docs/gamma"],
		["long suffix", "report.abcdefghijklm", "report.nopqrstuvwxyz"],
		["plain word", "Alpha", "Gamma"],
		["lowercase quoted word", '"alpha"', '"gamma"'],
		["quoted digits", '"123"', '"456"'],
		["bold lowercase quoted word", '"**alpha**"', '"**gamma**"'],
		["milliseconds", "10ms", "20ms"],
		["timestamp", "2026-01-02T10:00:00Z", "2026-02-03T11:30:00Z"],
		["meridian", "5 pm", "7 pm"],
		["clock with meridian", "10:30pm", "11:45pm"],
		["ordinal", "1st", "3rd"],
	])("a changed %s is not identity", (_kind, first, next) => {
		expect(blockers(drift(first, next))).toEqual([
			null,
			null,
			"1@100",
			"1@100",
		]);
	});

	it.each([
		["shrinking range", "B1-B3", "B1-B2"],
		["listed members", "B1 B2 B3", "B1 B2"],
		["spelled range", "B1 to B3", "B1 to B2"],
		["range without a repeated prefix", "B1-3", "B1-2"],
		["dash range", "B1–B3", "B1–B2"],
	])("a family that loses members through a %s starts new work", (_kind, first, next) => {
		expect(blockers(drift(first, next))).toEqual([null, null, "1@100", null]);
	});

	it.each([
		["reversed range", "B3-B1", "B1 B2 B3"],
		["range over 101 members", "B1-B102", "B1-B102 B50"],
	])("a %s is not expanded into members", (_kind, first, next) => {
		expect(blockers(drift(first, next))).toEqual([null, null, "1@100", null]);
	});

	it("a family prefix longer than twelve letters is not a family", () => {
		const values = drift("abcdefghijklm1 abcdefghijklm2", "abcdefghijklm1");
		expect(blockers(values)).toEqual([null, null, "1@100", "1@100"]);
	});

	it("two one-member family observations do not split a segment once both are known", () => {
		expect(
			blockers(
				[prose("for B1"), prose("for B2"), prose("for B1"), prose("for B1")],
				{ minChecks: 2 },
			),
		).toEqual([null, null, "2@200", "2@200"]);
	});

	it.each([
		["copula", "Calibration is ready.", "Calibration is not ready."],
		["past copula", "The tests were passing.", "The tests were not passing."],
		[
			"perfect copula",
			"Staging has been green.",
			"Staging has been not green.",
		],
		[
			"subject after a comma",
			"Meanwhile, staging is ready.",
			"Meanwhile, staging is not ready.",
		],
	])("a flipped %s polarity starts new work", (_kind, first, next) => {
		expect(blockers(drift(first, next, sentence))).toEqual([
			null,
			null,
			"1@100",
			null,
		]);
	});

	it.each([
		[
			"qualified clause",
			"No reviewer: calibration is ready.",
			"No reviewer: calibration is not ready.",
		],
		[
			"contradictory clause",
			"Calibration is ready; calibration is not ready.",
			"Calibration is not ready.",
		],
		[
			"stop-word predicate",
			"Calibration is the gate.",
			"Calibration is not the gate.",
		],
		["stop-word subject only", "It is ready.", "It is not ready."],
		["numeric subject", "42 is ready.", "42 is not ready."],
		[
			"stop-word subject after a comma",
			"Staging, it is ready.",
			"Staging, it is not ready.",
		],
		[
			"stop-word subject after a colon",
			"Staging: it is ready.",
			"Staging: it is not ready.",
		],
		[
			"stop-word subject after a semicolon",
			"Staging;it is ready.",
			"Staging;it is not ready.",
		],
		[
			"stop-word subject in parentheses",
			"Staging (it is ready).",
			"Staging (it is not ready).",
		],
		[
			"stop-word subject after parentheses",
			"Staging (review) it is ready.",
			"Staging (review) it is not ready.",
		],
	])("a %s carries no polarity", (_kind, first, next) => {
		expect(blockers(drift(first, next, sentence))).toEqual([
			null,
			null,
			"1@100",
			"1@100",
		]);
	});

	it("a subject skips trailing stop words back to the last ordinary word", () => {
		const values = drift(
			"Calibration of it is ready.",
			"Calibration of it is not ready.",
			sentence,
		);
		expect(blockers(values)).toEqual([null, null, "1@100", null]);
	});

	it.each([
		["missing", null],
		["blank", "  "],
		["stop words only", "the and"],
		["single letters", "a b c"],
	])("a %s reason ends the run without a verdict", (_kind, reason) => {
		expect(
			blockers([prose("x"), prose("x"), prose("x"), reason, prose("x")]),
		).toEqual([null, null, "1@100", null, null]);
	});
});

describe("stuck detector contracts", () => {
	it.each([
		{ threshold: -0.1 },
		{ threshold: 1.1 },
		{ threshold: Number.NaN },
		{ threshold: 0.5, continuationThreshold: 0.6 },
		{ continuationThreshold: -0.1 },
		{ minChecks: 2.5 },
		{ minChecks: 1 },
		{ maxGapMs: -1 },
		{ maxGapMs: Number.NaN },
	] satisfies Options[])("rejects options %j", (options) => {
		expect(() => detectStuck([], options)).toThrow(
			new RangeError("Invalid stuck detector options"),
		);
	});

	it.each([
		{ threshold: 0, continuationThreshold: 0 },
		{ threshold: 1, continuationThreshold: 1 },
		{ minChecks: 2, maxGapMs: 0 },
	] satisfies Options[])("accepts boundary options %j", (options) => {
		expect(detectStuck([], options)).toEqual({
			stuck: null,
			runs: [],
			verdicts: [],
		});
	});

	it.each([
		["fractional iteration", [{ iteration: 1.5, at: 100, reason: "x" }]],
		["unsafe iteration", [{ iteration: 2 ** 53, at: 100, reason: "x" }]],
		["infinite time", [{ iteration: 1, at: Infinity, reason: "x" }]],
		[
			"repeated iteration",
			[
				{ iteration: 1, at: 100, reason: "x" },
				{ iteration: 1, at: 200, reason: "x" },
			],
		],
		[
			"backwards time",
			[
				{ iteration: 1, at: 200, reason: "x" },
				{ iteration: 2, at: 100, reason: "x" },
			],
		],
	] satisfies [string, Check[]][])("rejects a %s", (_kind, history) => {
		expect(() => detectStuck(history)).toThrow(
			new RangeError(
				"Checks must be ordered, with unique integer iterations and finite timestamps",
			),
		);
	});

	it("a time gap over maxGapMs ends the run and an equal gap does not", () => {
		const reason = prose("x");
		const history = (gap: number) =>
			[0, 100, 100 + gap].map((at, index) => ({
				iteration: index + 1,
				at,
				reason,
			}));
		const options = { minChecks: 2, maxGapMs: 150 };
		expect(detectStuck(history(150), options).stuck?.count).toBe(3);
		expect(detectStuck(history(151), options).verdicts).toEqual([
			{ iteration: 1, stuck: false, blockerId: null },
			{ iteration: 2, stuck: true, blockerId: "1@0" },
			{ iteration: 3, stuck: false, blockerId: null },
		]);
	});

	it("reasons too long or too rich to cache read the same as short ones", () => {
		const long = `${prose("x")} ${"pending ".repeat(700)}`;
		expect(long.length).toBeGreaterThan(4_096);
		const letters = (n: number) =>
			String.fromCharCode(97 + (n % 26)) +
			String.fromCharCode(97 + Math.floor(n / 26));
		const rich = Array.from(
			{ length: 60 },
			(_, n) => `${letters(n)}1-${letters(n)}100`,
		).join(" ");
		expect(rich.length).toBeLessThan(4_096);
		for (const reason of [long, rich]) {
			expect(
				detectStuck(checks([reason, reason, reason]), product).stuck,
			).toEqual({
				since: 100,
				sinceIteration: 1,
				count: 3,
				blocker: reason,
			});
		}
	});

	it("evicting cached reasons does not change later verdicts", () => {
		const history = checks([prose("x"), prose("y"), prose("x")]);
		const before = detectStuck(history, product);
		detectStuck(
			checks(Array.from({ length: 4_200 }, (_, n) => `distinct evidence ${n}`)),
		);
		expect(detectStuck(history, product)).toEqual(before);
	});
});

// mulberry32: a small seeded generator, so the corpus is the same on every run.
const random = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
const bases = [
	"The synthetic release is blocked because review approval is missing.",
	"Synthetic review approval remains missing, so the release is blocked.",
	"Database migration completed; preparing documentation preview.",
	"Calibration is ready. The measurement review remains blocked.",
	"It is not ready and the deploy was halted.",
	"No tests are failing, but the deploy is not approved.",
];
const details = [
	"for abc1234",
	"for def5678",
	"for abcdefa",
	"for abcdef",
	`hash ${"0123456789abcdef".repeat(4)}`,
	`hash ${"0123456789abcdef".repeat(4)}0`,
	"in samples/alpha.csv",
	"in samples/beta.csv",
	"at /srv/app",
	"at ~/notes",
	"at ./notes",
	"at ../notes",
	"under docs/api/intro",
	"under docs/api",
	"see report.md",
	"see report.verylongextension1",
	"via foo_bar",
	"via foo__baz",
	"via _private",
	"via trailing_",
	"via snake_1",
	'named "Alpha"',
	'named "alpha"',
	"named “Gamma”",
	"named ‘Beta’",
	"named `Delta`",
	'named "**Bold**"',
	'named "123"',
	"release v1.2.3",
	"release v2.3.4",
	"Batch7",
	"Batch8",
	"samples B1-B3",
	"samples B1-B2",
	"samples B3-B1",
	"samples B1 to B4",
	"steps step1-step200",
	"samples B1 B2",
	"item abcdefghijklm1",
	"after 10ms",
	"after 20ms",
	"on 2026-01-02T10:00:00Z",
	"at 10:30pm",
	"at 5 pm",
	"on the 1st",
	"on the 3rd",
	"using 128 MB",
	"Calibration is not ready.",
	"Calibration is ready.",
	"The gate is open, the gate is not open.",
	"Without approval the gate is closed.",
	"The tests were passing.",
	"The tests were not passing.",
	"x",
	"",
];
const separators = [" ", ". ", "; ", "\n", ", "];
const optionSets: Options[] = [
	{},
	{ minChecks: 3 },
	{ minChecks: 3, contextGuards: false },
	{ threshold: 0.3 },
	{ threshold: 0.8, continuationThreshold: 0.2 },
	{ maxGapMs: 150 },
	{ minChecks: 4, threshold: 0.45 },
];

function corpus() {
	const next = random(20_261_210);
	const pick = <T>(items: readonly T[]): T =>
		items[Math.floor(next() * items.length)] as T;
	return Array.from({ length: 400 }, (_, index) => {
		const palette = [pick(details), pick(details), pick(details)];
		let base = pick(bases);
		let iteration = 0;
		let at = 0;
		const history: Check[] = Array.from(
			{ length: 1 + Math.floor(next() * 10) },
			() => {
				iteration += next() < 0.07 ? 2 : 1;
				at += Math.floor(next() * 300);
				if (next() < 0.15) base = pick(bases);
				const roll = next();
				const reason =
					roll < 0.08
						? null
						: roll < 0.11
							? "  "
							: roll < 0.13
								? "the and"
								: [
										base,
										...palette
											.slice(0, Math.floor(next() * 3))
											.map((detail) => pick(separators) + detail),
									].join("");
				return { iteration, at, reason };
			},
		);
		return { history, options: optionSets[index % optionSets.length] };
	});
}

describe("stuck detector corpus", () => {
	it("keeps every verdict, run, representative reason and summary input", () => {
		const results = corpus().map(({ history, options }, index) => {
			const tracker = createGoalStuckTracker();
			const summary = {
				sessionId: `session-${index}`,
				goal: { setAt: 0, condition: "Ship the release" },
				lifecycle: { status: "active" as const },
				checks: history,
				model: "model",
			};
			return [
				detectStuck(history, options),
				detectGoalStuck(history),
				history.map((check) => tracker.add(check)),
				goalSummaryKey(summary),
				goalSummaryPrompt(summary),
			] as const;
		});
		const runs = results.flatMap(([result]) => result.runs);
		expect(runs.length).toBeGreaterThan(100);
		expect(
			createHash("sha256").update(JSON.stringify(results)).digest("hex"),
		).toBe("ee1ae1244a96e3a94ef0a8d2c0ed19ff814391cc8455b83f0a950b16c340c688");
	});
});
