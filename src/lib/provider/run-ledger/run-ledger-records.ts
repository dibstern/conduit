/**
 * The ledger's stored shape (AMENDMENT-2026-12-09-DECIDED-RECORDS.md "Stored shape"): one Schema per
 * record kind, the Book assembled from them, and the two operations over records that hold no rule,
 * the diff decide returns and the upsert evolve applies.
 */
import { Effect, Schema } from "effect";
import {
	Consumption,
	EndReason,
	Evidence,
	InterruptBy,
	Label,
	type ProviderKind,
	RunEffect,
	RunOutcome,
	SendToken,
	Server,
	TaskKey,
	TaskRunOutcome,
	TaskRunReason,
	Transport,
} from "./run-ledger-model.js";

const mutable = Schema.mutableKey;
const optional = <S extends Schema.Top>(schema: S) =>
	Schema.mutableKey(Schema.optional(schema));
const list = <S extends Schema.Top>(schema: S) =>
	Schema.mutable(Schema.Array(schema));
const At = Schema.Struct({ at: Schema.Number, opened: Schema.Number });

/** 3.6 reached test. */
const Value = Schema.Literals(["never", "possibly", "reached"]);
export type Value = typeof Value.Type;

const Tx = Schema.Struct({
	/** A control's claim is bound at its first outcome naming its transmission (3.4). */
	token: optional(SendToken),
	seq: Schema.Number,
	/** A control's claim number, per row from 1 (3.4, CONTRACT.md 449-455). */
	n: Schema.optional(Schema.Number),
	/** Its send's address, or the runner its run.dispatched names; null while pending (L2). */
	label: mutable(Schema.NullOr(Label)),
	runnerId: mutable(Schema.NullOr(Schema.String)),
	transport: mutable(Transport),
	consumption: mutable(Consumption),
	/** A runner-held try that ended before any hold (3.4): never handed over. */
	unheld: Schema.Boolean,
	notSent: mutable(Schema.Boolean),
	/** run.released: the runner returned the hold unconsumed (4.11). */
	released: mutable(Schema.Boolean),
	/** D48: a rejected resume's start never reached the agent and starts the next one fresh. */
	resumeRejected: mutable(Schema.Boolean),
	/** Stop's own outcome (4.8, 9): never retried, never fails an input. */
	stopOwn: mutable(Schema.Boolean),
	retryable: mutable(Schema.Boolean),
	permanent: optional(Schema.String),
	retryAt: optional(Schema.Number),
	/** 3.10 lastRefusal: a retryable outcome's code. */
	refusal: optional(Schema.String),
	declined: mutable(Schema.Boolean),
	/** 9: an input_absent finding; a later acceptance beats it. */
	absent: mutable(Schema.Boolean),
	/** A result answered it (3.8 5C: proof after an unknown delivery). */
	resulted: mutable(Schema.Boolean),
	/** L1 item 1, 3.4: its coverage, recorded whatever its tries got, so after its work ended too (3.8 reason 2.3). */
	covered: optional(Schema.Literals(["process_lost", "session_ended"])),
	/** The first delivery-recovery probe's deadline (3.7, D20). */
	recovery: optional(At),
	/** Its answers, the evidence section 9's work-ended column reads. */
	answers: list(Evidence),
	/** D52: sealed at its first closing fact, reading its value then. */
	sealed: optional(Schema.Struct({ value: Value, unconsumed: Schema.Boolean })),
	/**
	 * Why its work ended (3.5): its evidence, main's terminal (D59), coverage, an unlaunch or the
	 * ledger stop deadline's alarm (L6).
	 */
	ended: optional(
		Schema.Literals([
			"evidence",
			"main",
			"process_lost",
			"session_ended",
			"dropped",
			"forced",
		]),
	),
	/**
	 * D59: main's terminal ended its Run, but this OpenCode abort or cancel_request (3101-3106), or
	 * this start or steer of an abandoned run (3113-3117), stays a fence member.
	 */
	mainEnded: optional(Schema.Boolean),
	nativeMessageId: optional(Schema.String),
	accounted: mutable(Schema.Boolean),
	/** 8.4 (hyx7k.9): the Restart Note went with it, and its process died unasked before its Run ended. */
	died: optional(Schema.Literal(true)),
});
export type Tx = typeof Tx.Type;

