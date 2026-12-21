// Auto-discovers ALL stories from the built Storybook index.json and takes
// a screenshot of each. Uses Playwright's toHaveScreenshot() for golden-file
// comparison with a configurable diff threshold.
//
// Run:  pnpm test:storybook-visual           (compare against golden snapshots)
//       pnpm test:storybook-visual:update    (regenerate golden snapshots)
//
// Prerequisites: pnpm storybook:build (generates dist/storybook/)

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import { errors, expect, test } from "@playwright/test";
import {
	freezeAnimations,
	waitForFonts,
} from "../e2e/helpers/visual-helpers.js";

interface StoryEntry {
	id: string;
	title: string;
	name: string;
	type: "story" | "docs";
	tags?: string[];
}

const VIEWPORT_CAPTURE_TAG = "viewport-capture";
const PHONE_VIEWPORT_TAG = "visual-phone-viewport";
/** A 393x667 phone, short enough that its open keyboard folds the Question dock. */
const SHORT_PHONE_VIEWPORT_TAG = "visual-short-phone-viewport";
const POINTER_HOVER_TAG = "visual-pointer-hover";

const LIGHT_STORY_IDS = new Set([
	// The Answer message's quote border and the settled Asked rows' dim tails.
	"chat-answermessage--single",
	"chat-answermessage--question-set",
	"chat-answermessage--secret",
	"chat-answermessage--codex-follow-up",
	"chat-toolquestioncard--log-answered",
	"chat-toolquestioncard--log-skipped",
	"chat-toolquestioncard--log-not-answered",
	// The Continuation row's chevron, dim counts and ticking time.
	"chat-continuationrow--folded",
	"chat-continuationrow--open",
	"chat-continuationrow--live",
	"overlays-connectoverlay--connecting",
	"ui-conduitlogo--loading",
	"ui-sessionstatusglyph--running",
	"ui-sessionstatusglyph--monitoring",
	"ui-sessionstatusglyph--unread",
	"ui-sessionstatusglyph--idle",
	"input-filemenu--loading",
	"file-fileviewer--loading",
	// The OpenCode mark is drawn from the text colour and must stay legible.
	"ui-icon--open-code-mark",
	// The sidebar and the file browser expose the main navigation palette.
	"layout-sidebar--default",
	"file-sidebarfilepanel--expanded-directory",
	// Populated and open-shelf lists expose grouping, borders, and nested surfaces.
	"session-sessionlist--with-items",
	"session-sessionlist--all-groups",
	"session-sessionlist--pinned-and-settled-shelf-open",
	"session-sessionlist--grouped-by-project",
	// Select mode tints the header, rows, and action bar with the accent.
	"session-sessionlist--select-mode",
	// The drafts tray is a raised box whose border and fill differ per theme.
	"session-sessionlist--drafts-tray-open",
	"session-sessionlist--drafts-tray-collapsed",
	"session-draftitem--one-line",
	// Row tiers and hover actions expose status colours and action contrast.
	"session-sessionitem--needs-approval",
	"session-sessionitem--needs-reply",
	"session-sessionitem--processing",
	"session-sessionitem--idle",
	"session-sessionitem--settled",
	"session-sessionitem--hover-actions",
	"session-sessionitem--settled-hover-actions",
	// The context menu has a separate floating surface and selection states.
	"session-sessioncontextmenu--default",
	// Conversation, markdown, and user bubbles cover the transcript palette.
	"chat-messagelist--full-conversation",
	"chat-assistantmessage--rich-markdown",
	"chat-usermessage--default",
	// Empty, processing, and contextual composer states expose input boundaries.
	"input-inputarea--empty",
	"input-inputarea--processing",
	"input-inputarea--with-context-bar",
	// Menus and the shortcut sheet cover popovers and larger overlays.
	"ui-menu--default",
	"ui-menu--sheet",
	"ui-dialog--default",
	"ui-dialog--dark-backdrop",
	"ui-dialog--subtle-backdrop",
	"project-projectdialog--empty",
	"project-projectdialog--path-matches-open",
	"project-projectdialog--several-folders",
	"project-projectdialog--new-folder",
	"project-projectdialog--errors",
	"project-projectdialog--warnings",
	"project-projectdialog--suggestions-open",
	"project-projectdialog--edit",
	"layout-sessionbar--collapsed",
	"layout-sessionbar--overflow-menu-open",
	"input-commandmenu--open",
	"session-shortcutsheet--default",
	// Toast cards wear the inverse primary button and an accent emphasis;
	// settings uses a blurred overlay surface.
	"overlays-toast--default-toast",
	"overlays-toast--warn-with-all-actions",
	"overlays-toast--error-with-all-actions",
	"overlays-settingspanel--default",
	// Terminal output consumes the JS-side theme palette as well as CSS tokens.
	"terminal-terminaltab--with-output",
	// The Question dock and the frame it joins.
	"ui-composerstrip--strip",
	"ui-composerstrip--dock",
	"ui-composerstrip--dock-collapsed",
	"ui-button--chip",
	"ui-composerframe--default",
	"ui-composerframe--joined",
	"input-questiondock--single-select-picked",
	"input-questiondock--multi-select",
	"input-questiondock--secret",
	"input-questiondock--options-only",
	"input-questiondock--skip-open-code",
	"input-questiondock--more-waiting",
	"input-questiondock--child-asker",
	"input-questiondock--submitting",
	"input-questiondock--send-error",
	"input-questiondock--parked-draft",
	"input-questiondock--menu-open",
	"input-questiondock--above-edit",
	"input-questiondock--answered-tab",
	"input-questiondock--tabs-overflowing",
	"ui-tabs--question",
	"input-questiondock--async-strip",
	"input-questiondock--async-strip-no-chips",
	"input-questiondock--async-strip-overflow",
	"input-questiondock--blocking-collapsed",
	"input-questiondock--async-expanded",
	"input-questiondock--phone-keyboard-fold",
	"input-questiondock--phone-keyboard-expanded",
	"chat-toolquestioncard--async-open",
]);

