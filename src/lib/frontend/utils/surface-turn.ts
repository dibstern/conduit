import {
	type Category,
	type CategorySet,
	type SurfacingMark,
	surfacingLevel,
} from "../../contracts/category-set.js";
import type { AssistantMessage } from "../types.js";
import { categoryColour } from "./category-colour.js";
import {
	cardLevelFor,
	type PanelView,
	pendingMessage,
	SURFACE_RANK as rank,
	STOPS,
	type SurfaceLevel,
	stopForLevel,
} from "./turn-stops.js";
import type { ActivityPart } from "./turns.js";

export type { SurfaceLevel } from "./turn-stops.js";

/** Which card the turn shows: auto follows the turn's default fold, latest pins the newest card open. */
export type CardSelection =
	| { kind: "auto" }
	| { kind: "latest" }
	| { kind: "picked"; uuid: string }
	| { kind: "folded" };

export type SurfaceCommand =
	| { kind: "step"; to: "previous" | "next" | "first" | "last" }
	| { kind: "number"; n: number }
	| { kind: "ask" }
	| { kind: "unread" }
	| { kind: "summary" }
	| { kind: "toggleRead" }
	| { kind: "reply" }
	| { kind: "fold" }
	| { kind: "collapse" };

const KEY_COMMANDS = new Map<string, SurfaceCommand>([
	["ArrowLeft", { kind: "step", to: "previous" }],
	["ArrowRight", { kind: "step", to: "next" }],
	["Home", { kind: "step", to: "first" }],
	["End", { kind: "step", to: "last" }],
	["a", { kind: "ask" }],
	["u", { kind: "unread" }],
	["s", { kind: "summary" }],
	["m", { kind: "toggleRead" }],
	["r", { kind: "reply" }],
	["Escape", { kind: "fold" }],
	["h", { kind: "collapse" }],
]);

/** Parse one focused-turn key: digits accumulate a message number that Enter jumps to; any other key clears it. */
export function surfaceKey(
	buffer: string,
	key: string,
): { buffer: string; command: SurfaceCommand | null } {
	if (/^\d$/.test(key))
		return { buffer: (buffer + key).slice(-8), command: null };
	if (key === "Enter")
		return {
			buffer: "",
			command: buffer ? { kind: "number", n: Number(buffer) } : null,
		};
	return { buffer: "", command: KEY_COMMANDS.get(key) ?? null };
}

export type SurfacePart = AssistantMessage & {
	/** Annotation owners supply these; surfacing never writes them. */
	surfacingMark?: SurfacingMark | null;
	surfacingRead?: boolean;
};

/** Settled messages without a verdict remain readable in the log. */
export function canOpenSurfaceMessage(
	part: SurfacePart,
	live: boolean,
): boolean {
	return (
		live || part.surfacingProbabilities !== undefined || !!part.surfacingMark
	);
}

/** A message's verdict: Jev's probabilities, overridden by any mark. */
function verdictOf(part: SurfacePart, categorySet: CategorySet) {
	return surfacingLevel(
		{ probabilities: part.surfacingProbabilities ?? null },
		categorySet,
		part.surfacingMark ?? undefined,
	);
}

/** The latest visible Ask belongs only to the transcript's last Turn. */
export function openAsk(
	turnParts: readonly ActivityPart[],
	categorySet: CategorySet,
	latestTurn: boolean,
): SurfacePart | null {
	if (!latestTurn) return null;
	for (let i = turnParts.length - 1; i >= 0; i--) {
		const part = turnParts[i];
		if (part?.type !== "assistant") continue;
		const result = verdictOf(part, categorySet);
		if (result.category === "ask" && result.level !== "hidden") return part;
	}
	return null;
}

