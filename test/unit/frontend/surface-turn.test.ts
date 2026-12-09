// Pins surface-turn's display policy: which messages a block pins, which card
// it opens, its read-state rollups, and how pins pack into two rows of pills.
import { describe, expect, it } from "vitest";
import {
	type CategorySet,
	DEFAULT_CATEGORY_SET,
} from "../../../src/lib/contracts/category-set.js";
import { categoryColour } from "../../../src/lib/frontend/utils/category-colour.js";
import {
	canOpenSurfaceMessage,
	openAsk,
	type SurfacePart,
	type SurfacePin,
	surfaceKey,
	surfacePinRows,
	surfaceTime,
	surfaceTurn,
} from "../../../src/lib/frontend/utils/surface-turn.js";
import type { ActivityPart } from "../../../src/lib/frontend/utils/turns.js";

const START = 1_800_000_000_000;
const builtin = (id: string) =>
	DEFAULT_CATEGORY_SET.categories.find((category) => category.id === id);

let serial = 0;
const message = (over: Partial<SurfacePart> = {}): SurfacePart => ({
	type: "assistant",
	uuid: `m${++serial}`,
	rawText: "",
	html: "",
	finalized: true,
	createdAt: START,
	...over,
});
const undated = (over: Partial<SurfacePart> = {}): SurfacePart => {
	const { createdAt: _createdAt, ...part } = message(over);
	return part;
};
/** A message Jev judged: probability 1 of a built-in puts asks, blocks and risks at key, decisions and findings at balanced. */
const judged = (
	category: string,
	over: Partial<SurfacePart> = {},
	probability = 1,
): SurfacePart =>
	message({ surfacingProbabilities: { [category]: probability }, ...over });
/** Probability 0.5 of a finding lands at all messages. */
const minor = (over: Partial<SurfacePart> = {}) => judged("finding", over, 0.5);
const routine = (over: Partial<SurfacePart> = {}) =>
	message({ surfacingProbabilities: { routine: 1 }, ...over });
const thinking: ActivityPart = {
	type: "thinking",
	uuid: "thinking",
	text: "",
	done: true,
};

type Input = Parameters<typeof surfaceTurn>[0];
const surface = (parts: readonly ActivityPart[], over: Partial<Input> = {}) =>
	surfaceTurn({
		parts,
		positions: parts.map((_, index) => ({ left: index * 10, width: 10 })),
		categorySet: DEFAULT_CATEGORY_SET,
		level: "balanced",
		view: { kind: "show", stop: "balanced" },
		live: false,
		latestTurn: true,
		start: START,
		selection: { kind: "auto" },
		...over,
	});
const uuids = (pins: readonly { part: SurfacePart }[]) =>
	pins.map(({ part }) => part.uuid);

describe("surfaceKey", () => {
	it("accumulates up to eight digits and jumps on Enter", () => {
		expect(surfaceKey("1234567", "8")).toEqual({
			buffer: "12345678",
			command: null,
		});
		expect(surfaceKey("12345678", "9")).toEqual({
			buffer: "23456789",
			command: null,
		});
		expect(surfaceKey("42", "Enter")).toEqual({
			buffer: "",
			command: { kind: "number", n: 42 },
		});
		expect(surfaceKey("", "Enter")).toEqual({ buffer: "", command: null });
	});

	it("maps command keys and clears the buffer on any other key", () => {
		expect(surfaceKey("4", "ArrowLeft")).toEqual({
			buffer: "",
			command: { kind: "step", to: "previous" },
		});
		expect(surfaceKey("", "h")).toEqual({
			buffer: "",
			command: { kind: "collapse" },
		});
		expect(surfaceKey("4", "x")).toEqual({ buffer: "", command: null });
	});
});

describe("canOpenSurfaceMessage", () => {
	it("opens live, judged or marked messages only", () => {
		expect(canOpenSurfaceMessage(message(), true)).toBe(true);
		expect(canOpenSurfaceMessage(message(), false)).toBe(false);
		expect(
			canOpenSurfaceMessage(message({ surfacingProbabilities: null }), false),
		).toBe(true);
		expect(
			canOpenSurfaceMessage(
				message({ surfacingMark: { level: "key" } }),
				false,
			),
		).toBe(true);
	});
});

describe("surfaceTime", () => {
	it("formats elapsed minutes and seconds, never negative", () => {
		expect(surfaceTime(65_999)).toBe("01:05");
		expect(surfaceTime(-5000)).toBe("00:00");
		expect(surfaceTime(6_000_000)).toBe("100:00");
	});
});

