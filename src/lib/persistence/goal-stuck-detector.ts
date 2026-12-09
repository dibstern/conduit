/** Causal, dependency-free reason-history heuristic. Call separately for each goal identity.
 * Requires strictly increasing iterations and nondecreasing finite millisecond timestamps.
 * Missing/empty reasons and iteration gaps end a segment. No timers or model calls.
 */
export type Check = Readonly<{
	iteration: number;
	at: number;
	reason: string | null;
}>;
export type Stuck = {
	since: number;
	sinceIteration: number;
	count: number;
	blocker: string;
};
export type Run = Stuck & {
	id: string;
	until: number;
	untilIteration: number;
	detectedAt: number;
	detectedIteration: number;
};
export type Verdict = {
	iteration: number;
	stuck: boolean;
	blockerId: string | null;
};
export type Result = { stuck: Stuck | null; runs: Run[]; verdicts: Verdict[] };
export type Options = {
	threshold?: number;
	minChecks?: number;
	maxGapMs?: number;
	continuationThreshold?: number;
	contextGuards?: boolean;
};

type Vector = {
	keys: string[];
	inverseNorm: number;
	identifiers: Set<string>;
	groups: Map<string, Set<string>>;
	polarities: Map<string, boolean>;
};
// Generic English function words only. Negation remains in the similarity input.
const stop = new Set(
	"a an the and or but if then than to of in on at as is are was were be been being it its this that these those with by for from has have had do does did only also all both which so into".split(
		" ",
	),
);
const identifierTokens =
	/(?:~?\/|\.\.?\/)?[a-zA-Z0-9_]+(?:[./*-][a-zA-Z0-9_*]+)*/g;
const similarityTokens = /[a-z0-9]+(?:[._/-][a-z0-9]+)*/g;
const letter = /[a-z]/;
const suffix = /\.[a-zA-Z][a-zA-Z0-9]{0,11}$/;
const hexToken = /^[0-9a-fA-F]{7,64}$/;
const mixedToken = /[a-zA-Z]\d|\d[a-zA-Z]/;
const symbolToken = /[a-zA-Z]_[a-zA-Z_]/;
// Rooted or relative, or at least two separators.
const pathToken = /^(?:~?\/|\.\.?\/)|\/.*\//;
const familyToken = /^([a-zA-Z]{1,12})\d+$/;
const literalTokens =
	/(?:^|[\s(])(["'`])([^\s"'`]{1,80})\1(?=$|[\s.,:;!?)]|\*)/g;
const clauses = /(?<=[.!?;])\s+|\n/;
const qualifying = /\b(?:no|without)\b/;
const copulas =
	/\b(?:is|are|was|were|has been|have been|had been)\s+(not\s+)?([a-z]+)\b/g;
const subjectTokens = /[a-z0-9_]+(?:[./*-][a-z0-9_*]+)*/g;
const subjectBoundaries = [",", ";", ":", "(", ")"];
const ordinary = /^[a-z]{2,}$/;
const singleQuotes = /[’‘]/g,
	doubleQuotes = /[“”]/g;
const dates =
	/\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?\b/g;
const meridians = /\b\d{1,2}\s*[ap]m\b/gi;
const ordinals = /\b\d+(?:st|nd|rd|th)\b/gi;
const clocks = /\b\d{1,2}:\d\d(?::\d\d)?(?:\s*[ap]m)?\b/gi;
const quantities =
	/\b\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|weeks?|months?|years?|bytes?|[kmgt]i?b|hz|khz|mhz|ghz|%)\b/gi;
const ranges = /\b([a-zA-Z]{1,12})(\d+)\s*(?:[-–—]|\bto\b)\s*(?:\1)?(\d+)\b/g;
const asciiLetter = /[a-zA-Z]/,
	lowercase = /^[a-z]+$/,
	markdown = /^\*+|\*+$/g;
// Only immutable extraction is shared. Bound entries and retained UTF-16 units;
// oversized reasons/features bypass the cache without changing extraction.
const memo = new Map<string, { value: Vector; weight: number }>();
let memoWeight = 0;
const memoLimit = 4 * 1024 * 1024;
function extract(reason: string): Vector {
	const cached = memo.get(reason);
	if (cached) return cached.value;
	const value = vector(reason);
	if (reason.length > 4096) return value;
	const weight = retainedUnits(reason, value);
	if (weight <= 65536) remember(reason, value, weight);
	return value;
}

function retainedUnits(reason: string, value: Vector): number {
	let weight =
		reason.length +
		value.keys.length +
		value.identifiers.size +
		value.polarities.size;
	for (const token of value.keys) weight += token.length;
	for (const id of value.identifiers) weight += id.length;
	for (const [family, ids] of value.groups) {
		weight += family.length + ids.size;
		for (const id of ids) weight += id.length;
	}
	for (const predicate of value.polarities.keys()) weight += predicate.length;
	return weight;
}

function remember(reason: string, value: Vector, weight: number) {
	while (memo.size >= 4096 || memoWeight + weight > memoLimit) {
		const oldest = memo.entries().next().value;
		if (!oldest) break;
		memoWeight -= oldest[1].weight;
		memo.delete(oldest[0]);
	}
	memo.set(reason, { value, weight });
	memoWeight += weight;
}

function vector(reason: string): Vector {
	// Quantities never supply identity, including quantities inside quotations.
	const stable = reason
		.normalize("NFKC")
		.replace(singleQuotes, "'")
		.replace(doubleQuotes, '"')
		.replace(dates, " ")
		.replace(meridians, " ")
		.replace(ordinals, " ")
		.replace(clocks, " ")
		.replace(quantities, " ");
	const expanded = stable.replace(ranges, expandRange);
	const { identifiers, groups } = tokenIdentity(expanded);
	for (const literal of quotedLiterals(stable)) identifiers.add(literal);
	const keys = similarityKeys(expanded);
	return {
		keys,
		inverseNorm: 1 / Math.sqrt(keys.length),
		identifiers,
		groups,
		polarities: polarities(stable),
	};
}

/** "B1-B3" and "B1 to 3" list their members; reversed or long ranges stay as written. */
function expandRange(
	whole: string,
	prefix: string,
	left: string,
	right: string,
): string {
	const start = Number(left),
		end = Number(right);
	if (end < start || end - start > 100) return whole;
	return Array.from(
		{ length: end - start + 1 },
		(_, i) => `${prefix}${start + i}`,
	).join(" ");
}

/** Tokens that name specific things, and the members of each letters-then-digits family. */
function tokenIdentity(text: string) {
	const identifiers = new Set<string>();
	const groups = new Map<string, Set<string>>();
	for (const token of text.match(identifierTokens) ?? []) {
		if (isIdentifier(token)) identifiers.add(token);
		const family = familyToken.exec(token)?.[1];
		if (family !== undefined)
			groups.set(family, (groups.get(family) ?? new Set()).add(token));
	}
	return { identifiers, groups };
}

/** A hash, mixed letters and digits, a snake_case symbol or a path, as opposed to a word. */
const isIdentifier = (token: string) =>
	asciiLetter.test(token) &&
	(hexToken.test(token) ||
		mixedToken.test(token) ||
		symbolToken.test(token) ||
		pathToken.test(token) ||
		suffix.test(token));

// Short literal values only, not arbitrary quotations of changing prose.
// Lowercase prose words stay in similarity; structured or case-marked literals are IDs.
function quotedLiterals(text: string): string[] {
	return [...text.matchAll(literalTokens)]
		.map((match) => (match[2] ?? "").replace(markdown, ""))
		.filter((literal) => asciiLetter.test(literal) && !lowercase.test(literal));
}

// Track polarity by a syntactically selected subject and predicate, with no domain vocabulary.
// Ignore contradictory predicates within a check and clauses qualifying evidence.
function polarities(text: string): Map<string, boolean> {
	const observed = new Map<string, Set<boolean>>();
	for (const clause of text.toLowerCase().split(clauses))
		for (const [predicate, positive] of assertions(clause))
			observed.set(
				predicate,
				(observed.get(predicate) ?? new Set()).add(positive),
			);
	const consistent = new Map<string, boolean>();
	for (const [predicate, values] of observed)
		if (values.size === 1) consistent.set(predicate, values.has(true));
	return consistent;
}

/** "subject:predicate" for each copula in a clause, and whether it is affirmed. */
function assertions(clause: string): [string, boolean][] {
	if (qualifying.test(clause)) return [];
	return [...clause.matchAll(copulas)].flatMap((match): [string, boolean][] => {
		const subject = copulaSubject(clause.slice(0, match.index));
		const predicate = match[2] ?? "";
		return subject && !stop.has(predicate)
			? [[`${subject}:${predicate}`, !match[1]]]
			: [];
	});
}

/** The last ordinary word before a copula, within its phrase. */
function copulaSubject(prefix: string): string | undefined {
	const boundary = Math.max(
		...subjectBoundaries.map((mark) => prefix.lastIndexOf(mark)),
	);
	return (prefix.slice(boundary + 1).match(subjectTokens) ?? [])
		.reverse()
		.find((word) => ordinary.test(word) && !stop.has(word));
}

function similarityKeys(text: string): string[] {
	const unique = new Set<string>();
	for (const token of text.toLowerCase().match(similarityTokens) ?? []) {
		if (token.length > 1 && letter.test(token) && !stop.has(token))
			unique.add(token);
	}
	return [...unique];
}

/** The highest-scoring item; an earlier item wins ties within 1e-12. */
function earliestBest<T>(
	items: Iterable<T>,
	score: (item: T) => number,
): T | undefined {
	let best = -Infinity;
	let winner: T | undefined;
	for (const item of items) {
		const value = score(item);
		if (value > best + 1e-12) {
			best = value;
			winner = item;
		}
	}
	return winner;
}

function medoid(checks: readonly Check[]): Vector | undefined {
	const values = checks.map((check) => extract(check.reason ?? ""));
	const sum = new Map<string, number>();
	for (const value of values)
		for (const key of value.keys)
			sum.set(key, (sum.get(key) ?? 0) + value.inverseNorm);
	return earliestBest(
		values,
		(value) =>
			value.keys.reduce((total, key) => total + (sum.get(key) ?? 0), 0) *
			value.inverseNorm,
	);
}

type Settings = Required<Options> & { retainHistory: boolean };

function resolveSettings(options: Options, retainHistory: boolean): Settings {
	const threshold = options.threshold ?? 0.55;
	const settings = {
		threshold,
		minChecks: options.minChecks ?? 2,
		maxGapMs: options.maxGapMs ?? Infinity,
		continuationThreshold: options.continuationThreshold ?? threshold * 0.8,
		contextGuards: options.contextGuards ?? true,
		retainHistory,
	};
	if (!validSettings(settings))
		throw new RangeError("Invalid stuck detector options");
	return settings;
}

const validSettings = (settings: Settings) =>
	settings.threshold >= 0 &&
	settings.threshold <= 1 &&
	settings.continuationThreshold >= 0 &&
	settings.continuationThreshold <= settings.threshold &&
	Number.isInteger(settings.minChecks) &&
	settings.minChecks >= 2 &&
	settings.maxGapMs >= 0;

const someMissing = (ids: Iterable<string>, from: ReadonlySet<string>) =>
	[...ids].some((id) => !from.has(id));

/** A family whose members differ, among those where either side has at least `minSize`. */
const changedFamily = (
	before: ReadonlyMap<string, ReadonlySet<string>>,
	after: ReadonlyMap<string, ReadonlySet<string>>,
	minSize: number,
) =>
	[...after].some(([family, ids]) => {
		const prior = before.get(family);
		return (
			prior !== undefined &&
			Math.max(prior.size, ids.size) >= minSize &&
			(prior.size !== ids.size || someMissing(prior, ids))
		);
	});

const flipsPolarity = (
	before: ReadonlyMap<string, boolean>,
	after: ReadonlyMap<string, boolean>,
) =>
	[...after].some(
		([predicate, positive]) =>
			before.has(predicate) && before.get(predicate) !== positive,
	);

type Prior = {
	run: Run;
	medoid: Vector;
	identifiers: ReadonlySet<string>;
};

/** Whether a new segment's central reason still describes the previous blocker. */
function continuesRun(prior: Prior, value: Vector, settings: Settings) {
	const keys = new Set(prior.medoid.keys);
	const similarity =
		value.keys.filter((key) => keys.has(key)).length *
		value.inverseNorm *
		prior.medoid.inverseNorm;
	if (similarity < settings.continuationThreshold) return false;
	if (!settings.contextGuards) return true;
	// Added detail may describe the same blocker. Replacing an identifier with
	// a never-observed one supplies evidence of different work.
	return !(
		(someMissing(value.identifiers, prior.identifiers) &&
			someMissing(prior.medoid.identifiers, value.identifiers)) ||
		changedFamily(prior.medoid.groups, value.groups, 1) ||
		flipsPolarity(prior.medoid.polarities, value.polarities)
	);
}

type Member = { check: Check; keys: number[]; inverseNorm: number };

/** Consecutive similar checks: the sum of their unit vectors and the context they observed. */
class Segment {
	readonly members: Member[] = [];
	readonly recent: Check[] = [];
	count = 0;
	first: Check | undefined;
	confirmed: Run | null = null;
	readonly #vocabulary = new Map<string, number>();
	readonly #sum: number[] = [];
	#sumSquared = 0;
	readonly #groups = new Map<string, Set<string>>();
	readonly #polarities = new Map<string, boolean>();

	/** Cosine similarity to the centroid. */
	similarity(value: Vector): number {
		let dot = 0;
		for (const token of value.keys) {
			const id = this.#vocabulary.get(token);
			if (id !== undefined) dot += this.#sum[id] ?? 0;
		}
		return (dot * value.inverseNorm) / Math.sqrt(this.#sumSquared);
	}

	/** Whether `value` changes a multi-member family or flips a predicate seen here. */
	contradicts(value: Vector): boolean {
		return (
			changedFamily(this.#groups, value.groups, 2) ||
			flipsPolarity(this.#polarities, value.polarities)
		);
	}

	add(check: Check, value: Vector, settings: Settings) {
		const keys = value.keys.map((token) =>
			this.#accumulate(token, value.inverseNorm),
		);
		if (!this.count) this.first = check;
		this.count++;
		this.recent.push(check);
		if (this.recent.length > settings.minChecks) this.recent.shift();
		if (settings.retainHistory)
			this.members.push({ check, keys, inverseNorm: value.inverseNorm });
		for (const [family, ids] of value.groups) this.#groups.set(family, ids);
		for (const [predicate, positive] of value.polarities)
			this.#polarities.set(predicate, positive);
	}

	/** The retained member nearest the centroid; the common denominator is omitted. */
	central(): Member | undefined {
		return earliestBest(
			this.members,
			(member) =>
				member.keys.reduce((score, id) => score + (this.#sum[id] ?? 0), 0) *
				member.inverseNorm,
		);
	}

	#accumulate(token: string, weight: number): number {
		let id = this.#vocabulary.get(token);
		if (id === undefined) {
			id = this.#vocabulary.size;
			this.#vocabulary.set(token, id);
			this.#sum.push(0);
		}
		const old = this.#sum[id] ?? 0,
			next = old + weight;
		this.#sum[id] = next;
		this.#sumSquared += next * next - old * old;
		return id;
	}
}

/** Pure online segmentation. Centroid = sum of unit vectors of the observed segment.
 * A central observed reason minimises summed cosine distance within the latest segment.
 * This computes the exact cosine medoid in O(total tokens), without a pairwise matrix.
 */
class StuckDetector {
	readonly #settings: Settings;
	readonly #runs: Run[] = [];
	readonly #verdicts: Verdict[] = [];
	#segment = new Segment();
	#known = new Set<string>();
	#prior: Prior | null = null;
	#previous: Check | undefined;

	constructor(options: Options = {}, retainHistory = true) {
		this.#settings = resolveSettings(options, retainHistory);
	}

	get first() {
		return this.#segment.first;
	}

	get current() {
		return this.#segment.confirmed;
	}

	add(check: Check) {
		this.#assertFollows(check);
		if (this.#interrupts(check)) this.#finish();
		this.#previous = check;
		const value = check.reason?.trim() ? extract(check.reason) : undefined;
		if (!value?.keys.length) {
			this.#finish();
			this.#record(check);
			return;
		}
		if (this.#segment.count && this.#breaks(value)) this.#finish(true);
		this.#segment.add(check, value, this.#settings);
		for (const id of value.identifiers) this.#known.add(id);
		if (this.#segment.count >= this.#settings.minChecks) this.#confirm(check);
		this.#record(check);
	}

	result(): Result {
		const current = this.#segment.confirmed;
		this.#finish();
		return {
			stuck: current
				? {
						since: current.since,
						sinceIteration: current.sinceIteration,
						count: current.count,
						blocker: current.blocker,
					}
				: null,
			runs: this.#runs,
			verdicts: this.#verdicts,
		};
	}

	#assertFollows(check: Check) {
		const previous = this.#previous;
		if (
			!Number.isSafeInteger(check.iteration) ||
			!Number.isFinite(check.at) ||
			(previous &&
				(check.iteration <= previous.iteration || check.at < previous.at))
		) {
			throw new RangeError(
				"Checks must be ordered, with unique integer iterations and finite timestamps",
			);
		}
	}

	#interrupts(check: Check) {
		const previous = this.#previous;
		return (
			previous !== undefined &&
			(check.iteration !== previous.iteration + 1 ||
				check.at - previous.at > this.#settings.maxGapMs)
		);
	}

	// Previously observed identifiers remain context across inferred boundaries.
	// Missing reasons or explicit gaps clear them; incidental old details do not
	// repeatedly reset a newly anchored run. This cannot detect every role reuse.
	#breaks(value: Vector) {
		const { threshold, continuationThreshold, contextGuards } = this.#settings;
		const floor = this.#segment.confirmed ? continuationThreshold : threshold;
		return (
			this.#segment.similarity(value) < floor ||
			(contextGuards &&
				(someMissing(value.identifiers, this.#known) ||
					this.#segment.contradicts(value)))
		);
	}

	#confirm(check: Check) {
		const run = (this.#segment.confirmed ??=
			this.#resumed() ?? this.#opened(check));
		run.count = check.iteration - run.sinceIteration + 1;
		run.until = check.at;
		run.untilIteration = check.iteration;
	}

	/** The previous run, when this segment's central reason continues it. */
	#resumed() {
		const central = medoid(this.#segment.recent);
		const prior = this.#prior;
		return central && prior && continuesRun(prior, central, this.#settings)
			? prior.run
			: undefined;
	}

	#opened(check: Check): Run {
		const first = this.#segment.first ?? check;
		const run = {
			id: `${first.iteration}@${first.at}`,
			since: first.at,
			sinceIteration: first.iteration,
			count: this.#segment.count,
			blocker: first.reason ?? "",
			until: check.at,
			untilIteration: check.iteration,
			detectedAt: check.at,
			detectedIteration: check.iteration,
		};
		if (this.#settings.retainHistory) this.#runs.push(run);
		return run;
	}

	#record(check: Check) {
		if (!this.#settings.retainHistory) return;
		const confirmed = this.#segment.confirmed;
		this.#verdicts.push({
			iteration: check.iteration,
			stuck: confirmed !== null,
			blockerId: confirmed?.id ?? null,
		});
	}

	#finish(preserveIdentifiers = false) {
		const { confirmed } = this.#segment;
		const representative = confirmed && this.#segment.central();
		if (representative) confirmed.blocker = representative.check.reason ?? "";
		this.#prior = this.#nextPrior(
			preserveIdentifiers,
			medoid(this.#segment.recent),
		);
		this.#segment = new Segment();
		if (!preserveIdentifiers) this.#known = new Set();
	}

	// Short segments may bridge wording changes only while they independently
	// describe the previous blocker; unrelated progress must break the link.
	#nextPrior(preserveIdentifiers: boolean, central: Vector | undefined) {
		if (!preserveIdentifiers || !central) return null;
		const { confirmed } = this.#segment;
		if (confirmed)
			return {
				run: confirmed,
				medoid: central,
				identifiers: new Set(this.#known),
			};
		const prior = this.#prior;
		return prior && continuesRun(prior, central, this.#settings) ? prior : null;
	}
}

export function detectStuck(
	checks: readonly Check[],
	options: Options = {},
): Result {
	const detector = new StuckDetector(options);
	for (const check of checks) detector.add(check);
	return detector.result();
}
export default detectStuck;

const goalOptions = { minChecks: 3, threshold: 0.55 };
const goalReasonLimit = 4_096;

/** Projection needs the run bounds/count, not historical verdicts or full medoids.
 * The centroid and identifier context have no finite lookback, so retain those
 * statistics and a minChecks-sized medoid window without retaining row history.
 */
export function createGoalStuckTracker() {
	const detector = new StuckDetector(goalOptions, false);
	let at = -Infinity;
	let since = 0;
	let segmentSince = 0;
	let sinceIteration: number | undefined;
	let invalid = false;
	return {
		add(check: Check): { since: number; lastAt: number; count: number } | null {
			if (invalid) return null;
			try {
				at = Math.max(at, check.at);
				detector.add({
					...check,
					at,
					reason: check.reason?.slice(0, goalReasonLimit) ?? null,
				});
				if (detector.first?.iteration === check.iteration)
					segmentSince = check.at;
				if (
					detector.current &&
					detector.current.sinceIteration !== sinceIteration
				) {
					sinceIteration = detector.current.sinceIteration;
					since = segmentSince;
				}
				return detector.current
					? { since, lastAt: check.at, count: detector.current.count }
					: null;
			} catch {
				// One invalid imported prefix invalidates every subsequent verdict too.
				invalid = true;
				return null;
			}
		},
	};
}

/** Production boundary shared by projection and summary generation. */
export function detectGoalStuck(checks: readonly Check[]): Result {
	try {
		let at = -Infinity;
		return detectStuck(
			checks.map((check) => {
				// Iteration owns chronology; leave persisted/display timestamps untouched.
				at = Math.max(at, check.at);
				// Real reasons are about 1.5 KB; cap pathological parser work without changing normal evidence.
				return {
					...check,
					at,
					reason: check.reason?.slice(0, goalReasonLimit) ?? null,
				};
			}),
			goalOptions,
		);
	} catch {
		// Imported/old histories can violate ordering. Never stall projection or reuse a run key.
		return {
			stuck: null,
			runs: [],
			verdicts: checks.map(({ iteration }) => ({
				iteration,
				stuck: false,
				blockerId: null,
			})),
		};
	}
}