/** A probe's target and what it covers, stored at issue (3.7, 3.12). */
const Probe = Schema.Struct({
	target: Schema.Union([
		Schema.Struct({ tag: Schema.Literal("input"), inputId: Schema.String }),
		Schema.Struct({ tag: Schema.Literal("native_session") }),
	]),
	/** The transmission an input probe recovers. */
	subject: Schema.optional(
		Schema.Struct({ send: Schema.Number, tx: Schema.Number }),
	),
	deadline: optional(At),
	done: mutable(Schema.Boolean),
	/** 3.7: it ended at its cap with no finding. */
	exhausted: optional(Schema.Boolean),
});
export type Probe = typeof Probe.Type;

/**
 * Send (issue decision, 3.3): a start or steer main issues (D60), a Stop's interrupt, an
 * end_session or an answer's deliver_answer main issues under its Control, or a probe or
 * cancel_request decide issues (3.12).
 */
const SendRecord = Schema.Struct({
	seq: Schema.Number,
	effect: RunEffect,
	held: Schema.Boolean,
	commandId: optional(Schema.String),
	/**
	 * Its Run, null for a send no Run reads (an idle Stop's, a Run-less end_session). A pending steer's
	 * moves into the Run its host joins it to (J2, AMENDMENT-2026-11-16).
	 */
	runId: mutable(Schema.NullOr(Schema.String)),
	/** Its execution (3.3). */
	exec: mutable(Schema.Number),
	/** L2 case 3: the current process at issue, null while pending, then resolved once. */
	runnerId: mutable(Schema.NullOr(Schema.String)),
	label: mutable(Schema.NullOr(Label)),
	/** L2 case 2: the seq of the pending start it follows, resolving with it. */
	follows: Schema.optional(Schema.Number),
	/** L2, 3.6: a send of an execution an unlaunch dropped resolves no further. */
	dropped: mutable(Schema.Boolean),
	txs: list(Tx),
	/** 4.3: hold_exhausted settled it failed at the cap. */
	exhausted: mutable(Schema.Boolean),
	probe: optional(Probe),
});
export type Send<Effect extends RunEffect = RunEffect> = Omit<
	typeof SendRecord.Type,
	"effect"
> & { readonly effect: Effect };

/** 3.10: an interaction is its label's, Pending until resolved; the first answer wins. */
const Interaction = Schema.Struct({
	interactionId: Schema.String,
	kind: Schema.Literals(["permission", "question"]),
	label: Label,
	answer: optional(Schema.Unknown),
	/** Its deliver_answer sends, by index. */
	deliveries: list(Schema.Number),
	resolved: mutable(Schema.Boolean),
	/**
	 * 3.10 (AMENDMENT-2026-12-18-PERMISSION-TIMEOUT): a permission's timeout, its ask's time plus
	 * policy.permissionMs; null with no policy. One asked before it was kept is already due.
	 */
	timeout: Schema.NullOr(At).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed({ at: 0, opened: 0 })),
	),
});
export type Interaction = typeof Interaction.Type;

/** D53, 3.9: an admitted input; its reservation is main's first run.requested runId for it. */
const Input = Schema.Struct({
	delivery: Schema.Literals(["queue", "steer"]),
	runId: optional(Schema.String),
	failed: optional(Schema.String),
	reservation: optional(Schema.String),
});
export type Input = typeof Input.Type;

const FoldItem = Schema.Struct({
	seq: Schema.Number,
	outcome: RunOutcome,
	code: Schema.optional(Schema.String),
	retryable: Schema.Boolean,
});
export type FoldItem = typeof FoldItem.Type;