describe("openAsk", () => {
	it("is the latest visible Ask of the transcript's last turn", () => {
		const first = judged("ask");
		const second = judged("ask");
		const hidden = judged("ask", { surfacingMark: { level: "hidden" } });
		const parts = [first, thinking, second, judged("finding"), hidden];
		expect(openAsk(parts, DEFAULT_CATEGORY_SET, true)).toBe(second);
		expect(openAsk(parts, DEFAULT_CATEGORY_SET, false)).toBeNull();
		expect(openAsk([judged("risk")], DEFAULT_CATEGORY_SET, true)).toBeNull();
	});
});

describe("surfaceTurn messages", () => {
	it("describes each judged message with its category, place and time", () => {
		const ask = judged("ask", {
			surfacingOrdinal: 3,
			surfacingRead: false,
			createdAt: START + 65_000,
		});
		const view = surface([thinking, ask]);
		expect(view.messages).toHaveLength(1);
		const [pin] = view.messages;
		expect(pin).toMatchObject({
			part: ask,
			step: 1,
			number: 3,
			time: "01:05",
			pending: false,
			level: "key",
			category: "ask",
			x: 15,
			label: "Ask",
			builtinCategory: "ask",
			glyph: "?",
			colour: categoryColour(builtin("ask")),
			read: false,
			name: "#3 Ask, 01:05, unread",
		});
	});

	it("falls back for unjudged messages, missing positions and timestamps", () => {
		const unjudged = undated({
			surfacingProbabilities: null,
			surfacingRead: true,
		});
		const view = surface([unjudged], { positions: [] });
		expect(view.messages[0]).toMatchObject({
			number: undefined,
			time: "00:00",
			level: "hidden",
			category: null,
			x: 0,
			label: "Message",
			builtinCategory: undefined,
			glyph: "·",
			colour: undefined,
			name: "Pending Message, 00:00, read",
		});
		expect(view.notJudgedCount).toBe(1);
	});

	it("shows a custom category's own colour and no built-in id", () => {
		const custom: CategorySet = {
			version: 1,
			categories: [
				{
					id: "perf",
					origin: "custom",
					label: "Perf",
					glyph: "P",
					colour: "#123456",
					weight: 100,
					retired: false,
					criteria: { what: "performance" },
				},
			],
		};
		const part = judged("perf", { surfacingOrdinal: 1 });
		const view = surface([part], { categorySet: custom });
		expect(view.messages[0]).toMatchObject({
			label: "Perf",
			glyph: "P",
			colour: "#123456",
			builtinCategory: undefined,
			name: "#1 Perf, 00:00",
		});
		expect(view.numbers[0]).toMatchObject({
			label: "Perf",
			glyph: "P",
			colour: undefined,
			builtinCategory: undefined,
		});
	});

	it("marks a live turn's unjudged newest message as pending and pins it at every level", () => {
		const settled = judged("decision");
		const waiting = message();
		const view = surface([settled, waiting], {
			live: true,
			view: { kind: "show", stop: "key" },
		});
		expect(view.messages[1]).toMatchObject({
			pending: true,
			level: "hidden",
			label: "Waiting for Jev",
			glyph: "…",
			colour: "var(--color-accent)",
			name: "Pending Waiting for Jev, 00:00",
		});
		expect(uuids(view.pins)).toEqual([waiting.uuid]);
		expect(view.card?.part).toBe(waiting);
		expect(view.belowLevel).toBe(false);
		expect(view.following).toBe(true);
	});
});

