import { assert, expect } from "vitest";
import * as decider from "../../../../src/lib/provider/run-ledger/run-ledger-decider.js";
import type {
	DecideContext,
	Decision,
	Evidence,
	InputView,
	IssuedEffect,
	LedgerCommand,
	LedgerView,
	MainRunEvent,
	MainTransmission,
	ProviderKind,
	RunEffect,
	RunEnded,
	RunOutcome,
	SendToken,
	Unsolicited,
} from "../../../../src/lib/provider/run-ledger/run-ledger-model.js";
import type { Send } from "./fake-provider.js";
import {
	Coverage,
	type CoverageReader,
	driver,
	type PublicDriver,
	policy,
} from "./harness.js";
import type { Mutation } from "./reference.js";
import * as reference from "./reference.js";

/** A decision with the work it put in `live` or `effects` (3.13). */
export type Stepped = Decision<unknown> & {
	readonly issued: readonly IssuedEffect[];
};

/** Drives one session through public commands and reads only public outputs. */
export class Driver implements CoverageReader {
	now = 100;
	label = "r1:1";
	readonly issued: IssuedEffect[] = [];
	readonly ended: RunEnded[] = [];
	/** Races this scenario reached, for the fixed catalogue race gate. */
	readonly coverage = new Coverage();
	private serial = 0;
	private readonly ledger: PublicDriver;
	/** 3.4: a runner-held send's run.dispatched token and a direct send's runId name its Main issue. */
	private readonly commandIds = new Map<SendToken, string>();

	constructor(
		readonly provider: ProviderKind,
		mode: "reference" | "decider" = "reference",
		mutation?: Mutation,
		invariants = true,
		ledgerPolicy?: DecideContext["policy"],
	) {
		this.ledger =
			mode === "reference"
				? driver(
						{
							...reference,
							initialSessionLedgerState: (
								sessionId: string,
								kind: ProviderKind,
							) =>
								reference.initialSessionLedgerState(sessionId, kind, mutation),
						},
						provider,
						mode,
						invariants,
						ledgerPolicy,
					)
				: driver(decider, provider, mode, invariants, ledgerPolicy);
		// Every session starts on runner r1's first query; labels read `runnerId:querySeq` (3.3).
		step(this, {
			verb: "settle",
			settlement: { kind: "process_started", label: "r1:1", reattached: false },
		});
	}

	get alarmAt(): number | undefined {
		return this.ledger.alarmAt;
	}

	next(): number {
		this.serial += 1;
		return this.serial;
	}

	view(): LedgerView {
		return this.ledger.view();
	}

	restart(): void {
		this.ledger.restart();
	}

	/** A Tokened issue by its token; a Main one by its run.dispatched token, direct runId or claim (3.4). */
	answered(
		token: SendToken,
	): { readonly send: Send; readonly label: string } | undefined {
		const commandId =
			this.commandIds.get(token) ?? token.slice(0, token.lastIndexOf(":"));
		const entry = [...this.issued]
			.reverse()
			.find((item) =>
				item.tag === "Tokened"
					? item.token === token
					: item.commandId === commandId,
			);
		return (
			entry && { send: { token, effect: entry.effect }, label: this.label }
		);
	}

	step(command: LedgerCommand, now = this.now + 1): Stepped {
		this.now = now;
		const before = this.view();
		const decision = this.ledger.step(command, now);
		if (decision.tag === "Rejected") {
			this.coverage.record(
				command,
				before,
				before,
				{
					...decision,
					effects: [],
					ended: [],
					delisted: [],
					lost: [],
					silences: [],
					withdrawn: [],
				},
				this,
			);
			return { ...decision, issued: [] };
		}
		const observation =
			command.verb === "observe" ? command.observation : undefined;
		if (observation?.tag === "Answer" && observation.kind === "run_dispatched")
			this.commandIds.set(observation.token, observation.commandId);
		if (
			observation?.tag === "Main" &&
			observation.kind === "run_requested" &&
			observation.direct
		)
			this.commandIds.set(observation.runId as SendToken, observation.inputId);
		this.ended.push(...decision.ended);
		// LI1, LI6 (D60): decide issues only probe, stop_task and cancel_request; a start or steer reaches `live`
		// from its Main observation or run.dispatched Answer (D60), so issued work reads both.
		const known = new Set(this.issued.map((entry) => JSON.stringify(entry)));
		const issued = [...decision.effects, ...this.view().live].filter(
			(entry) => {
				const key = JSON.stringify(entry);
				if (known.has(key)) return false;
				known.add(key);
				return true;
			},
		);
		this.issued.push(...issued);
		this.coverage.record(
			command,
			before,
			this.view(),
			{ ...decision, effects: issued },
			this,
		);
		// Oracle edit (32.2.12): coverage reads the label before this step, as TraceDriver's host
		// does, so a fixed process_started can hit "a label change mid-interrupt".
		if (
			command.verb === "settle" &&
			command.settlement.kind === "process_started"
		)
			this.label = command.settlement.label;
		return { ...decision, issued };
	}

	latest(kind: RunEffect["kind"]): IssuedEffect {
		const found = [...this.issued]
			.reverse()
			.find(({ effect }) => effect.kind === kind);
		assert(found, `no ${kind} issued`);
		return found;
	}
}

/** A catalogue scenario runs on Driver; a review trace runs on the fake's TraceDriver. */
export interface OracleScenario<D = Driver> {
	readonly id: string;
	readonly title: string;
	readonly provider: ProviderKind;
	readonly run: (d: D) => void;
}

export function step(d: Driver, command: LedgerCommand, now?: number) {
	const decision = d.step(command, now);
	if (decision.tag === "Rejected") assert.fail(decision.diagnostic);
	return decision;
}

/**
 * A send's token: decide's for a Tokened issue; for a Main control's claim n, the host composes it
 * from (commandId, n) (3.4). A runner-held start or steer answers under its run.dispatched token.
 */
export function tokenOf(entry: IssuedEffect, n = 1): SendToken {
	assert(
		entry.tag === "Tokened" ||
			(entry.effect.kind !== "start" && entry.effect.kind !== "steer"),
		"a Main start or steer answers under its run.requested or run.dispatched token",
	);
	return entry.tag === "Tokened"
		? entry.token
		: (`${entry.commandId}:${n}` as SendToken);
}

/** 3.4: a Main control's effect_outcome names its claim n by main's (commandId, transmission). */
export function claimOf(entry: IssuedEffect, n = 1): MainTransmission {
	assert(entry.tag === "Main", "only a Main issue has transmissions");
	return { commandId: entry.commandId, transmission: n };
}

export const observe = (
	d: Driver,
	token: SendToken,
	evidence: Evidence,
	now?: number,
) =>
	step(
		d,
		{ verb: "observe", observation: { tag: "Answer", token, ...evidence } },
		now,
	);

/** Task evidence as a runner's provider code reports it, before the runner stamps its position. */
export type Unstamped<E = Unsolicited> = E extends {
	readonly kind: "tasks_snapshot" | "task_event";
}
	? Omit<E, "position">
	: E;

/** Evidence as the runner sends it: a task fact at its position, anything else as it is. */
export const placed = (evidence: Unstamped, position: number): Unsolicited =>
	evidence.kind === "tasks_snapshot" || evidence.kind === "task_event"
		? { ...evidence, position }
		: evidence;

export const unsolicited = (d: Driver, evidence: Unstamped, label = "r1:1") =>
	step(d, {
		verb: "observe",
		observation: {
			tag: "Unsolicited",
			label,
			eventId: `u-${d.next()}`,
			...placed(evidence, d.next()),
		},
	});

export const main = (
	d: Driver,
	event: MainRunEvent,
	eventId = `main-${d.next()}`,
) =>
	step(d, { verb: "observe", observation: { tag: "Main", eventId, ...event } });

export const admit = (
	d: Driver,
	inputId: string,
	delivery: "queue" | "steer" = "queue",
) => step(d, { verb: "admit", inputId, delivery, request: { text: inputId } });

/**
 * Main's run.requested for an admitted input (D60): a direct send's is its transmission, its token
 * the runId; a runner-held send's run.dispatched is its first transmission (3.4, 4.11).
 */
export function request(d: Driver, inputId: string, runnerId = "r1") {
	const serial = d.next();
	const runId = `main-${inputId}-${serial}`;
	const direct = d.provider === "opencode";
	main(
		d,
		{ kind: "run_requested", runId, inputId, direct },
		`requested-${runId}`,
	);
	if (direct) return { runId, token: runId as SendToken };
	const token = `hold-${inputId}-${serial}` as SendToken;
	// 3.4: run.dispatched names its Run by main's runId and its issue by commandId.
	observe(d, token, {
		kind: "run_dispatched",
		runId,
		runnerId,
		commandId: `cmd-${inputId}-${serial}`,
		transmission: 1,
	});
	return { runId, token };
}

export function begin(
	d: Driver,
	inputId = "A",
	delivery: "queue" | "steer" = "queue",
) {
	admit(d, inputId, delivery);
	return request(d, inputId);
}

/**
 * J2 (AMENDMENT-2026-11-16): a pending steer's host names it in the open Run, main's run.started under the
 * open run's runId and the steer's own requested run.
 */