/** Execution (launch decision, 3.3) and its evidence. */
const Exec = Schema.Struct({
	n: Schema.Number,
	evidence: mutable(Schema.Boolean),
	activity: mutable(Schema.Boolean),
	result: mutable(Schema.Boolean),
	afterResult: mutable(Schema.Boolean),
	endEvidence: mutable(Schema.Boolean),
	endedBy: optional(Schema.Literals(["process_lost", "session_ended"])),
	/** 3.7: Settling, fixed at the result; `opened` is the entry that opened it. */
	settle: optional(At),
	/**
	 * D64: the silence deadline of a Launched Run: `floor`, where silence counts from; `checkedAt`,
	 * the last check, so each due posts once; `at` and `opened`, as any deadline; `notices`, the
	 * outstanding notices by row id, until their activity or the next notice withdraws them.
	 */
	silence: optional(
		Schema.Struct({
			floor: Schema.Number,
			checkedAt: Schema.Number,
			at: Schema.Number,
			opened: Schema.Number,
			notices: optional(
				list(
					Schema.Union([
						Schema.Struct({
							subject: Schema.Literal("model"),
							id: Schema.String,
						}),
						// 5dwwx.32.3: a tool's, withdrawn by that tool or, naming one, its subagent.
						Schema.Struct({
							subject: Schema.Literal("tool"),
							id: Schema.String,
							toolId: Schema.String,
							subagent: optional(Schema.String),
						}),
					]),
				),
			),
		}),
	),
	fold: list(FoldItem),
});
export type Exec = typeof Exec.Type;

/** Run (decisions only, 3.3); a wake Run's id is decide's (8.3). */
const Run = Schema.Struct({
	runId: Schema.String,
	origin: Schema.Literals(["input", "wake"]),
	wakeTask: Schema.optional(TaskKey),
	/** 8.3: the labels whose wake executions are this wake Run's, oldest first. */
	wakeLabels: list(Label),
	inputs: list(Schema.String),
	phase: mutable(
		Schema.Literals(["Queued", "Launched", "Interrupting", "Ended"]),
	),
	/** 3.6: a Stop, Run now or end commit asked it to stop; its retries are withdrawn. */
	asked: mutable(Schema.Boolean),
	/** The commit that made it Interrupting. */
	by: optional(InterruptBy),
	exec: mutable(Exec),
	/** 3.6: after an unlaunch, the unlaunching outcome's retryAt (a field, not a deadline). */
	retryAt: optional(Schema.Number),
	/** The Tombstone (3.8). */
	ended: optional(Schema.Struct({ outcome: RunOutcome, reason: EndReason })),
	/** 8.4 (hyx7k.9): the input Conduit wrote that takes the Restart Note to the agent in this Run. */
	noteInputId: Schema.optional(Schema.String),
});
export type Run = typeof Run.Type;

/** 8.3: a label's wake execution, from its turn_started to its own end or coverage. */
const Wake = Schema.Struct({
	label: Label,
	/** A repeat turn_started with no active Run re-arms it under the wake Run (CONTRACT.md 2837-2840). */
	runId: optional(Schema.String),
	/** Its turn_started's issue order; an end_session success covers only work before it (3.4). */
	seq: Schema.Number,
	ended: optional(
		Schema.Literals([
			"result",
			"own",
			"process_lost",
			"session_ended",
			"forced",
		]),
	),
	outcome: optional(FoldItem),
	/** 8.3 (CONTRACT.md 2821-2824): older-label evidence cleared it without authority, so its Run stays. */
	older: optional(Schema.Literal(true)),
});
export type Wake = typeof Wake.Type;