describe("surfaceTurn levels", () => {
	const ask = judged("ask");
	const decision = judged("decision");
	const finding = minor();
	const hidden = routine();
	const parts = [ask, decision, finding, hidden];

	it("pins the messages at or above the view's level", () => {
		expect(
			uuids(surface(parts, { view: { kind: "show", stop: "key" } }).pins),
		).toEqual([ask.uuid]);
		const balanced = surface(parts);
		expect(balanced.level).toBe("balanced");
		expect(uuids(balanced.pins)).toEqual([ask.uuid, decision.uuid]);
		expect(
			uuids(surface(parts, { view: { kind: "show", stop: "all" } }).pins),
		).toEqual([ask.uuid, decision.uuid, finding.uuid]);
	});

	it("reads the full log as all messages and never as empty", () => {
		const log = surface(parts, { view: { kind: "show", stop: "log" } });
		expect(log.level).toBe("all");
		expect(log.empty).toBe(false);
		expect(surface([], { view: { kind: "show", stop: "log" } }).empty).toBe(
			false,
		);
		expect(
			surface([hidden], { view: { kind: "show", stop: "all" } }).empty,
		).toBe(true);
	});

	it("keeps the chosen level but pins nothing without a message view", () => {
		for (const view of [null, { kind: "qa" } as const]) {
			const plain = surface(parts, { view, level: "key" });
			expect(plain.level).toBe("key");
			expect(plain.pins).toEqual([]);
			expect(plain.card).toBeNull();
			expect(plain.cardIndex).toBe(-1);
			expect(plain.nearestPin(0)).toBeNull();
			expect(plain.sliderText).toBe("No message selected");
			expect(plain.empty).toBe(false);
		}
	});

	it("shows nothing automatic at Answer, only a direct pick", () => {
		const final = surface(parts, { view: { kind: "show", stop: "final" } });
		expect(final.level).toBe("final");
		expect(final.pins).toEqual([]);
		expect(final.card).toBeNull();
		expect(final.empty).toBe(false);
		const picked = surface(parts, {
			view: { kind: "show", stop: "final" },
			selection: { kind: "picked", uuid: ask.uuid },
		});
		expect(uuids(picked.pins)).toEqual([ask.uuid]);
		expect(picked.card?.part).toBe(ask);
		expect(picked.belowLevel).toBe(true);
		expect(picked.cardNote).toBe("At Key, below Answer · opened directly");
	});
});

describe("surfaceTurn card", () => {
	const ask = judged("ask", { surfacingOrdinal: 1 });
	const risk = judged("risk", { surfacingOrdinal: 2, createdAt: START + 1000 });
	const decision = judged("decision", { surfacingOrdinal: 3 });
	const finding = minor({ surfacingOrdinal: 4 });
	const parts = [ask, risk, decision, finding];

	it("opens the newest pin and steps between pins", () => {
		const view = surface(parts);
		expect(view.folded).toBe(false);
		expect(view.card?.part).toBe(decision);
		expect(view.cardIndex).toBe(2);
		expect(view.sliderText).toBe("#3 Decision, 00:00, 3 of 3");
		expect(view.previous?.part).toBe(risk);
		expect(view.next).toBeNull();
		expect(view.first?.part).toBe(ask);
		expect(view.last?.part).toBe(decision);
		expect(view.belowLevel).toBe(false);
		expect(view.cardNote).toBe("");
	});

	it("opens a picked pin, even one below the level", () => {
		const middle = surface(parts, {
			selection: { kind: "picked", uuid: risk.uuid },
		});
		expect(middle.card?.part).toBe(risk);
		expect(middle.sliderText).toBe("#2 Risk, 00:01, 2 of 3");
		expect(middle.previous?.part).toBe(ask);
		expect(middle.next?.part).toBe(decision);
		const below = surface(parts, {
			selection: { kind: "picked", uuid: finding.uuid },
		});
		expect(uuids(below.pins)).toEqual(parts.map(({ uuid }) => uuid));
		expect(below.card?.part).toBe(finding);
		expect(below.belowLevel).toBe(true);
		expect(below.cardNote).toBe(
			"At All messages, below Most · opened directly",
		);
	});

	it("ignores a pick that cannot open or is not in the block", () => {
		const unjudged = message();
		for (const uuid of [unjudged.uuid, "elsewhere"]) {
			const view = surface([...parts, unjudged], {
				selection: { kind: "picked", uuid },
			});
			expect(view.card?.part).toBe(decision);
		}
	});

	it("folds when asked, off the latest turn or block, or behind a long recap", () => {
		const folded = (over: Partial<Input>, turnParts = parts) =>
			surface(parts, { turnParts, ...over }).folded;
		expect(folded({ selection: { kind: "folded" } })).toBe(true);
		expect(folded({ latestTurn: false })).toBe(true);
		expect(folded({ latestBlock: false })).toBe(true);
		expect(folded({ latestBlock: true })).toBe(false);
		expect(folded({ hasRecap: true })).toBe(true);
		expect(folded({ hasRecap: true }, [ask, risk, decision])).toBe(false);
		expect(folded({ latestTurn: false, selection: { kind: "latest" } })).toBe(
			false,
		);
		expect(
			folded({ latestTurn: false, selection: { kind: "picked", uuid: "x" } }),
		).toBe(false);
	});

	it("opens no card while folded, and drops a folded pick below the level", () => {
		const view = surface(parts, {
			selection: { kind: "folded" },
		});
		expect(view.card).toBeNull();
		expect(view.sliderText).toBe("No message selected");
		expect(view.previous).toBeNull();
		expect(view.first?.part).toBe(ask);
		const offTurn = surface(parts, {
			latestTurn: false,
			selection: { kind: "picked", uuid: finding.uuid },
		});
		expect(offTurn.card?.part).toBe(finding);
	});

	it("reveals a cited pin without changing the level", () => {
		const view = surface(parts, { citedOrdinal: 4 });
		expect(view.citedOrdinal).toBe(4);
		expect(uuids(view.pins)).toEqual(parts.map(({ uuid }) => uuid));
		expect(view.level).toBe("balanced");
		expect(surface(parts).citedOrdinal).toBeNull();
		expect(surface(parts, { citedOrdinal: null }).pins).toHaveLength(3);
	});

	it("finds the visible pin nearest a strip position", () => {
		const view = surface(parts);
		expect(view.nearestPin(0)?.part).toBe(ask);
		expect(view.nearestPin(14)?.part).toBe(risk);
		expect(view.nearestPin(10)?.part).toBe(ask);
		expect(view.nearestPin(99)?.part).toBe(decision);
		expect(surface([finding]).nearestPin(0)).toBeNull();
	});

	it("follows a live turn only on automatic or latest selection", () => {
		expect(surface(parts, { live: true }).following).toBe(true);
		expect(
			surface(parts, { live: true, selection: { kind: "latest" } }).following,
		).toBe(true);
		expect(
			surface(parts, { live: true, selection: { kind: "folded" } }).following,
		).toBe(false);
		expect(surface(parts).following).toBe(false);
	});
});