export const join = (
	d: Driver,
	openRunId: string,
	inputId: string,
	steerRunId: string,
) =>
	main(d, {
		kind: "run_started",
		runId: openRunId,
		inputId,
		requestedRunId: steerRunId,
	});

export function running(d: Driver, inputId = "A") {
	const send = begin(d, inputId);
	observe(d, send.token, { kind: "started" });
	observe(d, send.token, {
		kind: "input_accepted",
		nativeMessageId: `native-${inputId}`,
	});
	expect(d.view().active).toMatchObject({ tag: "Running" });
	return send;
}

export function fire(d: Driver, at = d.alarmAt) {
	assert(at !== undefined, "no alarm is open");
	return step(d, { verb: "settle", settlement: { kind: "alarm_fired" } }, at);
}

export const stop = (d: Driver, deadlineAt: number | null = null) =>
	step(d, {
		verb: "control",
		control: { kind: "stop", commandId: `stop-${d.next()}`, deadlineAt },
	});

export const terminal = (
	d: Driver,
	runId: string,
	outcome: RunOutcome = "completed",
) => main(d, { kind: "run_terminal", runId, outcome });

export function ask(d: Driver, token: SendToken, interactionId = "q") {
	observe(d, token, {
		kind: "interaction_requested",
		interactionId,
		interactionKind: "question",
	});
	step(d, {
		verb: "control",
		control: {
			kind: "answer",
			commandId: `answer-${d.next()}`,
			interactionId,
			answer: "yes",
		},
	});
	return d.latest("deliver_answer");
}

export function complete(d: Driver, token: SendToken) {
	const result = observe(d, token, { kind: "result", outcome: "completed" });
	const closed = observe(d, token, { kind: "query_ended" });
	return [...result.ended, ...closed.ended];
}

export function noLifecycleChange(d: Driver, command: LedgerCommand) {
	const before = d.view();
	const decision = step(d, command);
	expect(decision.issued).toEqual([]);
	expect(decision.ended).toEqual([]);
	expect(d.view()).toEqual(before);
}

export const visibleInput = (
	d: Driver,
	inputId: string,
): InputView | undefined =>
	d.view().active?.inputs.find((input) => input.inputId === inputId);

export const transmissions = (d: Driver, inputId: string) =>
	d.issued.filter(
		({ effect }) =>
			(effect.kind === "start" || effect.kind === "steer") &&
			effect.inputId === inputId,
	);

export const wake = (d: Driver, label = "r1:1") =>
	unsolicited(d, { kind: "turn_started" }, label);