/** 8.5: a native command, a projection of its send. */
const NativeCommandRec = Schema.Struct({
	commandId: Schema.String,
	send: Schema.Number,
	state: mutable(
		Schema.Literals([
			"Sent",
			"Started",
			"Queued",
			"Unconfirmed",
			"Completed",
			"Cancelled",
			"Failed",
		]),
	),
	code: optional(Schema.String),
	/** Time left while the provider reports it queued; the deadline resumes with it (8.5). */
	remaining: mutable(Schema.Number),
	deadline: optional(At),
});
export type NativeCommandRec = typeof NativeCommandRec.Type;

/**
 * L1: a runner retired before it started has no label. `tasks` is Unknown until its latest label
 * lists or confirms them (8.4, D44). `unnamed` marks that its current list has an entry the ledger
 * cannot name, which is not ambient (hyx7k.14). `over`: the latest label's query is over (hyx7k.8).
 */
const Runner = Schema.Union([
	Schema.Struct({
		retired: Schema.Literal(false),
		latest: mutable(Label),
		tasks: mutable(Schema.Literals(["Unknown", "Known"])),
		unnamed: optional(Schema.Literal(true)),
		over: optional(Schema.Literal(true)),
	}),
	Schema.Struct({
		retired: Schema.Literal(true),
		latest: Schema.NullOr(Label),
	}),
]);
export type LiveRunner = Extract<
	typeof Runner.Type,
	{ readonly retired: false }
>;
const LostMarker = Schema.Struct({
	label: Label,
	tag: Schema.Literal("unknown"),
});

/**
 * 8.3 (hyx7k.4): one provider Task Run, keyed by task id and the provider's run id, owned by the
 * runner that started it. Checking is the off-list alarm: an Open run its runner's Known list
 * omits ends lost "off list" at `checking.at` unless a list names it again first. `pausedMs` is the
 * paused time before `pausedAt`. Stopping is a person's Stop awaiting the provider's word: unconfirmed
 * at `stopBy.at`, it ends lost (hyx7k.7). `parent` is its parent task's latest run when its start came.
 * `awaitedBy` says what waits for a foreground run: the main thread, or its parent.
 */
const TaskRun = Schema.Struct({
	key: TaskKey,
	runnerId: Schema.String,
	taskType: mutable(Schema.String),
	subagentType: optional(Schema.String),
	description: mutable(Schema.String),
	toolCallId: optional(Schema.String),
	cwd: optional(Schema.String),
	parent: optional(TaskKey),
	awaitedBy: optional(Schema.Literals(["main", "parent"])),
	ambient: mutable(Schema.Boolean),
	backgrounded: mutable(Schema.Boolean),
	openedAt: Schema.Number,
	/** 3.4: where it opened in the order of issues, as a wake's; an earlier build recorded none. */
	seq: optional(Schema.Number),
	pausedMs: optional(Schema.Number),
	pausedAt: optional(Schema.Number),
	checking: optional(At),
	stopBy: optional(At),
	state: mutable(Schema.Literals(["Open", "Stopping", "Ended"])),
	outcome: optional(TaskRunOutcome),
	reason: optional(TaskRunReason),
	/** The query its provider process served last, when that process's end ended it. */
	lostOn: optional(Schema.String),
	/**
	 * 8.4 (hyx7k.9): the agent is owed word of it while it reads lost: whether it was work when its
	 * process died, and the Run that last took the Restart Note, whose tries say if the agent had it.
	 */
	note: optional(
		Schema.Struct({
			work: Schema.Boolean,
			runId: optional(Schema.String),
		}),
	),
	error: optional(Schema.String),
});
export type TaskRun = typeof TaskRun.Type;

/** `steer`: a joined steer's own run, not yet started; its end is the steer's, not its Run's (4.8). */
const MainRun = Schema.Struct({
	runId: Schema.String,
	open: mutable(Schema.Boolean),
	steer: Schema.optionalKey(Schema.Literal(true)),
});

/** L6: a stop item is a transmission, or a wake execution by index. */
const StopItem = Schema.Union([
	Schema.Struct({ send: Schema.Number, tx: Schema.Number }),
	Schema.Struct({ wake: Schema.Number }),
]);
export type StopItem = typeof StopItem.Type;