export function surfaceTime(milliseconds: number): string {
	const seconds = Math.max(0, Math.floor(milliseconds / 1000));
	return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

export type SurfaceTurnInput = {
	parts: readonly ActivityPart[];
	turnParts?: readonly ActivityPart[];
	positions: readonly { left: number; width: number }[];
	categorySet: CategorySet;
	level: SurfaceLevel;
	view: PanelView | null;
	live: boolean;
	latestTurn: boolean;
	latestBlock?: boolean;
	start: number;
	selection: CardSelection;
	hasRecap?: boolean;
	/** A summary citation can reveal its pin without changing the chosen level. */
	citedOrdinal?: number | null;
};

const categoryOf = (categorySet: CategorySet, id: string | null) =>
	categorySet.categories.find((category) => category.id === id);

const builtinId = (category: Category | undefined) =>
	category?.origin === "builtin" ? category.id : undefined;

const partTime = (part: SurfacePart, start: number) =>
	surfaceTime((part.createdAt ?? start) - start);

const numberText = (number: number | undefined) =>
	number === undefined ? "Pending" : `#${number}`;

const readText = (read: boolean | undefined) =>
	read === undefined ? "" : read ? ", read" : ", unread";

/** A step's centre on the strip. */
const centre = (position: { left: number; width: number } | undefined) =>
	(position?.left ?? 0) + (position?.width ?? 0) / 2;

/** How a pin reads. A pending message waits for Jev, whatever its category. */
function messageFace(category: Category | undefined, pending: boolean) {
	return pending
		? { label: "Waiting for Jev", glyph: "…", colour: "var(--color-accent)" }
		: {
				label: category?.label ?? "Message",
				glyph: category?.glyph ?? "·",
				colour: categoryColour(category),
			};
}

function surfaceMessage(
	part: SurfacePart,
	step: number,
	pending: boolean,
	input: SurfaceTurnInput,
) {
	const result = verdictOf(part, input.categorySet);
	const category = categoryOf(input.categorySet, result.category);
	const time = partTime(part, input.start);
	const number = part.surfacingOrdinal;
	const face = messageFace(category, pending);
	return {
		part,
		step,
		number,
		time,
		pending,
		...result,
		x: centre(input.positions[step]),
		label: face.label,
		builtinCategory: builtinId(category),
		glyph: face.glyph,
		colour: face.colour,
		read: part.surfacingRead,
		name: `${numberText(number)} ${face.label}, ${time}${readText(part.surfacingRead)}`,
	};
}

type SurfaceMessage = ReturnType<typeof surfaceMessage>;
type TurnMessage = { part: SurfacePart } & ReturnType<typeof verdictOf>;

function surfaceMessages(input: SurfaceTurnInput): SurfaceMessage[] {
	const pendingPart = pendingMessage(input.parts, input.live);
	return input.parts.flatMap((part, step) =>
		part.type === "assistant"
			? [surfaceMessage(part, step, part === pendingPart, input)]
			: [],
	);
}

function turnMessagesOf(
	parts: readonly ActivityPart[],
	categorySet: CategorySet,
): TurnMessage[] {
	return parts.flatMap((part) =>
		part.type === "assistant"
			? [{ part, ...verdictOf(part, categorySet) }]
			: [],
	);
}

function pickedMessage(
	messages: readonly SurfaceMessage[],
	selection: CardSelection,
	live: boolean,
): SurfaceMessage | undefined {
	const uuid = selection.kind === "picked" ? selection.uuid : null;
	return messages.find(
		({ part }) => part.uuid === uuid && canOpenSurfaceMessage(part, live),
	);
}

function isFolded(
	input: SurfaceTurnInput,
	turnMessages: readonly TurnMessage[],
): boolean {
	if (input.selection.kind === "folded") return true;
	if (input.selection.kind !== "auto") return false;
	const short =
		turnMessages.filter(({ level }) => level !== "hidden").length < 4;
	return (
		!input.latestTurn ||
		input.latestBlock === false ||
		(!!input.hasRecap && !short)
	);
}

const isFullLog = (view: PanelView | null) =>
	view?.kind === "show" && view.stop === "log";

/** A message gets a pin when it is visible, the unfolded pick, or the cited one. */
function isPinned(
	message: SurfaceMessage,
	visible: readonly SurfaceMessage[],
	open: SurfaceMessage | undefined,
	citedOrdinal: number | null | undefined,
): boolean {
	return (
		visible.includes(message) ||
		message === open ||
		(citedOrdinal != null && message.number === citedOrdinal)
	);
}

// Answer has no automatic content, even while Jev is pending. A direct pick
// can still open its one pin without admitting a citation or the live edge.
function shownAt(
	level: SurfaceLevel,
	messages: readonly SurfaceMessage[],
	picked: SurfaceMessage | undefined,
	folded: boolean,
	input: SurfaceTurnInput,
) {
	if (level === "final")
		return { visible: [], pins: picked ? [picked] : [], empty: false };
	const visible = messages.filter(
		(message) => message.pending || rank[message.level] >= rank[level],
	);
	const open = folded ? undefined : picked;
	return {
		visible,
		// Full log pins at All messages but lists every message, so it is never empty.
		empty: visible.length === 0 && !isFullLog(input.view),
		pins: messages.filter((message) =>
			isPinned(message, visible, open, input.citedOrdinal),
		),
	};
}

function cardTarget(
	cardLevel: SurfaceLevel | null,
	folded: boolean,
	picked: SurfaceMessage | undefined,
	visible: readonly SurfaceMessage[],
): SurfaceMessage | null {
	if (cardLevel === null || folded) return null;
	return picked ?? visible.at(-1) ?? null;
}

const isBelowLevel = (target: SurfaceMessage | null, level: SurfaceLevel) =>
	target !== null && !target.pending && rank[target.level] < rank[level];

function nearestTo<T extends { x: number }>(pins: readonly T[], x: number) {
	return pins.reduce<T | null>(
		(nearest, pin) =>
			!nearest || Math.abs(pin.x - x) < Math.abs(nearest.x - x) ? pin : nearest,
		null,
	);
}

function sliderText(
	target: SurfaceMessage | null,
	cardIndex: number,
	pinCount: number,
): string {
	return target
		? `${numberText(target.number)} ${target.label}, ${target.time}, ${cardIndex + 1} of ${pinCount}`
		: "No message selected";
}

function cardNote(
	belowLevel: boolean,
	target: SurfaceMessage | null,
	level: SurfaceLevel,
): string {
	return belowLevel && target
		? `At ${STOPS[stopForLevel(target.level)].short}, below ${STOPS[level].short} · opened directly`
		: "";
}

function nextUnreadAfter(
	unread: readonly SurfaceMessage[],
	target: SurfaceMessage | null,
): SurfaceMessage | null {
	const step = target?.step ?? -1;
	return unread.find((message) => message.step > step) ?? unread[0] ?? null;
}

// The recap and its bulk action cover the whole turn, including hand-backs.
function unreadPartIds(
	turnMessages: readonly TurnMessage[],
	level: SurfaceLevel,
	visible: readonly SurfaceMessage[],
): string[] {
	const pendingPin = (part: SurfacePart) =>
		visible.some((pin) => pin.pending && pin.part === part);
	return turnMessages.flatMap(({ part, level: messageLevel }) =>
		part.surfacingRead === false &&
		part.partId &&
		(rank[messageLevel] >= rank[level] || pendingPin(part))
			? [part.partId]
			: [],
	);
}

// Everything a reply reference names, for any message the turn's summary can cite.
function replyNumbers(
	turnMessages: readonly TurnMessage[],
	input: SurfaceTurnInput,
	level: SurfaceLevel,
) {
	return turnMessages.flatMap(({ part, level: messageLevel, category: id }) => {
		if (part.surfacingOrdinal === undefined) return [];
		const category = categoryOf(input.categorySet, id);
		const builtinCategory = builtinId(category);
		const face = messageFace(category, false);
		return [
			{
				number: part.surfacingOrdinal,
				part,
				level: messageLevel,
				belowLevel: rank[messageLevel] < rank[level],
				label: face.label,
				builtinCategory,
				glyph: face.glyph,
				colour: builtinCategory === undefined ? undefined : face.colour,
				time: partTime(part, input.start),
			},
		];
	});
}

const isFollowing = ({ live, selection }: SurfaceTurnInput) =>
	live && (selection.kind === "auto" || selection.kind === "latest");

function neighbours<T>(pins: readonly T[], cardIndex: number) {
	return {
		previous: pins[cardIndex - 1] ?? null,
		next: pins[cardIndex + 1] ?? null,
		first: pins[0] ?? null,
		last: pins.at(-1) ?? null,
	};
}

/** All display policy for one block. The strip supplies its own scale, including seams. */
export function surfaceTurn(input: SurfaceTurnInput) {
	const cardLevel = cardLevelFor(input.view);
	const level = cardLevel ?? input.level;
	const turnParts = input.turnParts ?? input.parts;
	const messages = surfaceMessages(input);
	const turnMessages = turnMessagesOf(turnParts, input.categorySet);
	const picked = pickedMessage(messages, input.selection, input.live);
	const folded = isFolded(input, turnMessages);
	const shown = shownAt(level, messages, picked, folded, input);
	const visible: SurfaceMessage[] = shown.visible;
	const pins = cardLevel === null ? [] : shown.pins;
	const target = cardTarget(cardLevel, folded, picked, visible);
	const cardIndex = target ? pins.indexOf(target) : -1;
	const belowLevel = isBelowLevel(target, level);
	const unread = visible.filter(({ read }) => read === false);
	return {
		level,
		nearestPin: (x: number) =>
			cardLevel === null ? null : nearestTo(visible, x),
		pins,
		citedOrdinal: input.citedOrdinal ?? null,
		messages,
		card: target,
		cardIndex,
		folded,
		belowLevel,
		sliderText: sliderText(target, cardIndex, pins.length),
		cardNote: cardNote(belowLevel, target, level),
		openAsk: openAsk(turnParts, input.categorySet, input.latestTurn),
		unreadCount: unread.length,
		unreadPartIds: unreadPartIds(turnMessages, level, visible),
		hasReadState: messages.some(({ read }) => read !== undefined),
		nextUnread: nextUnreadAfter(unread, target),
		notJudgedCount: messages.filter(
			({ part }) => part.surfacingProbabilities === null,
		).length,
		numbers: replyNumbers(turnMessages, input, level),
		following: isFollowing(input),
		...neighbours(pins, cardIndex),
		empty: shown.empty,
	};
}

export type SurfaceTurn = ReturnType<typeof surfaceTurn>;
export type SurfacePin = SurfaceTurn["pins"][number];

export interface SurfacePinGroup {
	/** The member the pill names when none of its members is open. */
	leader: SurfacePin;
	/** In strip order. */
	members: SurfacePin[];
	row: 0 | 1;
	/** The first member's strip position (%), where the pill's tick lands. */
	x: number;
	left: number;
	width: number;
	/** The tick's offset inside the pill, in px. */
	tick: number;
}

const URGENCY: Readonly<Record<string, number>> = {
	ask: 0,
	blocked: 1,
	risk: 2,
	scope: 2,
	replan: 3,
	correction: 3,
	decision: 3,
	finding: 4,
	milestone: 4,
};
const PILL_GAP = 10;
const DIGIT_WIDTH = 6.6;

type Lane = { width: number; phone: boolean };

// A Blocked always leads; otherwise the most urgent, then the latest.
const urgency = (pin: SurfacePin) =>
	pin.category === "blocked" ? -1 : (URGENCY[pin.category ?? ""] ?? 5);

const chipWidth = (pin: SurfacePin, phone: boolean) =>
	22 +
	(phone ? 0 : String(pin.number ?? "").length * DIGIT_WIDTH) +
	(pin.part.surfacingMark ? 8 : 0);

function pill(
	members: SurfacePin[],
	row: 0 | 1,
	x: number,
	lane: Lane,
): SurfacePinGroup {
	// Sized for the widest member, so the pill keeps its width as the open member changes.
	const width =
		Math.max(...members.map((pin) => chipWidth(pin, lane.phone))) +
		(members.length > 1
			? 6 + `+${members.length - 1}`.length * DIGIT_WIDTH
			: 0);
	const leader = members.reduce((best, pin) =>
		(urgency(pin) - urgency(best) || best.step - pin.step) < 0 ? pin : best,
	);
	return {
		leader,
		members: [...members].sort((a, b) => a.step - b.step),
		row,
		x,
		width,
		left: Math.min(
			Math.max((x / 100) * lane.width - width / 2, 0),
			lane.width - width,
		),
		tick: 0,
	};
}

const clear = (a: SurfacePinGroup, b: SurfacePinGroup) =>
	a.left + a.width + PILL_GAP <= b.left ||
	b.left + b.width + PILL_GAP <= a.left;

const firstClearRow = (
	groups: readonly SurfacePinGroup[],
	chip: SurfacePinGroup,
) =>
	([0, 1] as const).find((row) =>
		groups.every((group) => group.row !== row || clear(group, chip)),
	);

/** The open Ask and the pending pin go first and are never grouped; every other
 *  pin takes the first row with room or joins the pill placed before it. */
function placePins(
	pins: readonly SurfacePin[],
	fixed: (pin: SurfacePin) => boolean,
	lane: Lane,
): SurfacePinGroup[] {
	const groups: SurfacePinGroup[] = [];
	let host: SurfacePinGroup | undefined;
	for (const pin of [
		...pins.filter(fixed),
		...pins.filter((pin) => !fixed(pin)),
	]) {
		const chip = pill([pin], 0, pin.x, lane);
		const row = firstClearRow(groups, chip);
		if (row === undefined && host && !fixed(pin)) {
			Object.assign(host, pill([...host.members, pin], host.row, host.x, lane));
			continue;
		}
		const placed = { ...chip, row: row ?? 1 };
		groups.push(placed);
		if (!fixed(pin)) host = placed;
	}
	return groups;
}

/** Push overlapping pills right, then back inside the lane's right edge. */
function pushInside(items: readonly SurfacePinGroup[], row: 0 | 1, lane: Lane) {
	let edge = 0;
	for (const group of items) {
		group.left = Math.max(pill(group.members, row, group.x, lane).left, edge);
		edge = group.left + group.width + PILL_GAP;
	}
	edge = lane.width + PILL_GAP;
	for (const group of [...items].reverse()) {
		group.left = Math.min(group.left, edge - PILL_GAP - group.width);
		edge = group.left;
	}
}

/** The two neighbouring groupable pills closest together. */
const closestPair = (
	items: readonly SurfacePinGroup[],
	fixed: (pin: SurfacePin) => boolean,
) =>
	items
		.slice(1)
		.map((group, index) => [items[index], group] as const)
		.filter(
			(pair): pair is readonly [SurfacePinGroup, SurfacePinGroup] =>
				!!pair[0] && !fixed(pair[0].leader) && !fixed(pair[1].leader),
		)
		.sort(([a, b], [c, d]) => b.x - a.x - (d.x - c.x))[0];

/** A row that still overflows merges its closest groupable neighbours. */
function packRow(
	groups: SurfacePinGroup[],
	row: 0 | 1,
	fixed: (pin: SurfacePin) => boolean,
	lane: Lane,
) {
	for (;;) {
		const items = groups
			.filter((group) => group.row === row)
			.sort((a, b) => a.x - b.x);
		pushInside(items, row, lane);
		if ((items[0]?.left ?? 0) >= 0) return;
		const closest = closestPair(items, fixed);
		// Only protected pins are left to merge; let them overlap rather than hide one.
		if (!closest) return;
		const [first, second] = closest;
		Object.assign(
			first,
			pill([...first.members, ...second.members], row, first.x, lane),
		);
		groups.splice(groups.indexOf(second), 1);
	}
}

/**
 * Lays the pins into two rows. The open Ask and the pending pin go first and are
 * never grouped; every other pin, in strip order, takes the first row with room or
 * joins the pill placed before it. A row that still overflows merges its closest
 * groupable neighbours. Density is presentation only: stepping and scrubbing still
 * reach every pin.
 */
export function surfacePinRows(
	view: Pick<SurfaceTurn, "pins" | "openAsk">,
	laneWidth: number,
	phone: boolean,
): SurfacePinGroup[] {
	const lane = { width: laneWidth > 0 ? laneWidth : 1000, phone };
	const fixed = (pin: SurfacePin) =>
		pin.pending || pin.part.uuid === view.openAsk?.uuid;
	const groups = placePins(view.pins, fixed, lane);
	for (const row of [0, 1] as const) packRow(groups, row, fixed, lane);
	for (const group of groups)
		group.tick = Math.min(
			Math.max((group.x / 100) * lane.width - group.left, 9),
			group.width - 9,
		);
	return groups.sort((a, b) => a.x - b.x || a.row - b.row);
}