export const scenarios: readonly OracleScenario[] = [
	{
		id: "RL-003",
		title:
			"[step1] a spurious alarm after process loss leaves a newer Run before its deadline",
		provider: "claude",
		run(d) {
			const a = running(d);
			ask(d, a.token);
			const lost = step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			expect(lost.ended).toMatchObject([{ reason: { tag: "process_lost" } }]);
			step(d, {
				verb: "settle",
				settlement: {
					kind: "process_started",
					label: "r2:1",
					reattached: false,
				},
			});
			admit(d, "B");
			request(d, "B", "r2");
			const before = d.view();
			const late = fire(d, d.now);
			expect(late.ended).toEqual([]);
			expect(late.issued).toEqual([]);
			expect(d.view()).toEqual(before);
		},
	},
	{
		id: "RL-010",
		title: "[2C] an owned idle boundary cannot accept a delivered steer",
		provider: "opencode",
		run(d) {
			// AMENDMENT-2026-11-16 J1: OpenCode steers by queue, so a steer into A has no join event and is
			// its own pending Run; the case is A's start.
			const a = begin(d);
			observe(d, a.token, {
				kind: "effect_outcome",
				outcome: { tag: "succeeded" },
			});
			expect(visibleInput(d, "A")?.state).toEqual({
				tag: "Delivered",
				certainty: "sent",
			});
			complete(d, a.token);
			expect(visibleInput(d, "A")?.state.tag).not.toBe("Accepted");
			expect(transmissions(d, "A")).toHaveLength(1);
		},
	},
	{
		id: "RL-013",
		title: "[5C] a new authorization after a retryable result gets a fresh Run",
		provider: "cursor",
		run(d) {
			const a = running(d);
			const first = d.view().active?.runId;
			const ended = observe(d, a.token, {
				kind: "result",
				outcome: "error",
				error: { code: "Transient", retryable: true },
			});
			expect(ended.ended).toMatchObject([
				{
					outcome: "error",
					reason: { tag: "provider_error", code: "Transient", retryable: true },
				},
			]);
			begin(d, "B");
			expect(d.latest("start").effect).toMatchObject({
				kind: "start",
				inputId: "B",
			});
			expect(d.view().active?.runId).not.toBe(first);
			noLifecycleChange(d, {
				verb: "observe",
				observation: { tag: "Answer", token: a.token, kind: "activity" },
			});
			// 3.7: Starting has no deadline.
			expect(d.view().active).toMatchObject({ tag: "Starting" });
			expect(d.view().active).not.toHaveProperty("deadline");
		},
	},
	{
		id: "RL-014",
		title: "[2C] OpenCode tool progress is activity rather than a terminal",
		provider: "opencode",
		run(d) {
			const a = running(d);
			const progress = observe(d, a.token, { kind: "activity" }, d.now + 10);
			expect(progress.ended).toEqual([]);
			// 3.7: Running has no deadline.
			expect(d.view().active).toMatchObject({ tag: "Running" });
			expect(d.view().active).not.toHaveProperty("deadline");
			expect(d.alarmAt).toBeUndefined();
		},
	},
	{
		id: "RL-017",
		title: "[5C] a successful OpenCode tool-step cannot mask the final failure",
		provider: "opencode",
		run(d) {
			const a = running(d);
			observe(d, a.token, { kind: "activity" });
			observe(d, a.token, {
				kind: "result",
				outcome: "error",
				error: { code: "MessageAbortedError", retryable: false },
			});
			const failed = observe(d, a.token, { kind: "query_ended" });
			expect(failed.ended).toMatchObject([
				{
					outcome: "error",
					reason: { tag: "provider_error", code: "MessageAbortedError" },
				},
			]);
			expect(d.view().active).toBeUndefined();
		},
	},
	{
		id: "RL-019",
		title: "[2C] a Claude failure before started retains the Starting owner",
		provider: "claude",
		run(d) {
			const a = begin(d);
			const failed = observe(d, a.token, {
				kind: "runner_reply",
				outcome: { tag: "failed", code: "IteratorFailed" },
			});
			expect(failed.ended).toMatchObject([
				{ reason: { code: "IteratorFailed" } },
			]);
			expect(d.view().active).toBeUndefined();
			expect(transmissions(d, "A")).toHaveLength(1);
		},
	},
	{
		id: "RL-021",
		title:
			"[step1] unknown OpenCode intake keeps one transmission and probes at its recovery deadline",
		provider: "opencode",
		run(d) {
			const a = begin(d);
			const unknown = observe(d, a.token, {
				kind: "effect_outcome",
				outcome: { tag: "delivery_unknown" },
			});
			// 3.7, D20: the first recovery probe waits probeMs from the outcome.
			expect(unknown.issued).toEqual([]);
			expect(d.alarmAt).toBe(d.now + policy.probeMs);
			expect(visibleInput(d, "A")?.state).toEqual({
				tag: "Delivered",
				certainty: "unknown",
			});
			const recovered = fire(d);
			expect(recovered.issued.map(({ effect }) => effect)).toContainEqual(
				expect.objectContaining({
					kind: "probe",
					target: { tag: "input", inputId: "A" },
				}),
			);
			expect(transmissions(d, "A")).toHaveLength(1);
			// 3.5 (CONTRACT.md 562-564, 599-604): the probe's input_present settles the unknown delivery as
			// Observed, with no resend.
			const probe = recovered.issued.find(
				({ effect }) => effect.kind === "probe",
			);
			assert(probe, "the recovery probe is issued");
			observe(d, tokenOf(probe), {
				kind: "probe_result",
				finding: { tag: "input_present", nativeMessageId: "native-A" },
			});
			expect(visibleInput(d, "A")?.state).not.toEqual({
				tag: "Delivered",
				certainty: "unknown",
			});
			expect(transmissions(d, "A")).toHaveLength(1);
		},
	},
	{
		id: "R5",
		title:
			"[R5] a refused start transmission keeps the native fence while an accepted sibling acts",
		provider: "claude",
		run(d) {
			const a = begin(d);
			const [first] = transmissions(d, "A");
			assert(first?.tag === "Main", "a runner-held start is Main");
			// 3.6 (CONTRACT.md 692-697): a possibly reached start with an absent finding is tried again
			// as a new transmission of the same Run, never unlaunched.
			observe(d, a.token, { kind: "delivery_indeterminate" });
			observe(d, a.token, { kind: "journal_answer", answer: "absent" });
			const retry = "hold-A-retry" as SendToken;
			observe(d, retry, {
				kind: "run_dispatched",
				runId: a.runId,
				runnerId: "r1",
				commandId: first.commandId,
				transmission: 2,
			});
			// 3.5 (CONTRACT.md 597-600), section 9 (3129-3131): a later acceptance beats the absent finding.
			observe(d, a.token, {
				kind: "input_accepted",
				nativeMessageId: "native-A",
			});
			// 3.5 (CONTRACT.md 594-595, 605-606): the sibling's refusal neither fails the input nor
			// releases the fence while the accepted transmission may still act.
			const refused = observe(d, retry, {
				kind: "run_released",
				reason: { tag: "Refused", why: "interrupted" },
			});
			expect(refused.ended).toEqual([]);
			expect(visibleInput(d, "A")?.state).toEqual({
				tag: "Accepted",
				nativeMessageId: "native-A",
			});
			expect(d.view()).toMatchObject({
				anythingMayAct: true,
				active: { runId: a.runId, tag: "Starting" },
			});
		},
	},
	{
		id: "R3",
		title:
			"[R3] acceptance of one transmission retains only that transmission, not a failed sibling",
		provider: "opencode",
		run(d) {
			// AMENDMENT-2026-11-16 J1: an OpenCode steer into A is its own pending Run (no join event), so
			// the case is A's start; its turn started, so its Run is not unlaunched (D50).
			const a1 = begin(d);
			observe(d, a1.token, { kind: "started" });
			observe(d, a1.token, {
				kind: "effect_outcome",
				outcome: { tag: "retryable", retryAt: d.now + 1 },
			});
			// 3.6 (CONTRACT.md 692-698): main tries A again, a new transmission under its own runId (3.4).
			const a2 = request(d, "A");
			expect(a2.token).not.toBe(a1.token);
			observe(d, a1.token, {
				kind: "input_accepted",
				nativeMessageId: "native-A",
			});
			// 3.5 (CONTRACT.md 601-602): a2's retryable outcome with consumption None ends a2's work;
			// a1's acceptance keeps only a1's, and the input stays Accepted (594-595).
			observe(d, a2.token, {
				kind: "effect_outcome",
				outcome: { tag: "retryable", retryAt: d.now + 1 },
			});
			expect(visibleInput(d, "A")?.state).toEqual({
				tag: "Accepted",
				nativeMessageId: "native-A",
			});
			expect(transmissions(d, "A")).toHaveLength(1);
			const stopped = stop(d, d.now + 1_000);
			expect(d.view().live).toContainEqual(
				expect.objectContaining({
					effect: expect.objectContaining({ kind: "start", inputId: "A" }),
				}),
			);
			const probe = stopped.issued.find(
				({ effect }) => effect.kind === "probe",
			);
			assert(probe, "an OpenCode Stop probes the native session (5.1)");
			// 9 (CONTRACT.md 3101-3102): the idle covers the confirmed a1; nothing of A is retained past it.
			observe(d, tokenOf(probe), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().live).toEqual([]);
		},
	},
	{
		id: "RL-027",
		title: "[2C] a successful SDK handoff proves delivery, never acceptance",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			// AMENDMENT-2026-11-16 J6: A's result names B, so the runner joins B before A's terminal.
			join(d, a.runId, "B", b.runId);
			observe(d, b.token, {
				kind: "runner_reply",
				outcome: { tag: "succeeded" },
			});
			expect(visibleInput(d, "B")?.state).toEqual({
				tag: "Delivered",
				certainty: "sent",
			});
			complete(d, a.token);
			expect(visibleInput(d, "B")?.state.tag).not.toBe("Accepted");
			expect(transmissions(d, "B")).toHaveLength(1);
		},
	},
	{
		id: "RL-028",
		title: "[step1] an alarm before the successor deadline cannot interrupt it",
		provider: "cursor",
		run(d) {
			const a = running(d);
			complete(d, a.token);
			begin(d, "B");
			const before = d.view();
			const delayed = fire(d, d.now);
			expect(delayed.issued).toEqual([]);
			expect(delayed.ended).toEqual([]);
			expect(d.view()).toEqual(before);
		},
	},
	{
		id: "RL-030",
		title: "[step1] uncertain intake does not block durable later admission",
		provider: "opencode",
		run(d) {
			// AMENDMENT-2026-11-16 J1: an OpenCode steer has no join event, so the case is A's start.
			const a = begin(d);
			observe(d, a.token, {
				kind: "effect_outcome",
				outcome: { tag: "delivery_unknown" },
			});
			admit(d, "C");
			// D58: a queued input waits in main's inbox until its run.requested.
			expect(visibleInput(d, "C")).toBeUndefined();
			expect(visibleInput(d, "A")?.state).toEqual({
				tag: "Delivered",
				certainty: "unknown",
			});
			expect(transmissions(d, "A")).toHaveLength(1);
		},
	},
	{
		id: "RL-031",
		title: "[6C] an unknown OpenCode send cannot accept the only pending input",
		provider: "opencode",
		run(d) {
			const a = begin(d);
			observe(d, a.token, {
				kind: "effect_outcome",
				outcome: { tag: "delivery_unknown" },
			});
			noLifecycleChange(d, {
				verb: "observe",
				observation: {
					tag: "Answer",
					token: "foreign-native-echo" as SendToken,
					kind: "input_accepted",
					nativeMessageId: "foreign",
				},
			});
			expect(visibleInput(d, "A")?.state).toEqual({
				tag: "Delivered",
				certainty: "unknown",
			});
		},
	},
	{
		id: "RL-034",
		title: "[2C] a pre-intake native Claude result ends its exact Starting Run",
		provider: "claude",
		run(d) {
			const a = begin(d);
			const result = observe(d, a.token, {
				kind: "result",
				outcome: "completed",
			});
			expect(result.ended).toMatchObject([
				{ outcome: "completed", reason: { tag: "completed" } },
			]);
			expect(d.view().active).toBeUndefined();
			// 3.7: no query-fence deadline remains after the result.
			expect(d.alarmAt).toBeUndefined();
			expect(observe(d, a.token, { kind: "query_ended" }).ended).toEqual([]);
		},
	},
	{
		id: "RL-036",
		title:
			"[7B] a vanished native session settles the session with its typed reason once",
		provider: "claude",
		run(d) {
			running(d);
			const vanished: LedgerCommand = {
				verb: "settle",
				settlement: { kind: "session_ended", cause: "native_session_vanished" },
			};
			const first = step(d, vanished);
			expect(first.ended).toMatchObject([{ reason: { tag: "session_ended" } }]);
			expect(d.view().active).toBeUndefined();
			expect(d.view().live).toEqual([]);
			expect(step(d, vanished).ended).toEqual([]);
		},
	},
	{
		id: "RL-037",
		title:
			"[5C] a classified provider error preserves outcome and typed reason",
		provider: "cursor",
		run(d) {
			const a = running(d);
			const result = observe(d, a.token, {
				kind: "result",
				outcome: "error",
				error: { code: "OwnedFailure", retryable: false },
			});
			expect(result.ended).toMatchObject([
				{
					outcome: "error",
					reason: {
						tag: "provider_error",
						code: "OwnedFailure",
						retryable: false,
					},
				},
			]);
			noLifecycleChange(d, {
				verb: "observe",
				observation: {
					tag: "Answer",
					token: a.token,
					kind: "result",
					outcome: "completed",
				},
			});
		},
	},
	{
		id: "RL-038",
		title: "[2C] an old input limit result cannot settle the replacement Run",
		provider: "claude",
		run(d) {
			const a = running(d);
			complete(d, a.token);
			begin(d, "B");
			noLifecycleChange(d, {
				verb: "observe",
				observation: {
					tag: "Answer",
					token: a.token,
					kind: "result",
					outcome: "error",
					error: { code: "blocking_limit", retryable: false },
				},
			});
			expect(visibleInput(d, "B")).toBeDefined();
		},
	},
	{
		id: "RL-039",
		title: "[2C] a slow Stop acknowledgement cannot consume later work",
		provider: "cursor",
		run(d) {
			const a = running(d);
			stop(d);
			const interrupt = d.latest("interrupt");
			complete(d, a.token);
			begin(d, "B");
			noLifecycleChange(d, {
				verb: "observe",
				observation: {
					tag: "Answer",
					token: tokenOf(interrupt),
					kind: "effect_outcome",
					outcome: { tag: "succeeded" },
					transmission: claimOf(interrupt),
				},
			});
			expect(d.view().active?.tag).toBe("Starting");
		},
	},
	{
		id: "RL-040",
		title:
			"[2C] an unowned OpenCode assistant error cannot settle the active Run",
		provider: "opencode",
		run(d) {
			running(d);
			noLifecycleChange(d, {
				verb: "observe",
				observation: {
					tag: "Answer",
					token: "unknown-assistant-parent" as SendToken,
					kind: "result",
					outcome: "error",
					error: { code: "ForeignFailure", retryable: false },
				},
			});
			expect(d.view().active?.tag).toBe("Running");
		},
	},
	{
		id: "RL-045",
		title:
			"[step1] Run now joins the open ledger stop deadline and moves nothing",
		provider: "codex",
		run(d) {
			wake(d);
			stop(d, 5_000);
			expect(d.alarmAt).toBe(5_000);
			expect(d.view().active).toMatchObject({
				origin: "wake",
				deadline: { owner: "Stop", at: 5_000 },
			});
			step(d, {
				verb: "control",
				control: {
					kind: "run_now",
					commandId: "run-now-B",
					inputId: "B",
					deadlineAt: 9_000,
				},
			});
			// L6: a later commit joins the open deadline and moves nothing.
			expect(d.alarmAt).toBe(5_000);
			const forced = fire(d);
			expect(forced.ended).toMatchObject([
				{
					outcome: "interrupted",
					reason: { tag: "interrupted", forced: true },
				},
			]);
			begin(d, "B");
			expect(transmissions(d, "B")).toHaveLength(1);
			expect(d.view().active?.tag).toBe("Starting");
		},
	},
	{
		id: "RL-054",
		title: "[2C] Cursor steer delivery acknowledgement is not a Run result",
		provider: "cursor",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			// AMENDMENT-2026-11-16 J3: complete_delivered is Cursor's join.
			join(d, a.runId, "B", b.runId);
			const delivered = observe(d, b.token, {
				kind: "runner_reply",
				outcome: { tag: "succeeded" },
			});
			expect(delivered.ended).toEqual([]);
			expect(d.view().active?.tag).toBe("Running");
			expect(visibleInput(d, "B")?.state.tag).toBe("Delivered");
		},
	},
	{
		id: "RL-055",
		title:
			"[step1] provider-handled indeterminate delivery probes instead of creating a second start",
		provider: "cursor",
		run(d) {
			const a = begin(d);
			const unknown = observe(d, a.token, { kind: "delivery_indeterminate" });
			expect(unknown.issued).toEqual([]);
			expect(visibleInput(d, "A")?.state).toEqual({
				tag: "Delivered",
				certainty: "unknown",
			});
			const recovered = fire(d);
			expect(recovered.issued.map(({ effect }) => effect.kind)).toEqual([
				"probe",
			]);
			expect(transmissions(d, "A")).toHaveLength(1);
		},
	},
	{
		id: "RL-056",
		title: "[step1] a declined Cursor steer waits as Queued without pausing",
		provider: "cursor",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			// AMENDMENT-2026-11-16 J7: revert_to_followup declines B, which never joined A: it waits as its
			// own Run behind A and A runs on.
			const declined = observe(d, b.token, {
				kind: "input_declined",
				reason: "steer-declined",
			});
			expect(declined.ended).toEqual([]);
			expect(d.view()).toMatchObject({
				active: { runId: a.runId, tag: "Running" },
			});
			expect(visibleInput(d, "B")).toBeUndefined();
			expect(complete(d, a.token)).toMatchObject([{ runId: a.runId }]);
			expect(d.view().active?.runId).toBe(b.runId);
			expect(visibleInput(d, "B")?.state).toEqual({ tag: "Queued" });
		},
	},
	{
		id: "RL-072",
		title:
			"[10B] a permanent answer refusal ends the delivery and resolves the interaction",
		provider: "opencode",
		run(d) {
			const a = running(d);
			const answer = ask(d, a.token);
			const failed = observe(d, tokenOf(answer), {
				kind: "effect_outcome",
				outcome: { tag: "permanent", code: "HTTP400" },
				transmission: claimOf(answer),
			});
			// 3.10 (amends 10B): no re-delivery and no probe; the interaction is resolved.
			expect(failed.issued).toEqual([]);
			expect(d.view().interactions).not.toContainEqual(
				expect.objectContaining({ tag: "Pending", interactionId: "q" }),
			);
			const stopping = stop(d);
			expect(stopping.issued.map(({ effect }) => effect.kind)).toContain(
				"interrupt",
			);
		},
	},
	{
		id: "RL-075",
		title: "[step1] a throttled answer stays Answered and its retry is main's",
		provider: "opencode",
		run(d) {
			const a = running(d);
			const answer = ask(d, a.token);
			observe(d, tokenOf(answer), {
				kind: "effect_outcome",
				outcome: { tag: "retryable", retryAt: d.now + 50 },
				transmission: claimOf(answer),
			});
			expect(d.view().interactions).toContainEqual(
				expect.objectContaining({ tag: "Answered", interactionId: "q" }),
			);
			// 3.7: a send's retry is not a ledger deadline.
			expect(d.alarmAt).toBeUndefined();
			expect(
				d.issued.filter(({ effect }) => effect.kind === "deliver_answer"),
			).toHaveLength(1);
		},
	},
	{
		id: "RL-079",
		title: "[9B] an idle Stop issues no control that could target future work",
		provider: "claude",
		run(d) {
			const empty = stop(d, 5_000);
			expect(empty.issued).toEqual([]);
			expect(empty.ended).toEqual([]);
			expect(d.alarmAt).toBeUndefined();
			begin(d);
			expect(d.view().active?.tag).toBe("Starting");
			expect(
				d.issued.filter(({ effect }) => effect.kind === "interrupt"),
			).toEqual([]);
		},
	},
	{
		id: "RL-080",
		title: "[2C] natural completion makes a queued forced end obsolete",
		provider: "cursor",
		run(d) {
			const a = running(d);
			stop(d, 5_000);
			expect(complete(d, a.token)).toHaveLength(1);
			begin(d, "B");
			const stale = fire(d, 5_000);
			expect(stale.issued).toEqual([]);
			expect(stale.ended).toEqual([]);
			expect(d.view().active?.tag).toBe("Starting");
		},
	},
	{
		id: "RL-082",
		title: "[2C] an empty Stop cannot own intake admitted afterwards",
		provider: "cursor",
		run(d) {
			expect(stop(d).issued).toEqual([]);
			const a = begin(d);
			observe(d, a.token, {
				kind: "runner_reply",
				outcome: { tag: "succeeded" },
			});
			expect(visibleInput(d, "A")?.state.tag).toBe("Delivered");
			expect(d.view().active).toMatchObject({ tag: "Starting" });
			expect(d.view().active).not.toHaveProperty("deadline");
			expect(d.issued.some(({ effect }) => effect.kind === "interrupt")).toBe(
				false,
			);
		},
	},
	{
		id: "RL-083",
		title: "[2C] natural completion retires an unacknowledged runner interrupt",
		provider: "claude",
		run(d) {
			const a = running(d);
			stop(d);
			const interrupt = d.latest("interrupt");
			complete(d, a.token);
			// D59: a runner provider's interrupt ends with the Runs it names.
			expect(d.view().live).not.toContainEqual(interrupt);
			const b = begin(d, "B");
			observe(d, b.token, { kind: "started" });
			expect(ask(d, b.token, "later-question").effect).toMatchObject({
				kind: "deliver_answer",
				interactionId: "later-question",
			});
		},
	},
	{
		id: "RL-089",
		title: "[2C] an owned runner terminal lets main request the Run now input",
		provider: "claude",
		run(d) {
			const a = running(d);
			step(d, {
				verb: "control",
				control: {
					kind: "run_now",
					commandId: "run-now-B",
					inputId: "B",
					deadlineAt: null,
				},
			});
			expect(transmissions(d, "B")).toHaveLength(0);
			expect(complete(d, a.token)).toHaveLength(1);
			// D60: main's run.requested for B, never the commit, issues its start.
			begin(d, "B");
			expect(transmissions(d, "B")).toHaveLength(1);
			expect(d.view().active?.tag).toBe("Starting");
		},
	},
	{
		id: "RL-090",
		title: "[2C] an obsolete Stop never sends again after its Run ends",
		provider: "cursor",
		run(d) {
			const a = running(d);
			stop(d);
			const interrupt = d.latest("interrupt");
			complete(d, a.token);
			begin(d, "B");
			noLifecycleChange(d, {
				verb: "observe",
				observation: {
					tag: "Answer",
					token: tokenOf(interrupt),
					kind: "effect_outcome",
					outcome: { tag: "retryable", retryAt: d.now + 1 },
					transmission: claimOf(interrupt),
				},
			});
			expect(d.view().active?.tag).toBe("Starting");
		},
	},
	...(["start result", "retirement"] as const).map(
		(end): OracleScenario => ({
			id: `F57-${end}`,
			title: `[F57] a retained first-attempt ack changes nothing for a stopped Run on attempt 2, and B starts only after its ${end} ends the stop's work`,
			provider: "claude",
			run(d) {
				const a = begin(d);
				observe(d, a.token, { kind: "run_released", reason: "NotSent" });
				const retry = "hold-A-relaunch" as SendToken;
				observe(d, retry, {
					kind: "run_dispatched",
					runId: a.runId,
					runnerId: "r1",
					commandId: "cmd-A-1",
					transmission: 2,
				});
				stop(d, 5_000);
				noLifecycleChange(d, {
					verb: "observe",
					observation: {
						tag: "Answer",
						token: a.token,
						kind: "runner_reply",
						outcome: { tag: "succeeded" },
					},
				});
				// L6: attempt 2's start is the stop's work, open until its Run's end (3.8).
				const attempt2 = expect.objectContaining({
					effect: expect.objectContaining({ kind: "start", runId: a.runId }),
				});
				expect(d.view().active).toMatchObject({ tag: "Interrupting" });
				expect(d.view().live).toContainEqual(attempt2);
				if (end === "start result") {
					observe(d, retry, {
						kind: "runner_reply",
						outcome: { tag: "succeeded" },
					});
					expect(d.view().live).toContainEqual(attempt2);
					terminal(d, a.runId, "interrupted");
				} else {
					// The host's stop deadline step retires the runner (6.5); a new one serves B (L1).
					step(d, {
						verb: "settle",
						settlement: {
							kind: "process_lost",
							runnerId: "r1",
							retiredAt: d.now,
						},
					});
					step(d, {
						verb: "settle",
						settlement: {
							kind: "process_started",
							label: "r2:1",
							reattached: false,
						},
					});
				}
				expect(d.ended).toMatchObject([
					{
						runId: a.runId,
						reason: { tag: "interrupted", forced: false },
					},
				]);
				expect(d.view().live).toEqual([]);
				admit(d, "B");
				request(d, "B", end === "start result" ? "r1" : "r2");
				expect(d.view().active).toEqual({
					runId: expect.stringMatching(/^main-B-/),
					origin: "input",
					tag: "Starting",
					inputs: [{ inputId: "B", state: { tag: "Dispatching" } }],
				});
			},
		}),
	),
	{
		id: "F58-removal",
		title:
			"[F58] after a project removal retires A's runner, a late receipt changes nothing and Run now's B is refused project_inactive with nothing sent",
		provider: "claude",
		run(d) {
			const a = running(d);
			admit(d, "B");
			step(d, {
				verb: "control",
				control: {
					kind: "run_now",
					commandId: `run-now-${d.next()}`,
					inputId: "B",
					deadlineAt: null,
				},
			});
			// L1: the removal retires A's runner, which ends A.
			step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			expect(d.ended).toMatchObject([
				{ runId: a.runId, reason: { tag: "interrupted" } },
			]);
			const before = d.view();
			d.step({
				verb: "observe",
				observation: {
					tag: "Answer",
					token: a.token,
					kind: "input_accepted",
					nativeMessageId: "native-A-late",
				},
			});
			expect(d.view()).toEqual(before);
			const runId = `main-B-${d.next()}`;
			main(d, { kind: "run_requested", runId, inputId: "B", direct: false });
			// H4: a start stepped during the removal is not sent, and B goes back to Queued (D50).
			step(d, {
				verb: "settle",
				settlement: {
					kind: "unheld_outcome",
					runId,
					commandId: "cmd-B-1",
					outcome: { tag: "not_sent", retryAt: d.now + 50 },
				},
			});
			expect(d.view().active).toMatchObject({ runId, tag: "Queued" });
			// Its next try, after the removal finished, is refused (3.8).
			expect(
				step(d, {
					verb: "settle",
					settlement: {
						kind: "unheld_outcome",
						runId,
						commandId: "cmd-B-1",
						outcome: { tag: "permanent", code: "project_inactive" },
					},
				}).ended,
			).toMatchObject([
				{
					runId,
					outcome: "error",
					reason: { tag: "refused", code: "project_inactive" },
				},
			]);
			expect(d.view().active).toBeUndefined();
			expect(transmissions(d, "B")).toEqual([]);
		},
	},
	{
		id: "F58-load-error",
		title:
			"[F58] a project load error leaves Run now's B Queued with no transmission counted, tried again at each backoff and delivered once",
		provider: "claude",
		run(d) {
			const a = running(d);
			admit(d, "B");
			step(d, {
				verb: "control",
				control: {
					kind: "run_now",
					commandId: `run-now-${d.next()}`,
					inputId: "B",
					deadlineAt: null,
				},
			});
			terminal(d, a.runId, "interrupted");
			const runId = `main-B-${d.next()}`;
			main(d, { kind: "run_requested", runId, inputId: "B", direct: false });
			// Each try is at the last one's backoff while the error lasts (3.7).
			const backoff = d.now + 50;
			for (const [at, retryAt] of [
				[d.now + 1, backoff],
				[backoff, backoff + 100],
			] as const) {
				step(
					d,
					{
						verb: "settle",
						settlement: {
							kind: "unheld_outcome",
							runId,
							commandId: "cmd-B-1",
							outcome: { tag: "not_sent", retryAt },
						},
					},
					at,
				);
				expect(d.view().active).toMatchObject({
					runId,
					tag: "Queued",
					retryAt,
				});
			}
			// 4.3: an unheld try took no hold, so the served relaunch is transmission 1.
			const token = "hold-B-served" as SendToken;
			observe(d, token, {
				kind: "run_dispatched",
				runId,
				runnerId: "r1",
				commandId: "cmd-B-1",
				transmission: 1,
			});
			observe(d, token, {
				kind: "input_accepted",
				nativeMessageId: "native-B",
			});
			expect(visibleInput(d, "B")?.state).toEqual({
				tag: "Accepted",
				nativeMessageId: "native-B",
			});
			expect(transmissions(d, "B")).toHaveLength(1);
		},
	},
	{
		id: "R10-3",
		title:
			"[5C] late first-answer confirmation cannot overwrite an actual error result",
		provider: "claude",
		run(d) {
			const a = running(d);
			const answer = ask(d, a.token);
			observe(d, tokenOf(answer), {
				kind: "effect_outcome",
				outcome: { tag: "retryable", retryAt: d.now + 1 },
				transmission: claimOf(answer),
			});
			const result = observe(d, a.token, {
				kind: "result",
				outcome: "error",
				error: { code: "ActualFailure", retryable: false },
			});
			expect(result.ended).toMatchObject([
				{
					outcome: "error",
					reason: {
						tag: "provider_error",
						code: "ActualFailure",
						retryable: false,
					},
				},
			]);
			// D61: the confirmation is unsolicited, by its interaction.
			unsolicited(d, { kind: "interaction_resolved", interactionId: "q" });
			expect(observe(d, a.token, { kind: "query_ended" }).ended).toEqual([]);
			// 3.7: the answer's retry is main's; the ledger issued it once.
			expect(
				d.issued.filter(({ effect }) => effect.kind === "deliver_answer"),
			).toHaveLength(1);
		},
	},
	{
		id: "R10-5",
		title:
			"[step1] a late receipt leaves the original Settling deadline unchanged",
		provider: "opencode",
		run(d) {
			const a = running(d);
			observe(d, a.token, { kind: "result", outcome: "completed" });
			const deadline = d.now + policy.settleMs;
			expect(d.alarmAt).toBe(deadline);
			expect(d.view().active).toMatchObject({
				tag: "Settling",
				deadline: { owner: "Run", at: deadline },
			});
			const receipt = observe(
				d,
				a.token,
				{ kind: "input_accepted", nativeMessageId: "native-A" },
				d.now + 50,
			);
			expect(receipt.issued).toEqual([]);
			expect(d.alarmAt).toBe(deadline);
			const settled = fire(d);
			expect(settled.ended).toEqual([]);
			// 3.7: Settling's expiry probes native_session.
			expect(settled.issued.map(({ effect }) => effect)).toContainEqual(
				expect.objectContaining({
					kind: "probe",
					target: { tag: "native_session" },
				}),
			);
		},
	},
	{
		id: "L6-1",
		title: "[L6] the ledger stop deadline's alarm forces a codex wake",
		provider: "codex",
		run(d) {
			wake(d);
			const stopped = stop(d, 5_000);
			expect(stopped.issued.map(({ effect }) => effect.kind)).toEqual([
				"interrupt",
			]);
			expect(d.alarmAt).toBe(5_000);
			const forced = fire(d);
			expect(forced.ended).toMatchObject([
				{
					outcome: "interrupted",
					reason: { tag: "interrupted", forced: true },
				},
			]);
			expect(d.view().anythingMayAct).toBe(false);
			expect(d.alarmAt).toBeUndefined();
		},
	},
	{
		id: "L6-2",
		title: "[L6] a Claude Stop ends its wake at turn_ended, never forced",
		provider: "claude",
		run(d) {
			wake(d);
			stop(d, 5_000);
			// L6: never a Claude wake shows the stop's deadlineAt.
			expect(d.view().active).not.toHaveProperty("deadline");
			const ended = unsolicited(d, { kind: "turn_ended" });
			expect(ended.ended).toMatchObject([
				{
					outcome: "interrupted",
					reason: { tag: "interrupted", forced: false },
				},
			]);
			expect(d.alarmAt).toBeUndefined();
		},
	},
	{
		id: "L6-3",
		title:
			"[L6] process_lost before the alarm ends a wake unforced; the alarm first forces it",
		// Cursor starts no unsolicited turn (8.3, CONTRACT.md 2808), so the wake is Codex's.
		provider: "codex",
		run(d) {
			wake(d);
			stop(d, 5_000);
			const lost = step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			expect(lost.ended).toMatchObject([{ reason: { tag: "process_lost" } }]);
			expect(d.alarmAt).toBeUndefined();

			const other = new Driver(d.provider);
			wake(other);
			stop(other, 5_000);
			expect(fire(other).ended).toMatchObject([
				{ reason: { tag: "interrupted", forced: true } },
			]);
			const late = step(other, {
				verb: "settle",
				settlement: {
					kind: "process_lost",
					runnerId: "r1",
					retiredAt: other.now,
				},
			});
			expect(late.ended).toEqual([]);
		},
	},
	{
		id: "PL-1",
		title:
			"[L1] a retired runner is final: its later process_started changes nothing and the next runner is current",
		provider: "claude",
		run(d) {
			const lose = (runnerId: string) =>
				step(d, {
					verb: "settle",
					settlement: { kind: "process_lost", runnerId, retiredAt: d.now },
				});
			const end = () =>
				step(d, {
					verb: "control",
					control: {
						kind: "end",
						commandId: `end-${d.next()}`,
						deadlineAt: null,
					},
				});
			lose("r1");
			// L1 (CONTRACT.md 349-353): retired is final, so its later process_started is an older label.
			noLifecycleChange(d, {
				verb: "settle",
				settlement: {
					kind: "process_started",
					label: "r1:2",
					reattached: true,
				},
			});
			// L2 case 3 (CONTRACT.md 372-375): with no current process the end_session is pending.
			end();
			expect(d.latest("end_session").effect).toMatchObject({
				runId: null,
				label: null,
			});
			step(d, {
				verb: "settle",
				settlement: {
					kind: "process_started",
					label: "r2:1",
					reattached: false,
				},
			});
			step(d, {
				verb: "observe",
				observation: {
					tag: "Unsolicited",
					label: "r2:1",
					eventId: `u-${d.next()}`,
					kind: "tasks_snapshot",
					tasks: [],
				},
			});
			end();
			expect(d.latest("end_session").effect).toMatchObject({
				runId: null,
				label: "r2:1",
			});
		},
	},
	{
		id: "PL-2",
		title: "[8.3/D41] a killed runner's label wakes no Run",
		provider: "claude",
		run(d) {
			step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			// D41 (CONTRACT.md 3851), 8.3 (2817-2833): a retired runner's labels are older, so a
			// turn_started on one starts no wake execution and opens no wake Run.
			wake(d, "r1:1");
			expect(d.view().active).toBeUndefined();
			expect(d.view().anythingMayAct).toBe(false);
			// L1 (353-355): nor does a label of a runner not started.
			wake(d, "r2:1");
			expect(d.view().active).toBeUndefined();
		},
	},
	{
		id: "PL-3",
		title:
			"[L5] a retirement records may-have-been-lost for an unsnapshotted label and nothing for a Known-empty one",
		provider: "claude",
		run(d) {
			const lose = (driver: Driver, runnerId: string) =>
				step(driver, {
					verb: "settle",
					settlement: { kind: "process_lost", runnerId, retiredAt: driver.now },
				});
			// L5 (CONTRACT.md 2902-2907): a fresh launch is Known with none live, so it records nothing.
			lose(d, "r1");
			expect(d.view().lostWork).toEqual([]);

			// A reattach leaves its label's tasks unknown (8.3), so retiring it may have lost them.
			const reattached = new Driver(d.provider);
			step(reattached, {
				verb: "settle",
				settlement: {
					kind: "process_started",
					label: "r1:2",
					reattached: true,
				},
			});
			lose(reattached, "r1");
			expect(reattached.view().lostWork).toEqual([
				{ label: "r1:2", tag: "unknown" },
			]);

			// Every Cursor and OpenCode label is Known with none live (8.3).
			for (const provider of ["cursor", "opencode"] as const) {
				const other = new Driver(provider);
				lose(other, "r1");
				expect(other.view().lostWork).toEqual([]);
			}
		},
	},
	{
		id: "PL-4",
		title:
			"[D50] a stop commit's release read before its process_lost unlaunches the Run, and the relaunch addresses the next runner",
		provider: "claude",
		run(d) {
			const a = begin(d);
			const [first] = transmissions(d, "A");
			assert(first?.tag === "Main", "a runner-held start is Main");
			// L1 (CONTRACT.md 361-364), D50 (660-672): the commit's release precedes its process_lost.
			observe(d, a.token, {
				kind: "run_released",
				reason: { tag: "Refused", why: "retiring" },
			});
			const lost = step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			expect(lost.ended).toEqual([]);
			expect(d.view().active).toMatchObject({ tag: "Queued", runId: a.runId });
			step(d, {
				verb: "settle",
				settlement: {
					kind: "process_started",
					label: "r2:1",
					reattached: false,
				},
			});
			// 3.4: main relaunches under the same commandId, a new transmission of the same Run.
			const relaunch = "hold-A-relaunch" as SendToken;
			observe(d, relaunch, {
				kind: "run_dispatched",
				runId: a.runId,
				runnerId: "r2",
				commandId: first.commandId,
				transmission: 2,
			});
			expect(visibleInput(d, "A")?.state).toEqual({ tag: "Dispatching" });
			observe(d, relaunch, { kind: "started" });
			// L2: the relaunch is r2's, so r2's retirement covers it and ends the reached Run.
			const relost = step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r2", retiredAt: d.now },
			});
			expect(relost.ended).toMatchObject([
				{ runId: a.runId, reason: { tag: "process_lost" } },
			]);
		},
	},
	{
		id: "PL-5",
		title:
			"[L2 case 3] an OpenCode start with no current process is pending and resolves to the next process_started",
		provider: "opencode",
		run(d) {
			step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			const a = begin(d);
			observe(d, a.token, { kind: "started" });
			step(d, {
				verb: "settle",
				settlement: {
					kind: "process_started",
					label: "r2:1",
					reattached: false,
				},
			});
			// L2 (CONTRACT.md 372-379): resolved once to r2, so r2's retirement covers it (L1 item 1).
			const lost = step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r2", retiredAt: d.now },
			});
			expect(lost.ended).toMatchObject([
				{ runId: a.runId, reason: { tag: "process_lost" } },
			]);
		},
	},
	{
		id: "PL-6",
		title:
			"[D32] a Run-less end_session gated on live tasks goes to pending when the current process retires",
		provider: "claude",
		run(d) {
			unsolicited(d, {
				kind: "tasks_snapshot",
				tasks: [
					{
						key: { taskId: "t1" },
						taskType: "local_bash",
						description: "watch",
						ambient: false,
					},
				],
			});
			step(d, {
				verb: "control",
				control: { kind: "end", commandId: "end-1", deadlineAt: null },
			});
			expect(d.view().pendingConfirm).toMatchObject({ step: "end_session" });
			expect(
				d.issued.filter(({ effect }) => effect.kind === "end_session"),
			).toEqual([]);
			// 8.4 (CONTRACT.md 2873-2875), D32 (3842): the current process retiring releases the gate,
			// and the step, addressed when it issues, goes to pending.
			step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			expect(d.view().pendingConfirm).toBeUndefined();
			expect(d.latest("end_session")).toMatchObject({
				tag: "Main",
				commandId: "end-1",
				effect: { runId: null, label: null },
			});
		},
	},
	{
		id: "D60-1",
		title:
			"[D60] run.dispatched is a runner-held send's transmission and a repeat folds nothing",
		provider: "claude",
		run(d) {
			admit(d, "A");
			main(
				d,
				{ kind: "run_requested", runId: "main-A", inputId: "A", direct: false },
				"requested-A",
			);
			// 3.4: a runner-held send's run.requested names its Run; nothing is live until its hold.
			expect(d.view().live).toEqual([]);
			expect(visibleInput(d, "A")?.state).toEqual({ tag: "Queued" });
			const dispatched: LedgerCommand = {
				verb: "observe",
				observation: {
					tag: "Answer",
					token: "hold-A" as SendToken,
					kind: "run_dispatched",
					runId: "main-A",
					runnerId: "r1",
					commandId: "cmd-A",
					transmission: 1,
				},
			};
			step(d, dispatched);
			expect(d.view().live).toMatchObject([
				{
					tag: "Main",
					commandId: "cmd-A",
					effect: { kind: "start", inputId: "A" },
				},
			]);
			expect(visibleInput(d, "A")?.state).toEqual({ tag: "Dispatching" });
			expect(step(d, dispatched).events).toEqual([]);
		},
	},
	{
		id: "D60-2",
		title: "[D60] a direct run.requested is the transmission under the runId",
		provider: "opencode",
		run(d) {
			admit(d, "A");
			const requested: MainRunEvent = {
				kind: "run_requested",
				runId: "main-A",
				inputId: "A",
				direct: true,
			};
			main(d, requested, "requested-A");
			expect(d.view().live).toMatchObject([
				{
					// 3.13: a direct start is Main under its input's id; its token is the runId (3.4).
					tag: "Main",
					commandId: "A",
					effect: { kind: "start", inputId: "A" },
				},
			]);
			expect(transmissions(d, "A")).toHaveLength(1);
		},
	},
	{
		id: "11A-1",
		title: "[11A] OpenCode activity after a result ends Settling",
		provider: "opencode",
		run(d) {
			const a = running(d);
			observe(d, a.token, { kind: "result", outcome: "completed" });
			expect(d.view().active?.tag).toBe("Settling");
			observe(d, a.token, { kind: "activity" });
			// 3.7: finishing an obligation removes its deadline; nothing extends it.
			expect(d.view().active?.tag).not.toBe("Settling");
			expect(d.alarmAt).toBeUndefined();
		},
	},
	{
		id: "D56-202",
		title:
			"[2.1 row 202] an input admitted during a Claude wake waits for the wake to end",
		provider: "claude",
		run(d) {
			// The wake's frames ride the query A's start opened.
			const a = running(d);
			observe(d, a.token, { kind: "result", outcome: "completed" });
			wake(d);
			admit(d, "B");
			// 3.5: the wake's label has work, so the ledger starts nothing.
			expect(transmissions(d, "B")).toEqual([]);
			const b = request(d, "B");
			unsolicited(d, { kind: "turn_ended" });
			observe(d, b.token, { kind: "started" });
			observe(d, b.token, { kind: "result", outcome: "completed" });
		},
	},
	{
		id: "D56-213",
		title:
			"[2.1 row 213] a Claude Stop its turn never answers reaches main's 30s deadline step with a task live",
		provider: "claude",
		run(d) {
			const a = running(d);
			unsolicited(d, {
				kind: "tasks_snapshot",
				tasks: [
					{
						key: { taskId: "t1" },
						taskType: "local_bash",
						description: "watch",
						ambient: false,
					},
				],
			});
			stop(d);
			// A Claude Stop opens no ledger alarm (L6); the turn ends 40s on, past main's 30s wait.
			observe(d, a.token, { kind: "result", outcome: "interrupted" }, 40_000);
		},
	},
	{
		id: "D56-206",
		title:
			"[2.1 row 206] a Claude steer still unanswered when main's 30s deadline step retires its Run",
		provider: "claude",
		run(d) {
			const a = running(d);
			// Row 206 places B at any end of its Run (CONTRACT.md 970-972) once the view reads it possibly
			// reached, but the replay's in-process Claude runner writes no run.dispatched, so the view reads
			// B unplaced and both stacks requeue it (gap). The unit rows test drives the placement.
			begin(d, "B", "steer");
			stop(d);
			// A Claude Stop opens no ledger alarm (L6); the turn ends 40s on, past main's 30s wait.
			observe(d, a.token, { kind: "result", outcome: "interrupted" }, 40_000);
		},
	},
	{
		id: "D56-207",
		title:
			"[2.1 row 207] OpenCode refuses a steer's send permanently while its Run runs on",
		provider: "opencode",
		run(d) {
			// OpenCode steers by queue (provider-instance.ts), so main's inbox refuses B (no_steering) and
			// never makes its send: no difference, and row 207's direct-steer writer has no shipping route
			// (gap). The unit rows test drives the writer through the reactor.
			const a = running(d);
			const b = begin(d, "B", "steer");
			// 3.9 (CONTRACT.md 973-977): the refusal fails B, final, its text back in the composer.
			// AMENDMENT-2026-11-16 J1, failure mode 85: B is its own pending Run, which ends failed; A runs on.
			const refused = observe(d, b.token, {
				kind: "effect_outcome",
				outcome: { tag: "permanent", code: "HTTP400" },
			});
			expect(refused.ended).toMatchObject([
				{
					runId: b.runId,
					outcome: "error",
					reason: { tag: "refused", code: "HTTP400" },
				},
			]);
			expect(d.view().active).toMatchObject({
				runId: a.runId,
				tag: "Running",
			});
			complete(d, a.token);
		},
	},
	{
		id: "D56-211",
		title: "[2.1 row 211] Claude cancels a start's intake before it starts",
		provider: "claude",
		run(d) {
			admit(d, "A");
			request(d, "A");
			unsolicited(d, {
				kind: "command_lifecycle",
				state: "cancelled",
				commandId: "A",
			});
		},
	},
	// AMENDMENT-2026-11-16 (vkira) J1-J5: a dispatched steer is its own pending Run until its host's join.
	{
		id: "VK-84",
		title:
			"[J1, J4] a Claude steer A's result does not name is its own Run, and the session stays busy",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			observe(d, b.token, {
				kind: "runner_reply",
				outcome: { tag: "succeeded" },
			});
			expect(visibleInput(d, "B")).toBeUndefined();
			const first = observe(d, a.token, {
				kind: "result",
				outcome: "completed",
			});
			expect(first.ended).toMatchObject([
				{ runId: a.runId, outcome: "completed" },
			]);
			expect(d.view()).toMatchObject({
				anythingMayAct: true,
				active: { runId: b.runId },
			});
			// J4: its host's run.started under its own run starts it; its result ends its own Run.
			main(d, {
				kind: "run_started",
				runId: b.runId,
				inputId: "B",
				requestedRunId: b.runId,
			});
			expect(d.view().active).toMatchObject({
				runId: b.runId,
				tag: "Running",
			});
			expect(complete(d, b.token)).toMatchObject([
				{ runId: b.runId, outcome: "completed" },
			]);
		},
	},
	{
		id: "VK-85",
		title:
			"[J5] main's terminal for a pending steer's own run ends that Run with main's code, not A",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			const failed = main(d, {
				kind: "run_terminal",
				runId: b.runId,
				outcome: "error",
				code: "provider_send_attempts_exhausted",
			});
			expect(failed.ended).toMatchObject([
				{
					runId: b.runId,
					outcome: "error",
					reason: { code: "provider_send_attempts_exhausted" },
				},
			]);
			expect(d.view().active).toMatchObject({
				runId: a.runId,
				tag: "Running",
			});
		},
	},
	{
		id: "VK-86",
		title:
			"[J5, J6.3] a Stop asks A only; a steer still queued is not failed and runs as its own Run",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			observe(d, b.token, {
				kind: "runner_reply",
				outcome: { tag: "succeeded" },
			});
			stop(d);
			expect(d.latest("interrupt").effect).toMatchObject({
				runIds: [a.runId],
			});
			const stopped = observe(d, a.token, {
				kind: "result",
				outcome: "interrupted",
			});
			expect(stopped.ended).toMatchObject([
				{ runId: a.runId, outcome: "interrupted" },
			]);
			expect(d.view().active?.runId).toBe(b.runId);
			expect(visibleInput(d, "B")?.state.tag).not.toBe("Failed");
		},
	},
	{
		id: "VK-87",
		title:
			"[J5, 2.3] process loss covers a pending steer; its later join and result change no Run",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			const lost = step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			expect(lost.ended.map(({ runId }) => runId).sort()).toEqual(
				[a.runId, b.runId].sort(),
			);
			noLifecycleChange(d, {
				verb: "observe",
				observation: {
					tag: "Main",
					eventId: `main-${d.next()}`,
					kind: "run_started",
					runId: a.runId,
					inputId: "B",
					requestedRunId: b.runId,
				},
			});
			const late = observe(d, b.token, {
				kind: "result",
				outcome: "completed",
			});
			expect(late.ended).toEqual([]);
		},
	},
	{
		id: "VK-88",
		title:
			"[J2] a join naming A after A ended starts the steer's pending Run, never a second Run",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			complete(d, a.token);
			expect(d.view().active).toMatchObject({
				runId: b.runId,
				tag: "Starting",
			});
			join(d, a.runId, "B", b.runId);
			expect(d.view().active).toMatchObject({
				runId: b.runId,
				tag: "Running",
			});
			expect(complete(d, b.token)).toMatchObject([{ runId: b.runId }]);
			expect(d.view().active).toBeUndefined();
		},
	},
	{
		id: "VK-89",
		title:
			"[J2] a join for a steer whose pending Run already ended changes nothing",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			main(d, {
				kind: "run_terminal",
				runId: b.runId,
				outcome: "error",
				code: "provider_send_attempts_exhausted",
			});
			noLifecycleChange(d, {
				verb: "observe",
				observation: {
					tag: "Main",
					eventId: `main-${d.next()}`,
					kind: "run_started",
					runId: a.runId,
					inputId: "B",
					requestedRunId: b.runId,
				},
			});
			expect(visibleInput(d, "B")).toBeUndefined();
		},
	},
	{
		id: "VK-93",
		title:
			"[J2, J4] two steers pending behind A: the first joins A; once A ends the second is the active Run",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			const c = begin(d, "C", "steer");
			join(d, a.runId, "B", b.runId);
			expect(visibleInput(d, "B")).toBeDefined();
			expect(visibleInput(d, "C")).toBeUndefined();
			expect(complete(d, a.token)).toMatchObject([{ runId: a.runId }]);
			expect(d.view().active?.runId).toBe(c.runId);
			expect(visibleInput(d, "B")).toBeUndefined();
			// J2: no step undoes a join; B's late own terminal is B's alone.
			const late = main(d, {
				kind: "run_terminal",
				runId: b.runId,
				outcome: "completed",
			});
			expect(late.ended).toEqual([]);
			expect(d.view().active?.runId).toBe(c.runId);
		},
	},
	{
		id: "VK-94",
		title:
			"[J4, 3.9 case (d)] a steer sent while a pending steer is the active Run joins it only on its own join",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			complete(d, a.token);
			join(d, a.runId, "B", b.runId);
			const c = begin(d, "C", "steer");
			expect(d.view().active?.runId).toBe(b.runId);
			expect(visibleInput(d, "C")).toBeUndefined();
			join(d, b.runId, "C", c.runId);
			expect(visibleInput(d, "C")).toBeDefined();
			expect(d.latest("steer").effect).toMatchObject({ inputId: "C" });
		},
	},
	// AMENDMENT-2026-11-16 (vkira) E1-E5: OpenCode work outlives main's terminal until a covering probe.
	{
		id: "VK-95",
		title:
			"[E1, E2, E4] OpenCode terminal first: the Run ends with main's code; its start stays a member until its idle",
		provider: "opencode",
		run(d) {
			const a = running(d);
			const ended = main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			expect(ended.ended).toMatchObject([
				{ runId: a.runId, outcome: "error", reason: { code: "TurnError" } },
			]);
			expect(ended.issued).toMatchObject([
				{ effect: { kind: "probe", target: { tag: "native_session" } } },
			]);
			expect(d.view()).toMatchObject({ anythingMayAct: true });
			expect(d.view().active).toBeUndefined();
			// E3, E4: query_ended ends no mainEnded start, and the outstanding probe is not doubled.
			const query = observe(d, a.token, { kind: "query_ended" });
			expect(query.ended).toEqual([]);
			expect(query.issued).toEqual([]);
			expect(d.view().anythingMayAct).toBe(true);
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(false);
		},
	},
	{
		id: "VK-96",
		title:
			"[E1] OpenCode query_ended first: the start's work ends there and the terminal ends the Run, no probe",
		provider: "opencode",
		run(d) {
			const a = running(d);
			expect(observe(d, a.token, { kind: "query_ended" }).ended).toEqual([]);
			const ended = main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			expect(ended.ended).toMatchObject([{ runId: a.runId, outcome: "error" }]);
			expect(ended.issued).toEqual([]);
			expect(d.view().anythingMayAct).toBe(false);
		},
	},
	{
		id: "VK-97",
		title:
			"[E2, E3] OpenCode terminal first with an unconfirmed start: idle does not cover it; its recovery probe settles it, never re-sent",
		provider: "opencode",
		run(d) {
			const a = begin(d);
			observe(d, a.token, {
				kind: "effect_outcome",
				outcome: { tag: "delivery_unknown" },
			});
			main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(true);
			// 3.7, D20: the recovery probe reads absent; the idle probe it chains settles the send.
			fire(d);
			const recovery = d.latest("probe");
			expect(recovery.effect).toMatchObject({ target: { tag: "input" } });
			observe(d, tokenOf(recovery), {
				kind: "probe_result",
				finding: { tag: "input_absent" },
			});
			const chained = d.latest("probe");
			expect(chained.effect).toMatchObject({
				target: { tag: "native_session" },
			});
			observe(d, tokenOf(chained), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(false);
			expect(
				d.issued.filter(({ effect }) => effect.kind === "start"),
			).toHaveLength(1);
		},
	},
	{
		id: "VK-97-probing",
		title:
			"[E4] OpenCode terminal while the recovery chain's native_session probe is outstanding: no second probe",
		provider: "opencode",
		run(d) {
			const a = begin(d);
			observe(d, a.token, {
				kind: "effect_outcome",
				outcome: { tag: "delivery_unknown" },
			});
			fire(d);
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "input_absent" },
			});
			const chained = d.latest("probe");
			expect(chained.effect).toMatchObject({
				target: { tag: "native_session" },
			});
			observe(d, tokenOf(chained), {
				kind: "probe_result",
				finding: { tag: "native_busy" },
			});
			const ended = main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			expect(ended.issued).toEqual([]);
			expect(d.view().anythingMayAct).toBe(true);
			fire(d);
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(false);
			expect(
				d.issued.filter(({ effect }) => effect.kind === "probe"),
			).toHaveLength(3);
		},
	},
	{
		id: "VK-98",
		title:
			"[E3, E5] OpenCode terminal first, then process loss: coverage ends the start's work; a late result changes nothing",
		provider: "opencode",
		run(d) {
			const a = running(d);
			main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			const lost = step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			expect(lost.ended).toEqual([]);
			expect(d.view().anythingMayAct).toBe(false);
			const late = observe(d, a.token, {
				kind: "result",
				outcome: "completed",
			});
			expect(late.ended).toEqual([]);
			expect(late.issued).toEqual([]);
		},
	},
	{
		id: "VK-99",
		title:
			"[E5] OpenCode terminal first, then a late turn start or activity: the fence and alarm hold, the Tombstone stands",
		provider: "opencode",
		run(d) {
			const a = begin(d);
			main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			const alarm = d.alarmAt;
			expect(alarm).toBeDefined();
			for (const evidence of [
				{ kind: "started" },
				{ kind: "activity" },
			] as const) {
				const late = observe(d, a.token, evidence);
				expect(late.ended).toEqual([]);
				expect(d.view()).toMatchObject({ anythingMayAct: true });
				expect(d.view().active).toBeUndefined();
				expect(d.alarmAt).toBe(alarm);
			}
		},
	},
	{
		id: "VK-100",
		title:
			"[E3, E4] OpenCode terminal first and the probe reads busy: the fence holds to the probe's cap; query_ended probes again",
		provider: "opencode",
		run(d) {
			const a = running(d);
			main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "native_busy" },
			});
			for (const _ of [1, 2, 3, 4, 5]) fire(d);
			expect(d.view().anythingMayAct).toBe(true);
			const query = observe(d, a.token, { kind: "query_ended" });
			expect(query.issued).toMatchObject([
				{ effect: { kind: "probe", target: { tag: "native_session" } } },
			]);
		},
	},
	{
		id: "VK-S1-later",
		title:
			"[E4] OpenCode: a send issued after the outstanding native_session probe is owed its own probe once that probe answers",
		provider: "opencode",
		run(d) {
			const a = running(d);
			main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			const first = d.latest("probe");
			step(d, {
				verb: "settle",
				settlement: { kind: "process_lost", runnerId: "r1", retiredAt: d.now },
			});
			const b = running(d, "B");
			const ended = main(d, {
				kind: "run_terminal",
				runId: b.runId,
				outcome: "error",
				code: "TurnError",
			});
			expect(ended.issued).toEqual([]);
			// A's idle was read before B was sent, so it cannot cover B; B is owed a probe of its own.
			const idle = observe(d, tokenOf(first), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(true);
			expect(idle.issued.map(({ effect }) => effect)).toMatchObject([
				{ kind: "probe", target: { tag: "native_session" } },
			]);
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(false);
		},
	},
	{
		id: "VK-S1-late-acceptance",
		title:
			"[E3, E4] OpenCode: a start accepted only after its sole idle read is owed a probe issued after its acceptance",
		provider: "opencode",
		run(d) {
			const a = begin(d);
			main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(true);
			const accepted = observe(d, a.token, {
				kind: "input_accepted",
				nativeMessageId: "native-A",
			});
			expect(accepted.issued.map(({ effect }) => effect)).toMatchObject([
				{ kind: "probe", target: { tag: "native_session" } },
			]);
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(false);
			expect(
				d.issued.filter(({ effect }) => effect.kind === "start"),
			).toHaveLength(1);
		},
	},
	{
		id: "VK-S1-exhausted",
		title:
			"[E4] OpenCode: a probe that reached its cap owes no follow-up; the fence holds to query_ended",
		provider: "opencode",
		run(d) {
			const a = running(d);
			main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			observe(d, tokenOf(d.latest("probe")), {
				kind: "probe_result",
				finding: { tag: "native_busy" },
			});
			for (const _ of [1, 2, 3, 4]) fire(d);
			const capped = fire(d);
			expect(capped.issued).toEqual([]);
			expect(d.view().anythingMayAct).toBe(true);
			const late = observe(d, a.token, { kind: "activity" });
			expect(late.issued).toEqual([]);
		},
	},
	{
		id: "VK-101",
		title:
			"[E2] a runner host's terminal ends start and steer work at once, as before",
		provider: "claude",
		run(d) {
			const a = running(d);
			const b = begin(d, "B", "steer");
			join(d, a.runId, "B", b.runId);
			const ended = main(d, {
				kind: "run_terminal",
				runId: a.runId,
				outcome: "error",
				code: "TurnError",
			});
			expect(ended.ended).toMatchObject([{ runId: a.runId }]);
			expect(ended.issued).toEqual([]);
			expect(d.view().anythingMayAct).toBe(false);
		},
	},
	{
		id: "VK-102",
		title:
			"[E2, D59, L6] an OpenCode Stop: its abort keeps the fence to the Stop's probe; the deadline step ends all",
		provider: "opencode",
		run(d) {
			const a = running(d);
			stop(d);
			const stopProbe = d.latest("probe");
			main(d, { kind: "run_terminal", runId: a.runId, outcome: "interrupted" });
			expect(d.view().anythingMayAct).toBe(true);
			observe(d, tokenOf(stopProbe), {
				kind: "probe_result",
				finding: { tag: "native_idle" },
			});
			expect(d.view().anythingMayAct).toBe(false);
			const b = running(d, "B");
			stop(d, d.now + 1_000);
			const deadline = main(d, {
				kind: "run_terminal",
				runId: b.runId,
				outcome: "interrupted",
				code: "stop_unconfirmed",
			});
			expect(deadline.issued).toEqual([]);
			expect(d.view().anythingMayAct).toBe(false);
		},
	},
];

export const sourceOnlyCases = [
	{
		id: "RL-049",
		title:
			"[step1] compatibility can be removed without rewriting surviving logic",
		reason:
			"Deletion-only source removability is not observable through LedgerCommand, LedgerView, terminals or effects; it requires source review, prohibited in this independent lane.",
	},
	{
		id: "RL-050",
		title:
			"[step1] compatibility names and interface documentation remain accurate",
		reason:
			"Comments, imports and naming have no public command-level outcome; source review is required and prohibited in this independent lane.",
	},
	{
		id: "RL-107",
		title:
			"[step1] the configuration-read guard detects computed and injected reads",
		reason:
			"A source configuration guard is outside the four-function ledger interface; no public command exposes filesystem-read enforcement.",
	},
] as const;