/** The Book's scalars, one record per session. */
const SessionRecord = Schema.Struct({
	/** Fact entries recorded; a deadline is due only at a later entry (3.7). */
	entry: mutable(Schema.Number),
	/** Issue order of sends and transmissions (3.4 freshness, 10A). */
	seq: mutable(Schema.Number),
	/** The seq of the last session end or rejected resume (3.4). */
	freshSince: mutable(Schema.Number),
	/** 3.4: the latest session end covers the sends issued before this seq. */
	coveredBefore: mutable(Schema.Number),
	current: mutable(Schema.NullOr(Schema.String)),
	/** 8.3: the latest notification's task, a wake Run's wakeTask when its turn_started names none. */
	lastNotified: optional(TaskKey),
	/** L6: the one ledger stop deadline, over transmissions and wake executions. */
	stop: optional(
		Schema.Struct({
			at: Schema.Number,
			opened: Schema.Number,
			items: list(StopItem),
		}),
	),
	/** 8.4 (L3): the confirm gate holds only its step; D43 drops it with its Run. */
	confirm: optional(
		Schema.Struct({
			step: Schema.Literals(["retire", "end_session"]),
			runId: Schema.optional(Schema.String),
			commandId: Schema.optional(Schema.String),
		}),
	),
	/**
	 * 8.4, D45: raised by every change to what a confirm answers for: the runner's background runs,
	 * their pauses, its Unknown and its mark (hyx7k.14).
	 */
	snapshotEntry: mutable(Schema.Number),
	/**
	 * 8.4 (2876-2877, 2893-2897): the Run whose retire a confirm released, which no snapshot asks
	 * about again, and the entry it matched, which U2's close carries once to continue that step.
	 * D45 still counts every snapshot.
	 */
	retireConfirmed: optional(
		Schema.Struct({
			runId: Schema.optional(Schema.String),
			entry: optional(Schema.Number),
		}),
	),
});

const Member = Schema.Literal(true);

/** One Schema per record kind: the persisted shape (3.12). */
export const recordSchemas = {
	session: SessionRecord,
	run: Run,
	input: Input,
	send: SendRecord,
	mainRun: MainRun,
	runner: Runner,
	retirement: Member,
	interaction: Interaction,
	wake: Wake,
	nativeCommand: NativeCommandRec,
	/** L5: a label that may have lost work the ledger never named. */
	lostWork: LostMarker,
	lostDecided: Member,
	server: Server,
	taskRun: TaskRun,
} as const;
export type RecordKind = keyof typeof recordSchemas;

export type Book = typeof SessionRecord.Type & {
	readonly sessionId: string;
	readonly provider: ProviderKind;
	readonly runs: Run[];
	readonly inputs: Map<string, Input>;
	readonly sends: Send[];
	/** Derived from the sends' tokens by evolve; decide's rules keep it current on their draft. */
	readonly tokens: Map<string, { readonly send: number; readonly tx: number }>;
	readonly mainRuns: Map<string, typeof MainRun.Type>;
	readonly runners: Map<string, typeof Runner.Type>;
	readonly retirements: Set<string>;
	readonly interactions: Interaction[];
	readonly wakes: Wake[];
	readonly nativeCommands: NativeCommandRec[];
	/** L5: lost work in record order, and each label decided once. */
	readonly lostWork: (typeof LostMarker.Type)[];
	readonly lostDecided: Set<Label>;
	/** 8.7: by port; only server_gone removes one (8.2). */
	readonly servers: Map<number, Server>;
	/** 8.3 (hyx7k.4): every Task Run in open order; none is ever removed. */
	readonly taskRuns: TaskRun[];
};

type RecordValue<K extends RecordKind> = (typeof recordSchemas)[K]["Type"];
/** One record's new value, or null when it leaves the ledger. */
export type Change = {
	readonly [K in RecordKind]: {
		readonly kind: K;
		readonly key: string;
		readonly value: RecordValue<K> | null;
	};
}[RecordKind];