describe("surfaceTurn read state", () => {
	it("counts unread visible pins and finds the next one after the card", () => {
		const first = judged("ask", { surfacingRead: false });
		const read = judged("risk", { surfacingRead: true });
		const third = judged("decision", { surfacingRead: false });
		const parts = [first, read, third, minor({ surfacingRead: false })];
		const view = surface(parts, {
			selection: { kind: "picked", uuid: read.uuid },
		});
		expect(view.unreadCount).toBe(2);
		expect(view.hasReadState).toBe(true);
		expect(view.nextUnread?.part).toBe(third);
		const wrapped = surface(parts);
		expect(wrapped.nextUnread?.part).toBe(first);
		const folded = surface(parts, { selection: { kind: "folded" } });
		expect(folded.nextUnread?.part).toBe(first);
	});

	it("has no read state or next unread when nothing is marked", () => {
		const view = surface([judged("ask"), judged("risk")]);
		expect(view.unreadCount).toBe(0);
		expect(view.hasReadState).toBe(false);
		expect(view.nextUnread).toBeNull();
	});

	it("lists the turn's unread part ids at the card level, plus a pending pin", () => {
		const elsewhere = judged("ask", { surfacingRead: false, partId: "p1" });
		const below = minor({ surfacingRead: false, partId: "p2" });
		const read = judged("risk", { surfacingRead: true, partId: "p3" });
		const noPart = judged("risk", { surfacingRead: false });
		const waiting = message({ surfacingRead: false, partId: "p4" });
		const parts = [read, noPart, below, waiting];
		const turnParts = [elsewhere, thinking, ...parts];
		const view = surface(parts, { turnParts, live: true });
		expect(view.unreadPartIds).toEqual(["p1", "p4"]);
		const all = surface(parts, {
			turnParts,
			live: true,
			view: { kind: "show", stop: "all" },
		});
		expect(all.unreadPartIds).toEqual(["p1", "p2", "p4"]);
		const unviewed = surface(parts, {
			turnParts,
			view: null,
			level: "all",
		});
		expect(unviewed.unreadPartIds).toEqual(["p1", "p2"]);
	});
});