/** Fidelity-gate mode for migration swap commits — see playwright.config.ts. */
const STRICT = process.env["VISUAL_STRICT"] === "1";

/**
 * Re-test the known-flaky list instead of trusting it: `VISUAL_STRICT_ALL=1`
 * ignores STRICT_NONDETERMINISTIC entirely.
 *
 * A skip list with no way to re-run its members goes stale silently, and then
 * a story that was fixed months ago is still excluded from the only gate that
 * would notice it regressing. It also makes the list unfalsifiable as evidence:
 * measuring flake before adding an entry and after adding it compares different
 * denominators, so the second number looks like an improvement it did not earn.
 */
const STRICT_ALL = process.env["VISUAL_STRICT_ALL"] === "1";

/**
 * Stories that a strict recapture cannot reproduce on the very next strict run.
 *
 * Deliberately EMPTY, and that emptiness is the assertion: as of 2026-08-06
 * every story in the suite is held to zero-diff, with none exempted.
 *
 * It last held `ui-menu--arrow-key-navigation`, whose capture was a coin flip
 * between two focus states. That entry is gone because the component defect it
 * named is fixed (conduit-test-de3.24), not because the flake was tolerated.
 *
 * It held five entries until conduit-test-de3.20 root-caused all of them, and
 * every one of those five reasons was wrong — which is the argument for keeping
 * the map rather than deleting it. Two of the three diagnoses written here were
 * guesses that read like findings:
 *
 * - `chat-thinkingblock--active` was blamed on an animation the freeze "does
 *   not reach". It draws its label from `Math.random()` (see `pinRandomness`).
 * - The three `overlays-settingspanel--*` entries were blamed on shared module
 *   state across parallel workers. It is GPU compositing noise on the corners
 *   of a panel above a blurred backdrop, fixed by launch flags in
 *   playwright.config.ts — story isolation would not have touched it.
 *
 * So: an entry here is a confession that a story is not covered by the gate,
 * never an explanation. Add one only with a measured failure rate, and treat
 * the reason string as a hypothesis to disprove. `VISUAL_STRICT_ALL=1` is what
 * makes that possible — without a re-test switch a skip list's own membership
 * is unfalsifiable and silently outlives the bug.
 */
const STRICT_NONDETERMINISTIC: Record<string, string> = {};

function loadStories(): StoryEntry[] {
	const cwd = process.env["STORYBOOK_CWD"] ?? process.cwd();
	const indexPath = join(cwd, "dist", "storybook", "index.json");
	const data = JSON.parse(readFileSync(indexPath, "utf-8"));
	const entries: Record<string, StoryEntry> =
		data.entries ?? data.stories ?? {};
	return Object.values(entries).filter((e) => e.type === "story");
}

/**
 * Freeze the page's wall clock so a story cannot bake the capture time into its
 * baseline.
 *
 * Found 2026-09-17: `stories/turn-fixtures.ts` anchors its stamps to
 * `Date.now()` so a live turn keeps ticking while you browse Storybook by hand.
 * That is the right call for the dev experience and fatal for a baseline: the
 * turn ledger renders absolute clock times (08:07 AM vs 08:36 AM across two
 * runs half an hour apart) and TurnActivity sizes its progress rail from
 * `now - start`, so five stories could never match themselves twice.
 *
 * `setFixedTime` pins `Date.now()`/`new Date()` and leaves timers running, so
 * the existing settle waits still work. The instant matches the `createdAt` in
 * `stories/mocks.ts`, which keeps the message-timestamp baselines where they
 * already are.
 */
