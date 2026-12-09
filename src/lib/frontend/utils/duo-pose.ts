/**
 * The iPhone Duo's four poses, recognised from the installed PWA's viewport and
 * safe-area insets. Thresholds bracket the on-device probe (iOS 27, standalone,
 * dpr 3), where insets are T/R/B/L:
 *
 *   folded portrait     466x657  0/84/34/0
 *   folded landscape    678x445  0/84/34/0
 *   unfolded landscape  951x648  0/84/34/0
 *   unfolded portrait   669x930  61/0/34/0
 *
 * iOS 27.2 dropped the strip: every pose reports side insets 0 and bottom 34.
 * Its poses come from the 466x678 screen and the layout viewport's size band,
 * and only when the inset rule above finds nothing:
 *
 *   folded portrait     382x678
 *   folded landscape    594x466
 *   unfolded landscape  867x669
 *   unfolded portrait   669x869
 *
 * Anything outside the bands is null, so an unknown device or a future iOS
 * falls back to the ordinary layout rather than a wrong pose.
 */

/** The strip poses. Strip-rail CSS keys on these values, so 27.2 cannot reach it. */
type StripPose =
	| "duo-folded-portrait"
	| "duo-folded-landscape"
	| "duo-unfolded-landscape"
	| "duo-unfolded-portrait";

/** The iOS 27.2 poses: no strip, so no "duo-" prefix for strip rules to match. */
type Duo27Pose =
	| "duo27-folded-portrait"
	| "duo27-folded-landscape"
	| "duo27-unfolded-landscape"
	| "duo27-unfolded-portrait";

export type DuoPose = StripPose | Duo27Pose;

export type PoseInput = {
	/** Layout viewport, which the keyboard leaves alone. */
	width: number;
	height: number;
	/** window.screen, which no pose, rotation or keyboard changes on the Duo. */
	screen: { width: number; height: number };
	standalone: boolean;
	insets: { top: number; right: number; bottom: number; left: number };
};

/** Below this an inset counts as absent; landscape iPhone notches sit far above it. */
const NO_INSET = 8;

/** The right-edge strip every pose but unfolded portrait shows, with no left inset. */
const hasStrip = ({ right, left }: PoseInput["insets"]): boolean =>
	right >= 76 && right <= 92 && left < NO_INSET;

const stripPose = (portrait: boolean, width: number): StripPose | null => {
	if (portrait) return width < 600 ? "duo-folded-portrait" : null;
	return width < 768 ? "duo-folded-landscape" : "duo-unfolded-landscape";
};

/** Unfolded portrait's top status bar, no side insets, at its 600-767 width. */
const isUnfoldedPortraitBand = (
	width: number,
	{ top, right, left }: PoseInput["insets"],
): boolean =>
	right < NO_INSET &&
	left < NO_INSET &&
	top >= 55 &&
	top <= 67 &&
	width >= 600 &&
	width < 768;

function insetPose({ width, height, insets }: PoseInput): StripPose | null {
	// Orientation comes from the same size it is checked against, so a rotation
	// frame can never pair one pose's orientation with another's width.
	const portrait = height >= width;
	if (hasStrip(insets)) return stripPose(portrait, width);
	return portrait && isUnfoldedPortraitBand(width, insets)
		? "duo-unfolded-portrait"
		: null;
}

/** Inclusive CSS px bands around each measured 27.2 size. */
const DUO27_BANDS: ReadonlyArray<{
	pose: Duo27Pose;
	width: readonly [number, number];
	height: readonly [number, number];
}> = [
	{ pose: "duo27-folded-portrait", width: [360, 420], height: [620, 700] },
	{ pose: "duo27-folded-landscape", width: [560, 720], height: [420, 500] },
	{ pose: "duo27-unfolded-landscape", width: [820, 960], height: [580, 700] },
	{ pose: "duo27-unfolded-portrait", width: [640, 700], height: [820, 960] },
];

const within = (value: number, [min, max]: readonly [number, number]) =>
	value >= min && value <= max;

function screenPose({
	width,
	height,
	screen,
	insets,
}: PoseInput): Duo27Pose | null {
	const duoScreen =
		Math.min(screen.width, screen.height) === 466 &&
		Math.max(screen.width, screen.height) === 678;
	if (!duoScreen || insets.left >= NO_INSET || insets.right >= NO_INSET)
		return null;
	return (
		DUO27_BANDS.find(
			(band) => within(width, band.width) && within(height, band.height),
		)?.pose ?? null
	);
}

export function classifyDuoPose(input: PoseInput): DuoPose | null {
	if (!input.standalone) return null;
	return insetPose(input) ?? screenPose(input);
}

/**
 * The poses that draw the Duo pieces both families share (session header, chip
 * row, composer gap): the strip's folded portrait, and every 27.2 pose but
 * unfolded landscape, which is the desktop layout. The strip's other poses keep
 * their own strip-only layouts.
 */
export const isDuo = (pose: string): boolean =>
	pose === "duo-folded-portrait" ||
	pose === "duo27-folded-portrait" ||
	pose === "duo27-folded-landscape" ||
	pose === "duo27-unfolded-portrait";

/**
 * The 27.2 poses whose composer is one row while the keyboard is closed:
 * Attach, field, Model, Send. Effort, Permissions and Directory wait in the
 * Model sheet, and typing hands off to the full two-row composer.
 */
export const hasOneRowComposer = (pose: string): boolean =>
	pose === "duo27-folded-portrait";

/**
 * The 27.2 poses wide enough for every composer control on the field's row,
 * Model with its name, whatever the keyboard does: nothing waits in a sheet,
 * so there is nothing to hand off.
 */
export const hasInlineComposer = (pose: string): boolean =>
	pose === "duo27-folded-landscape";