describe("surfaceTurn numbers", () => {
	it("names every numbered message of the turn for reply references", () => {
		const ask = judged("ask", {
			surfacingOrdinal: 1,
			createdAt: START + 2000,
		});
		const finding = minor({ surfacingOrdinal: 2 });
		const view = surface([ask], {
			turnParts: [thinking, ask, message(), finding],
		});
		expect(view.numbers).toEqual([
			{
				number: 1,
				part: ask,
				level: "key",
				belowLevel: false,
				label: "Ask",
				builtinCategory: "ask",
				glyph: "?",
				colour: categoryColour(builtin("ask")),
				time: "00:02",
			},
			{
				number: 2,
				part: finding,
				level: "all",
				belowLevel: true,
				label: "Finding",
				builtinCategory: "finding",
				glyph: "●",
				colour: categoryColour(builtin("finding")),
				time: "00:00",
			},
		]);
		const unknown = surface([], {
			turnParts: [undated({ surfacingOrdinal: 5 })],
		});
		expect(unknown.numbers[0]).toMatchObject({
			label: "Message",
			glyph: "·",
			colour: undefined,
			builtinCategory: undefined,
			level: "hidden",
			belowLevel: true,
			time: "00:00",
		});
	});

	it("reads the open Ask from the whole turn", () => {
		const ask = judged("ask");
		expect(surface([], { turnParts: [ask] }).openAsk).toBe(ask);
		expect(surface([ask], { latestTurn: false }).openAsk).toBeNull();
	});
});