const FIXED_CLOCK = new Date("2026-02-25T10:14:00Z");

async function pinClock(page: import("@playwright/test").Page): Promise<void> {
	await page.clock.setFixedTime(FIXED_CLOCK);
}

/**
 * Pin `Math.random` so a story cannot bake a coin flip into its baseline.
 *
 * Found 2026-08-06 (conduit-test-de3.20): ThinkingBlock.svelte:29 picks its
 * label from `Math.random()` over 57 verbs, so Chat/ThinkingBlock > Active had
 * a 1-in-57 chance per capture of matching its own baseline. The committed
 * images prove how long that survived — the darwin baseline reads "Simulating…"
 * and the linux one reads "Brewing…" for the same story. The default 1%
 * tolerance is wider than a word, so nothing ever went red.
 *
 * This lives in the harness rather than in the component or the one story on
 * purpose: fixing the component leaves the next entropy-drawing story to repeat
 * it, and "never call Math.random in a story with a committed baseline" is a
 * rule someone has to remember. Here it is a property of the capture
 * environment instead.
 *
 * A counter-based sequence, NOT a constant: a constant would make two
 * Math.random-derived DOM ids in one story collide.
 *
 * `Date.now` is deliberately NOT pinned — `play()` bodies use `waitFor`, which
 * needs the clock to advance. Stories needing a fixed clock stub it themselves
 * (see DebugPanel.stories.ts).
 */