const arrays = {
	run: "runs",
	send: "sends",
	interaction: "interactions",
	wake: "wakes",
	nativeCommand: "nativeCommands",
	lostWork: "lostWork",
	taskRun: "taskRuns",
} as const satisfies Partial<Record<RecordKind, keyof Book>>;
const maps = {
	input: "inputs",
	mainRun: "mainRuns",
	runner: "runners",
	server: "servers",
} as const satisfies Partial<Record<RecordKind, keyof Book>>;
const sets = {
	retirement: "retirements",
	lostDecided: "lostDecided",
} as const satisfies Partial<Record<RecordKind, keyof Book>>;
const sessionKeys = Object.keys(
	SessionRecord.fields,
) as (keyof typeof SessionRecord.Type)[];

const isObject = (value: unknown): value is object =>
	typeof value === "object" && value !== null;
const defined = (value: object) =>
	Object.entries(value).filter(([, item]) => item !== undefined);

/** Plain-data equality where a key holding undefined counts as absent, as the stored JSON does. */
function same(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (!isObject(a) || !isObject(b)) return false;
	if (Array.isArray(a) || Array.isArray(b))
		return Array.isArray(a) && Array.isArray(b) && sameItems(a, b);
	return sameFields(a, b);
}

const sameItems = (a: readonly unknown[], b: readonly unknown[]) =>
	a.length === b.length && a.every((item, index) => same(item, b[index]));

function sameFields(a: object, b: object): boolean {
	const left = defined(a);
	const right = new Map(defined(b));
	return (
		left.length === right.size &&
		left.every(([key, item]) => right.has(key) && same(item, right.get(key)))
	);
}

const session = (book: Book) =>
	Object.fromEntries(
		sessionKeys.flatMap((key) =>
			book[key] === undefined ? [] : [[key, book[key]]],
		),
	) as typeof SessionRecord.Type;

type Put = (kind: RecordKind, key: string, value: unknown) => void;
const fieldsOf = <F extends Record<string, keyof Book>>(fields: F) =>
	Object.entries(fields) as [RecordKind, keyof Book][];

function diffArrays(before: Book, after: Book, put: Put) {
	for (const [kind, field] of fieldsOf(arrays)) {
		const was = before[field] as readonly unknown[];
		const now = after[field] as readonly unknown[];
		now.forEach((value, index) => {
			if (!same(was[index], value)) put(kind, String(index), value);
		});
		for (let index = now.length; index < was.length; index++)
			put(kind, String(index), null);
	}
}

function diffMaps(before: Book, after: Book, put: Put) {
	for (const [kind, field] of fieldsOf(maps)) {
		const was = before[field] as ReadonlyMap<unknown, unknown>;
		const now = after[field] as ReadonlyMap<unknown, unknown>;
		for (const [key, value] of now)
			if (!same(was.get(key), value)) put(kind, String(key), value);
		for (const key of was.keys())
			if (!now.has(key)) put(kind, String(key), null);
	}
}

function diffSets(before: Book, after: Book, put: Put) {
	for (const [kind, field] of fieldsOf(sets)) {
		const was = before[field] as ReadonlySet<string>;
		const now = after[field] as ReadonlySet<string>;
		for (const key of now) if (!was.has(key)) put(kind, key, true);
		for (const key of was) if (!now.has(key)) put(kind, key, null);
	}
}

/** The records decide changed: every one whose value differs between the two Books. */
export function diffBook(before: Book, after: Book): Change[] {
	const changes: Change[] = [];
	const put: Put = (kind, key, value) =>
		changes.push({ kind, key, value } as Change);
	if (!same(session(before), session(after)))
		put("session", "", session(after));
	diffArrays(before, after, put);
	diffMaps(before, after, put);
	diffSets(before, after, put);
	return changes;
}