describe("surfacePinRows", () => {
	/** Pins at strip positions (%): each part gets a zero-width position at its x. */
	const pinsAt = (
		entries: readonly [SurfacePart, number][],
		over: Partial<Input> = {},
	) => {
		const parts = entries.map(([part]) => part);
		return surface(parts, {
			positions: entries.map(([, x]) => ({ left: x, width: 0 })),
			view: { kind: "show", stop: "all" },
			...over,
		});
	};
	const layout = (groups: ReturnType<typeof surfacePinRows>) =>
		groups.map((group) => ({
			leader: group.leader.part.uuid,
			members: uuids(group.members),
			row: group.row,
			x: group.x,
			left: Math.round(group.left * 10) / 10,
			width: Math.round(group.width * 10) / 10,
			tick: Math.round(group.tick * 10) / 10,
		}));

	it("gives spread pins their own pills, sized by number and mark", () => {
		const a = judged("ask", { surfacingOrdinal: 7 });
		const b = judged("risk", {
			surfacingOrdinal: 12,
			surfacingMark: { level: "key" },
		});
		const c = judged("decision");
		const view = pinsAt([
			[a, 10],
			[b, 50],
			[c, 100],
		]);
		expect(layout(surfacePinRows(view, 1000, false))).toEqual([
			{
				leader: a.uuid,
				members: [a.uuid],
				row: 0,
				x: 10,
				left: 85.7,
				width: 28.6,
				tick: 14.3,
			},
			{
				leader: b.uuid,
				members: [b.uuid],
				row: 0,
				x: 50,
				left: 478.4,
				width: 43.2,
				tick: 21.6,
			},
			{
				leader: c.uuid,
				members: [c.uuid],
				row: 0,
				x: 100,
				left: 978,
				width: 22,
				tick: 13,
			},
		]);
		expect(
			layout(surfacePinRows(view, 1000, true)).map(({ width }) => width),
		).toEqual([22, 30, 22]);
	});

	it("lays out a zero-width lane as 1000px, clamping pills inside it", () => {
		const a = judged("ask", { surfacingOrdinal: 1 });
		const b = judged("risk", { surfacingOrdinal: 2 });
		const view = pinsAt([
			[a, 0],
			[b, 100],
		]);
		expect(layout(surfacePinRows(view, 0, false))).toEqual([
			{
				leader: a.uuid,
				members: [a.uuid],
				row: 0,
				x: 0,
				left: 0,
				width: 28.6,
				tick: 9,
			},
			{
				leader: b.uuid,
				members: [b.uuid],
				row: 0,
				x: 100,
				left: 971.4,
				width: 28.6,
				tick: 19.6,
			},
		]);
	});

	it("stacks a crowded pin on the second row, then groups it into the pill before it", () => {
		const finding = minor({ surfacingOrdinal: 1 });
		const risk = judged("risk", { surfacingOrdinal: 2 });
		const decision = judged("decision", { surfacingOrdinal: 3 });
		const milestone = judged("milestone", { surfacingOrdinal: 4 });
		const view = pinsAt([
			[finding, 50],
			[risk, 50],
			[decision, 50],
			[milestone, 50],
		]);
		const groups = surfacePinRows(view, 1000, false);
		expect(layout(groups)).toEqual([
			{
				leader: finding.uuid,
				members: [finding.uuid],
				row: 0,
				x: 50,
				left: 485.7,
				width: 28.6,
				tick: 14.3,
			},
			{
				leader: risk.uuid,
				members: [risk.uuid, decision.uuid, milestone.uuid],
				row: 1,
				x: 50,
				left: 476.1,
				width: 47.8,
				tick: 23.9,
			},
		]);
	});

	it("leads a group with a Blocked, then the most urgent, then the latest", () => {
		const first = judged("finding", { surfacingOrdinal: 1 });
		const blocked = judged("blocked", { surfacingOrdinal: 2 });
		const ask = judged("ask", { surfacingOrdinal: 3 });
		const decision = judged("decision", { surfacingOrdinal: 4 });
		const replan = judged("replan", { surfacingOrdinal: 5 });
		const leaders = (parts: SurfacePart[]) =>
			surfacePinRows(
				pinsAt(
					parts.map((part) => [part, 50]),
					{ latestTurn: false },
				),
				1000,
				false,
			).map((group) => group.leader.part.uuid);
		expect(leaders([first, first, ask, blocked])).toEqual([
			first.uuid,
			blocked.uuid,
		]);
		expect(leaders([first, first, decision, replan])).toEqual([
			first.uuid,
			replan.uuid,
		]);
		const custom = message({
			surfacingProbabilities: null,
			surfacingMark: { level: "all" },
			surfacingOrdinal: 6,
		});
		expect(leaders([first, first, custom, decision])).toEqual([
			first.uuid,
			decision.uuid,
		]);
	});

	it("places the open Ask and the pending pin first and never groups them", () => {
		const finding = minor({ surfacingOrdinal: 1 });
		const risk = judged("risk", { surfacingOrdinal: 2 });
		const ask = judged("ask", { surfacingOrdinal: 3 });
		const waiting = message({ surfacingOrdinal: 4 });
		const view = pinsAt(
			[
				[finding, 50],
				[risk, 50],
				[ask, 50],
				[waiting, 50],
			],
			{ live: true },
		);
		expect(view.openAsk).toBe(ask);
		const groups = surfacePinRows(view, 1000, false);
		expect(
			groups.map((group) => ({
				row: group.row,
				members: uuids(group.members),
			})),
		).toEqual([
			{ row: 0, members: [ask.uuid] },
			{ row: 1, members: [waiting.uuid] },
			{ row: 1, members: [finding.uuid, risk.uuid] },
		]);
		expect(layout(groups).map(({ left, tick }) => [left, tick])).toEqual([
			[485.7, 14.3],
			[485.7, 14.3],
			[524.3, 9],
		]);
	});

	it("merges the closest neighbours when a row overflows the lane", () => {
		const parts = Array.from({ length: 8 }, (_, index) =>
			judged(index % 2 ? "risk" : "decision", { surfacingOrdinal: index + 1 }),
		);
		const view = pinsAt(parts.map((part, index) => [part, index * 14]));
		const groups = surfacePinRows(view, 100, false);
		expect(
			groups.map((group) => ({
				row: group.row,
				members: group.members.map((pin: SurfacePin) => pin.number),
			})),
		).toEqual([
			{ row: 0, members: [1] },
			{ row: 1, members: [2, 3, 4, 7, 8] },
			{ row: 0, members: [5, 6] },
		]);
		expect(
			layout(groups).map(({ left, width, tick }) => [left, width, tick]),
		).toEqual([
			[0, 28.6, 9],
			[0, 47.8, 14],
			[38.6, 47.8, 17.4],
		]);
		expect(groups[1]?.leader.number).toBe(8);
	});

	it("lets protected pins overlap rather than hide one", () => {
		const ask = judged("ask", { surfacingOrdinal: 1 });
		const waiting = message({ surfacingOrdinal: 2 });
		const view = pinsAt(
			[
				[ask, 50],
				[waiting, 50],
			],
			{ live: true },
		);
		const groups = surfacePinRows(view, 20, false);
		expect(layout(groups)).toEqual([
			{
				leader: ask.uuid,
				members: [ask.uuid],
				row: 0,
				x: 50,
				left: -8.6,
				width: 28.6,
				tick: 18.6,
			},
			{
				leader: waiting.uuid,
				members: [waiting.uuid],
				row: 1,
				x: 50,
				left: -8.6,
				width: 28.6,
				tick: 18.6,
			},
		]);
	});
});