async function pinRandomness(
	page: import("@playwright/test").Page,
): Promise<void> {
	await page.addInitScript(() => {
		let seed = 0x2f6e2b1;
		Math.random = () => {
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	});
}

/**
 * Wait for Storybook's current render to reach a terminal lifecycle phase.
 *
 * A fixed sleep races play() functions: ui-modal--escape-restores-focus
 * straddled the old 800ms boundary and was captured with its modal still open.
 * Older preview state may not expose a terminal phase; that timeout is surfaced
 * before falling back to the existing additive settle.
 */
async function waitForStoryTerminalPhase(
	page: import("@playwright/test").Page,
	storyId: string,
): Promise<void> {
	await page
		.waitForFunction(
			(currentStoryId) => {
				const preview = (
					window as Window & {
						__STORYBOOK_PREVIEW__?: {
							storyRenders?: Array<{
								id?: string;
								phase?: string;
							}>;
						};
					}
				).__STORYBOOK_PREVIEW__;
				const render = preview?.storyRenders?.find(
					(candidate) => candidate.id === currentStoryId,
				);
				return ["finished", "errored", "aborted"].includes(render?.phase ?? "");
			},
			storyId,
			{
				polling: 50,
				timeout: 5_000,
			},
		)
		.catch((error: unknown) => {
			if (!(error instanceof errors.TimeoutError)) throw error;
			console.warn(
				`Storybook render phase did not reach a terminal state for ${storyId} within 5s; using the additive settle`,
			);
		});
}

/** Require a quiet window long enough to cover delayed portalled DOM teardown. */
const QUIET_MS = 150;

/** Bound quiescence detection while keeping its timeout non-fatal. */
const QUIESCENCE_TIMEOUT_MS = 3_000;

/**
 * Wait for unfrozen animations and then for a mutation-free DOM window.
 *
 * Portalled content can outlive Storybook's terminal render phase. Observe the
 * document root so mutations outside #storybook-root also extend the settle.
 * The capture freeze deliberately pauses intrinsic infinite animations before
 * this runs; their `finished` promises never resolve, so do not await them.
 */
async function waitForDomQuiescence(
	page: import("@playwright/test").Page,
	storyId: string,
): Promise<void> {
	await page
		.evaluate(
			async ({ quietMs, timeoutMs }) =>
				await new Promise<boolean>((resolve) => {
					let observer: MutationObserver | undefined;
					let quietTimer: number | undefined;
					let timeoutTimer: number | undefined;
					let resolved = false;

					const finish = (settled: boolean) => {
						if (resolved) return;
						resolved = true;
						observer?.disconnect();
						if (quietTimer !== undefined) window.clearTimeout(quietTimer);
						if (timeoutTimer !== undefined) window.clearTimeout(timeoutTimer);
						resolve(settled);
					};

					timeoutTimer = window.setTimeout(() => finish(false), timeoutMs);

					void Promise.allSettled(
						document
							.getAnimations()
							.filter((animation) => animation.playState !== "paused")
							.map((animation) => animation.finished),
					).then(() => {
						if (resolved) return;

						observer = new MutationObserver(() => {
							if (quietTimer !== undefined) {
								window.clearTimeout(quietTimer);
							}
							quietTimer = window.setTimeout(() => finish(true), quietMs);
						});
						observer.observe(document.documentElement, {
							childList: true,
							subtree: true,
							attributes: true,
							characterData: true,
						});
						quietTimer = window.setTimeout(() => finish(true), quietMs);
					});
				}),
			{ quietMs: QUIET_MS, timeoutMs: QUIESCENCE_TIMEOUT_MS },
		)
		.then((settled) => {
			if (settled) return;
			console.warn(
				`DOM did not quiesce for ${storyId} within ${QUIESCENCE_TIMEOUT_MS}ms; continuing to screenshot`,
			);
		})
		.catch((error: unknown) => {
			console.warn(
				`DOM quiescence wait failed for ${storyId}; continuing to screenshot`,
				error,
			);
		});
}

/**
 * Fail instead of screenshotting a render whose play() or Storybook lifecycle
 * failed. This runs after the existing additive settle so a terminal phase
 * cannot race its corresponding Storybook channel event.
 */
async function assertStoryRenderSucceeded(
	page: import("@playwright/test").Page,
	storyId: string,
): Promise<void> {
	const result = await page.evaluate((currentStoryId) => {
		const storybookWindow = window as Window & {
			__STORYBOOK_PREVIEW__?: {
				storyRenders?: Array<{
					id?: string;
					phase?: string;
				}>;
			};
			__STORYBOOK_ADDONS_PREVIEW?: {
				hasChannel?: () => boolean;
				getChannel?: () => {
					last?: (eventName: string) => unknown[] | undefined;
				};
			};
		};
		if (!storybookWindow.__STORYBOOK_PREVIEW__?.storyRenders) {
			return {
				apiError: "window.__STORYBOOK_PREVIEW__.storyRenders is unavailable",
			};
		}

		const render = storybookWindow.__STORYBOOK_PREVIEW__.storyRenders.find(
			(candidate) => candidate.id === currentStoryId,
		);
		if (!render || typeof render.phase !== "string") {
			return {
				apiError: `StoryRender state is unavailable for ${currentStoryId}`,
			};
		}

		const addons = storybookWindow.__STORYBOOK_ADDONS_PREVIEW;
		const channel =
			addons?.hasChannel?.() === true ? addons.getChannel?.() : undefined;
		if (!channel?.last) {
			return { apiError: "Storybook preview channel history is unavailable" };
		}

		const playException = channel.last("playFunctionThrewException")?.[0] as
			| { message?: unknown }
			| undefined;
		const storyFinished = channel.last("storyFinished")?.[0] as
			| { status?: unknown }
			| undefined;
		if (render.phase === "finished" && !storyFinished) {
			return { apiError: "Storybook storyFinished payload is unavailable" };
		}

		return {
			phase: render.phase,
			playError:
				typeof playException?.message === "string"
					? playException.message
					: undefined,
			finishedStatus:
				typeof storyFinished?.status === "string"
					? storyFinished.status
					: undefined,
		};
	}, storyId);

	if (result.apiError) {
		throw new Error(`Storybook render API unavailable: ${result.apiError}`);
	}
	if (
		result.phase === "errored" ||
		result.playError ||
		result.finishedStatus === "error"
	) {
		const detail = result.playError
			? `play() failed: ${result.playError}`
			: `render failed (phase=${result.phase}, status=${result.finishedStatus ?? "unknown"})`;
		throw new Error(`Story "${storyId}" ${detail}`);
	}
}

let stories: StoryEntry[];
try {
	stories = loadStories();
} catch {
	// If index.json doesn't exist (storybook not built), create a failing test
	test("Storybook must be built first", () => {
		throw new Error(
			"dist/storybook/index.json not found. Run: pnpm storybook:build",
		);
	});
	stories = [];
}

if (stories.length > 0) {
	// Group stories by component title for organized test output
	const byTitle = new Map<string, StoryEntry[]>();
	for (const story of stories) {
		const existing = byTitle.get(story.title) ?? [];
		existing.push(story);
		byTitle.set(story.title, existing);
	}

	// Stories intentionally excluded from screenshot capture:
	// 1. hidden/empty/closed states;
	// 2. behavior-only fixtures covered by dedicated browser specs; and
	// 3. stories whose final state is a transient interaction end-state.
	//
	// ui-modal--escape-restores-focus settles to a closed modal, visually
	// identical to every other closed-modal story and carrying no design
	// information. Storybook can report "finished" before Svelte tears down the
	// portaled dialog, so its screenshot races between open and closed states.
	// Its real value is behavioral and remains asserted by the story's own play()
	// through check:storybook and by modal-focus.spec.ts in a real browser,
	// including focus restoration. This is NOT a blessed-away regression.
	// The value is WHICH viewports to skip. Most exclusions are a property of the
	// story ("all"), but some are a property of the layout at one width only.
	// See conduit-test-7jv.
	const SKIP_STORIES = new Map<string, "all" | "desktop" | "mobile">([
		// Hold-menu behavior is asserted by play() and hold-menu.spec.ts. These
		// end in the same frames as Closed/Open, or expose the device event log.
		["ui-holdmenu--pick-on-release", "all"],
		["ui-holdmenu--release-off-list", "all"],
		["ui-holdmenu--cancelled-pointer", "all"],
		["ui-holdmenu--dim-dismissal", "all"],
		["ui-holdmenu--keyboard", "all"],
		["ui-holdmenu--scroll-cancels-press", "all"],
		["ui-holdmenu--device-probe", "all"],
		// Behaviour asserted by play(); the bar draws the same frame as GoalNotYet.
		["layout-sessionbar--goal-on-family-child", "all"],
		// Interaction-only: both selections leave a closed menu in the same modal.
		["ui-menu-in-modal--keyboard-and-pointer-selection", "all"],
		["fixtures-modalfocus--default", "all"],
		["ui-modal--escape-restores-focus", "all"],
		// Behaviour-only: desktop keyboard browsing, asserted by play(). It ends on
		// the same frame as ghost-completion-and-crumb-navigation.
		["project-projectdialog--browse-keyboard-navigation", "all"],
		["model-agentselector--single-agent", "all"],
		["model-agentselector--no-agents", "all"],
		["chat-pastepreview--empty", "all"],
		["input-filemenu--hides-when-no-matches", "all"],
		["input-commandmenu--hides-when-no-matches", "all"],
		["overlays-confirmmodal--hidden", "all"],
		["overlays-mediaviewer--hidden", "all"],
		["overlays-qrmodal--hidden", "all"],
		["overlays-connectoverlay--connected", "all"],
		// The full App dials a real socket that Storybook cannot answer, so the
		// frame races between "Connecting" and "Reconnecting" on each redial. It
		// only ever shows ConnectOverlay, whose own stories capture both states.
		["app--default", "all"],
		// Settles to the cleared viewer; the back-to-tree contract is its play().
		["file-fileviewer--back-to-file-tree", "all"],
		// Behavior-only: clicks through to Done; its contract is the play().
		["pages-setuppage--done-on-localhost", "all"],
		// Phone states: the mobile capture is the baseline.
		["input-questiondock--phone-keyboard-fold", "desktop"],
		["input-questiondock--phone-keyboard-expanded", "desktop"],

		// Renders no pixels at either width, so both captures were blank. Note it
		// is deliberately NOT added to build-health's EXPECTED_EMPTY_ROOT: it does
		// render child elements, they just have no visible extent, so that check
		// still earns its keep here.
		["overlays-attentionbanner--no-notifications", "all"],

		// A 395px composer cannot fit the 393px mobile viewport; desktop proves it.
		["input-inputarea--narrow-395", "mobile"],
		["input-inputarea--narrow-395-light", "mobile"],
		["input-inputarea--narrow-goal-395", "mobile"],
		["input-inputarea--narrow-goal-395-light", "mobile"],
		["input-inputarea--narrow-limited-395", "mobile"],
		["input-inputarea--narrow-limited-395-light", "mobile"],

		// The views rail is desktop-only (hidden below md); phones switch views
		// from the session bar instead, so there is nothing to capture at mobile.
		["layout-viewsrail--independent-views", "mobile"],
		// The unread hold and chip exist only in the desktop session bar.
		["layout-sessionbar--desktop-unread", "mobile"],
		["layout-sessionbar--desktop-unread-and-settled", "mobile"],
		// These stories pin the wide desktop row. The phone project applies phone
		// media rules even when the fixture requests a wide canvas.
		["layout-sessionbar--desktop-long-title-narrow", "mobile"],
		["layout-sessionbar--desktop-settled", "mobile"],
		["layout-sessionbar--desktop-no-session", "mobile"],
		// The Final desktop header, its popovers and task row (conduit-test-aoqb.4).
		["layout-sessionbar--desktop-auto-settle-save", "mobile"],
		["layout-sessionbar--desktop-auto-settle-save-light", "mobile"],
		["layout-sessionbar--desktop-auto-settled", "mobile"],
		["layout-sessionbar--desktop-auto-settled-light", "mobile"],
		["layout-sessionbar--desktop-background-tasks", "mobile"],
		["layout-sessionbar--desktop-banners", "mobile"],
		["layout-sessionbar--desktop-banners-light", "mobile"],
		["layout-sessionbar--desktop-goal-details", "mobile"],
		["layout-sessionbar--desktop-goal-details-light", "mobile"],
		["layout-sessionbar--desktop-goal-met", "mobile"],
		["layout-sessionbar--desktop-goal-met-light", "mobile"],
		["layout-sessionbar--desktop-goal-met-read", "mobile"],
		["layout-sessionbar--desktop-goal-met-read-light", "mobile"],
		["layout-sessionbar--desktop-goal-pursuing", "mobile"],
		["layout-sessionbar--desktop-goal-long-condition", "mobile"],
		["layout-sessionbar--desktop-goal-pursuing-light", "mobile"],
		["layout-sessionbar--desktop-menu", "mobile"],
		["layout-sessionbar--desktop-menu-light", "mobile"],
		["layout-sessionbar--desktop-menu-pinned", "mobile"],
		["layout-sessionbar--desktop-menu-pinned-light", "mobile"],
		["layout-sessionbar--desktop-menu-settled", "mobile"],
		["layout-sessionbar--desktop-menu-settled-light", "mobile"],
		["layout-sessionbar--desktop-menu-snoozed", "mobile"],
		["layout-sessionbar--desktop-menu-snoozed-light", "mobile"],
		["layout-sessionbar--desktop-pinned", "mobile"],
		["layout-sessionbar--desktop-pinned-light", "mobile"],
		["layout-sessionbar--desktop-side-threads-open", "mobile"],
		["layout-sessionbar--desktop-sidebar-collapsed", "mobile"],
		["layout-sessionbar--desktop-sidebar-collapsed-light", "mobile"],
		["layout-sessionbar--desktop-snooze-list", "mobile"],
		["layout-sessionbar--desktop-snooze-list-light", "mobile"],
		["layout-sessionbar--desktop-snoozed", "mobile"],
		["layout-sessionbar--desktop-snoozed-light", "mobile"],
		["layout-sessionbar--desktop-snoozed-menu", "mobile"],
		["layout-sessionbar--desktop-snoozed-menu-light", "mobile"],
		["layout-sessionbar--desktop-task-controls", "mobile"],
		["layout-sessionbar--desktop-task-controls-light", "mobile"],
		["layout-sessionbar--desktop-woke", "mobile"],
		["layout-sessionbar--desktop-woke-light", "mobile"],
		["layout-sessionbar--desktop-woke-read", "mobile"],
		["layout-sessionbar--desktop-woke-read-light", "mobile"],
		// Row hover commands exist only from md up; phones use swipe and long-press.
		["session-sessionitem--hover-actions-narrow-sidebar", "mobile"],
		["layout-sessionbar--desktop-with-skills", "mobile"],
		// These stories exercise the desktop Files pane; phone Files uses a separate overlay.
		["layout-chatlayout--files-tree", "mobile"],
		["layout-chatlayout--files-preview", "mobile"],
		["layout-chatlayout--files-preview-error", "mobile"],
		["layout-chatlayout--files-expanded", "mobile"],
		["layout-chatlayout--files-forced-expanded", "mobile"],
	]);

	// Stories whose element dimensions vary across platforms (e.g. diagram SVGs
	// whose viewBox is computed from font metrics that differ between Docker
	// emulation and native CI Linux).  Two fixes applied:
	//
	// 1. min-height pins the element's bounding box so screenshot dimensions
	//    are identical everywhere (Playwright rejects size mismatches before
	//    any pixel comparison).
	// 2. maxDiffPixelRatio tolerates the remaining pixel-level differences
	//    caused by different font metrics between Docker-emulated and native
	//    CI Linux (measured at 0.03–0.04 in CI as of 2026-03-31).
	const SIZE_NORMALIZED_STORIES: Record<
		string,
		{ minHeight: number; maxDiffPixelRatio: number }
	> = {
		"chat-assistantmessage--with-mermaid": {
			minHeight: 320,
			maxDiffPixelRatio: 0.05,
		},
	};

	// A renamed story would otherwise drop out of light coverage silently.
	test("every light-mode story id exists", () => {
		const ids = new Set(stories.map((story) => story.id));
		expect([...LIGHT_STORY_IDS].filter((id) => !ids.has(id))).toEqual([]);
	});

	for (const [title, componentStories] of byTitle) {
		test.describe(title, () => {
			for (const story of componentStories) {
				const captureStory = async (
					page: Page,
					testInfo: TestInfo,
					theme: "dark" | "light",
				) => {
					// These fixtures explicitly select a sheet or desktop popover. Capture
					// each in its intended viewport, as for the existing desktop goal stories.
					const skipScope = story.id.startsWith(
						"layout-sessionbar--desktop-goal-summary-",
					)
						? "mobile"
						: story.id.startsWith("layout-sessionbar--phone-goal-summary-")
							? "desktop"
							: SKIP_STORIES.get(story.id);
					if (skipScope === "all" || skipScope === testInfo.project.name) {
						test.skip(true, "Intentionally excluded from visual capture");
						return;
					}

					const strictFlakeReason = STRICT_NONDETERMINISTIC[story.id];
					if (STRICT && !STRICT_ALL && strictFlakeReason) {
						// Announced, not silent: strict mode's whole value is that a red
						// run means something, so a story it cannot hold to zero-diff is
						// named here with its reason rather than left permanently red
						// (which trains everyone to ignore the colour) or quietly passed.
						test.skip(
							true,
							`[visual:strict] NOT covered by the fidelity gate — ${strictFlakeReason} (conduit-test-de3.20)`,
						);
						return;
					}

					// A phone story needs CSS media queries and JavaScript width to agree.
					if (story.tags?.includes(PHONE_VIEWPORT_TAG)) {
						const viewport = page.viewportSize();
						if (!viewport) throw new Error("Phone story requires a viewport");
						await page.setViewportSize({ ...viewport, width: 393 });
					}
					if (story.tags?.includes(SHORT_PHONE_VIEWPORT_TAG))
						await page.setViewportSize({ width: 393, height: 667 });
					await pinRandomness(page);
					await pinClock(page);
					// a11y.manual skips the addon's axe pass. Pixels never depend on it,
					// and under the emulated Docker leg it costs ~1s of each story's 10s
					// budget even with no contention (conduit-test-r5yy7).
					// Accessibility stays covered by the Storybook Vitest project.
					await page.goto(
						`/iframe.html?id=${story.id}&viewMode=story&globals=a11y.manual:!true${theme === "light" ? ";theme:light" : ""}`,
						{
							waitUntil: "domcontentloaded",
						},
					);
					await waitForFonts(page);
					await waitForStoryTerminalPhase(page, story.id);
					// Keep the historical settle after the phase wait/fallback. Waiting may
					// only increase; shortening it risks baseline churn across all stories.
					await page.waitForTimeout(800);
					// The pseudo-state addon cannot activate Tailwind's nested group-hover rule.
					if (story.tags?.includes(POINTER_HOVER_TAG)) {
						await page.locator("#storybook-root > :first-child").hover();
					}
					// Freeze before quiescence: intrinsic infinite animations never resolve
					// `animation.finished`, and freezing only after the timeout made the
					// timeout frame decide the committed pixels.
					await freezeAnimations(page);
					await waitForDomQuiescence(page, story.id);
					await assertStoryRenderSucceeded(page, story.id);

					// Detect zero-height root (fixed-position content escapes flow)
					const root = page.locator("#storybook-root");
					const box = await root.boundingBox();

					// A story whose id says "focus" or "invalid" is understood to be
					// showing an affordance painted OUTSIDE the subject's border box --
					// the house focus ring (a box-shadow) or, on a UA-painted checkbox
					// where `border` is ignored, the error outline. Both need the two
					// things no other story does: see the padding and the zero tolerance
					// below. Keyed off the id rather than a registry so a new one is
					// covered the day it is written. Viewport captures are excluded:
					// they already frame the whole page, so nothing is cropped and
					// padding would only churn their baselines.
					const capturesOutsideBorderBox =
						/focus|invalid/i.test(story.id) &&
						!story.tags?.includes(VIEWPORT_CAPTURE_TAG) &&
						!!box &&
						box.height > 0;

					// Pin element height for size-variable stories so screenshots
					// have identical dimensions across platforms.
					const sizeNorm = SIZE_NORMALIZED_STORIES[story.id];
					if (sizeNorm) {
						await page.addStyleTag({
							content: `#storybook-root { min-height: ${sizeNorm.minHeight}px; }`,
						});
						// Let the injected style apply before capture; stories may override it.
						await page.evaluate(
							() =>
								new Promise<void>((resolve) =>
									requestAnimationFrame(() => resolve()),
								),
						);
					}

					// Per-story tolerances are a per-CALL option, which beats the
					// config-level one — so leaving this in place under VISUAL_STRICT
					// would let a story quietly opt out of the fidelity gate while the
					// run still reported strict. Under strict the override is dropped
					// and the exemption is announced, so a story that then fails is
					// read as "not provably identical" rather than as a broken mode.
					if (sizeNorm && STRICT) {
						console.warn(
							`[visual:strict] ignoring the ${sizeNorm.maxDiffPixelRatio} tolerance for "${story.id}"; it is held to zero-diff like every other story.`,
						);
					}
					const screenshotOpts: { maxDiffPixelRatio?: number } = {};
					if (sizeNorm && !STRICT) {
						screenshotOpts.maxDiffPixelRatio = sizeNorm.maxDiffPixelRatio;
					}
					if (capturesOutsideBorderBox) {
						// The default 1% tolerance is wider than the ring. A focus ring is
						// a 2px outline on one small subject in a viewport-wide image, so
						// on desktop it is ~0.7% of the pixels — deleting it outright still
						// came in under the threshold even after the padding fix below let
						// it into frame at all. Zero tolerance is what makes the ring
						// something this gate can actually fail on.
						screenshotOpts.maxDiffPixelRatio = 0;
					}
					// A zero-height root already falls back to the viewport, so it is
					// as safe as an explicit tag. The guard below only needs to police
					// the element-capture path — the one that can silently crop
					// content away and still produce a plausible image.
					const usesViewportCapture =
						story.tags?.includes(VIEWPORT_CAPTURE_TAG) ||
						!box ||
						box.height <= 0;

					// A focus ring is a box-shadow, so it paints OUTSIDE the border box,
					// and an element capture is cropped tight to that box — the whole
					// ring lands outside the image. Measured before this fix:
					// ui-button--focus-visible contained ZERO ring pixels, so deleting
					// the ring from Button outright would still have passed the gate.
					// Only the element path needs the room; a viewport capture already
					// includes everything around the subject. An error outline on a
					// UA-painted checkbox has the same problem for the same reason.
					// See conduit-test-de3.19.
					if (capturesOutsideBorderBox) {
						await page.addStyleTag({
							content: "#storybook-root { padding: 8px; }",
						});
						// Let the injected style apply before capture; stories may override it.
						await page.evaluate(
							() =>
								new Promise<void>((resolve) =>
									requestAnimationFrame(() => resolve()),
								),
						);
					}

					if (!usesViewportCapture) {
						const escapedElement = await page.evaluate(() => {
							const storybookRoot =
								document.querySelector<HTMLElement>("#storybook-root");
							if (!storybookRoot) {
								return null;
							}

							const tolerance = 1;

							// Both capture modes clip at the viewport, so only the
							// on-screen part of a rect can ever differ between them.
							// Comparing raw rects instead flags content that is
							// positioned outside the viewport or that
							// overflows the viewport edge (a 400px element in a 393px
							// viewport) — neither of which a page capture would
							// recover, so neither is a reason to switch modes.
							const clipToViewport = (r: DOMRect) => ({
								left: Math.max(r.left, 0),
								top: Math.max(r.top, 0),
								right: Math.min(r.right, window.innerWidth),
								bottom: Math.min(r.bottom, window.innerHeight),
							});
							const rootVisible = clipToViewport(
								storybookRoot.getBoundingClientRect(),
							);

							for (const element of document.querySelectorAll<HTMLElement>(
								"*",
							)) {
								if (
									element === storybookRoot ||
									element.contains(storybookRoot)
								) {
									continue;
								}

								const style = getComputedStyle(element);
								if (
									(style.position !== "fixed" &&
										style.position !== "absolute") ||
									style.display === "none" ||
									style.visibility === "hidden" ||
									Number.parseFloat(style.opacity) <= 0
								) {
									continue;
								}

								const rect = element.getBoundingClientRect();
								if (rect.width === 0 || rect.height === 0) {
									continue;
								}

								const visible = clipToViewport(rect);
								if (
									visible.right - visible.left <= 0 ||
									visible.bottom - visible.top <= 0
								) {
									continue;
								}

								const contained =
									visible.left >= rootVisible.left - tolerance &&
									visible.top >= rootVisible.top - tolerance &&
									visible.right <= rootVisible.right + tolerance &&
									visible.bottom <= rootVisible.bottom + tolerance;
								if (!contained) {
									return {
										tagName: element.tagName.toLowerCase(),
										classList: Array.from(element.classList),
									};
								}
							}

							return null;
						});

						if (escapedElement) {
							const elementName = [
								escapedElement.tagName,
								...escapedElement.classList,
							].join(".");
							throw new Error(
								`Story "${story.id}" has visible fixed or absolute content outside #storybook-root: ${elementName}. Add the "${VIEWPORT_CAPTURE_TAG}" tag to this story.`,
							);
						}
					}

					const snapshotName =
						theme === "light" ? `${story.id}-light.png` : `${story.id}.png`;
					if (usesViewportCapture) {
						await expect(page).toHaveScreenshot(snapshotName, screenshotOpts);
					} else {
						await expect(root).toHaveScreenshot(snapshotName, screenshotOpts);
					}
				};

				test(story.name, async ({ page }, testInfo) => {
					await captureStory(page, testInfo, "dark");
				});
				if (LIGHT_STORY_IDS.has(story.id)) {
					test(`${story.name} (light)`, async ({ page }, testInfo) => {
						await captureStory(page, testInfo, "light");
					});
				}
			}
		});
	}
}