/** A null value removes the record: a list's from its key on, a Map's or Set's by its key. */
function setIndex(list: unknown[], key: string, value: unknown) {
	if (value === null) list.length = Math.min(list.length, Number(key));
	else list[Number(key)] = value;
}
function setEntry(map: Map<unknown, unknown>, key: unknown, value: unknown) {
	if (value === null) map.delete(key);
	else map.set(key, value);
}
function setMember(set: Set<string>, key: string, value: unknown) {
	if (value === null) set.delete(key);
	else set.add(key);
}

type Own = <T>(field: string, copy: (value: T) => T) => T;

function applyChange(
	next: Record<string, unknown>,
	own: Own,
	{ kind, key, value }: Change,
) {
	if (kind === "session") {
		for (const field of sessionKeys) delete next[field];
		Object.assign(next, value);
	} else if (kind in arrays)
		setIndex(
			own<unknown[]>(arrays[kind as keyof typeof arrays], (list) => [...list]),
			key,
			value,
		);
	else if (kind in maps)
		setEntry(
			own<Map<unknown, unknown>>(
				maps[kind as keyof typeof maps],
				(map) => new Map(map),
			),
			kind === "server" ? Number(key) : key,
			value,
		);
	else
		setMember(
			own<Set<string>>(sets[kind as keyof typeof sets], (set) => new Set(set)),
			key,
			value,
		);
}

/** A sparse array's holes are skipped by every iterator, so check each index. */
function assertNoGaps(next: Record<string, unknown>, copied: Set<string>) {
	for (const field of Object.values(arrays)) {
		if (!copied.has(field)) continue;
		const list = next[field] as unknown[];
		for (let index = 0; index < list.length; index++)
			if (!(index in list))
				throw new Error(`run ledger: ${field} has a gap at ${index}`);
	}
}

function tokensOf(sends: readonly Send[]): Book["tokens"] {
	const tokens = new Map<
		string,
		{ readonly send: number; readonly tx: number }
	>();
	sends.forEach((send, index) => {
		send.txs.forEach((tx, txIndex) => {
			if (tx.token !== undefined)
				tokens.set(tx.token, { send: index, tx: txIndex });
		});
	});
	return tokens;
}

/** evolve: the Book with each change upserted; it holds no rule. */
export function applyChanges(book: Book, changes: readonly Change[]): Book {
	const next: Record<string, unknown> = { ...book };
	const copied = new Set<string>();
	const own: Own = <T>(field: string, copy: (value: T) => T): T => {
		if (!copied.has(field)) {
			copied.add(field);
			next[field] = copy(next[field] as T);
		}
		return next[field] as T;
	};
	for (const change of changes) applyChange(next, own, change);
	assertNoGaps(next, copied);
	if (copied.has("sends")) next["tokens"] = tokensOf(next["sends"] as Send[]);
	return next as Book;
}

/** A change in its stored form: the value encoded by its kind's Schema, so storage holds one shape. */
export interface StoredChange {
	readonly kind: RecordKind;
	readonly key: string;
	readonly value: unknown;
}

const schemaOf = (kind: string) => {
	if (!Object.hasOwn(recordSchemas, kind))
		throw new Error(`run ledger: unknown record kind ${kind}`);
	return recordSchemas[kind as RecordKind];
};

export const encodeChange = (change: Change): StoredChange => ({
	kind: change.kind,
	key: change.key,
	value:
		change.value === null
			? null
			: Schema.encodeUnknownSync(schemaOf(change.kind))(change.value),
});

/** A stored record read back; an unknown kind or field fails the load (3.12). */
export const decodeChange = (stored: StoredChange): Change =>
	({
		kind: stored.kind,
		key: stored.key,
		value:
			stored.value === null
				? null
				: Schema.decodeUnknownSync(schemaOf(stored.kind))(stored.value, {
						onExcessProperty: "error",
					}),
	}) as Change;
