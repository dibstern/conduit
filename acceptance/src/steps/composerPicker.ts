import { expect, type Page } from "@playwright/test";
import type {
	ContextWindowOption,
	GetModelsResponse,
} from "../../../src/lib/contracts/ws-rpc.js";
import { PHONE_VIEWPORT } from "../playwrightDriver.js";
import type { StepHandler } from "../runtime.js";
import {
	effortOptions,
	openModelPicker,
	openPickerAccounts,
	pickerFixtureQuotaReads,
	refetchModelCatalog,
	requireRpcControl,
	serveModelCatalog,
	setSessionRowStatus,
} from "./shared.js";

const levels = ["low", "medium", "high", "xhigh", "max"];
const contextOptions: ContextWindowOption[] = [
	{ value: "200k", label: "200K", isDefault: true },
	{ value: "1m", label: "1M" },
];
const providers: GetModelsResponse["providers"] = [
	{
		id: "claude",
		name: "Claude",
		configured: true,
		models: [
			{
				id: "claude-sonnet-5",
				name: "Sonnet 5",
				provider: "claude",
				limit: { context: 200_000 },
				contextWindowOptions: contextOptions,
				variants: levels,
			},
			{
				id: "claude-opus-5",
				name: "Opus 5",
				provider: "claude",
				limit: { context: 1_000_000 },
				contextWindowOptions: [{ value: "1m", label: "1M", isDefault: true }],
				variants: levels,
			},
		],
	},
	{
		id: "anthropic",
		name: "OpenCode",
		configured: true,
		models: [
			{
				id: "claude-sonnet-4",
				name: "Sonnet 4",
				provider: "anthropic",
				limit: { context: 200_000 },
				contextWindowOptions: contextOptions.slice(0, 1),
			},
		],
	},
];

export async function seedComposerPickerCatalog(
	page: Page,
	harness: "Claude" | "OpenCode",
): Promise<void> {
	const claude = harness === "Claude";
	const options = claude ? contextOptions : contextOptions.slice(0, 1);
	effortOptions.set(page, claude ? levels : []);
	const model = claude ? "claude-sonnet-5" : "claude-sonnet-4";
	const provider = claude ? "claude" : "anthropic";
	requireRpcControl(page).setProjectSetting({
		_tag: "harnessDefaults",
		claude: {
			status: "ok",
			pick: {
				modelId: "claude-sonnet-5",
				providerId: "claude",
				effort: "",
				contextWindow: "200k",
			},
		},
		opencode: {
			status: "ok",
			pick: {
				modelId: "claude-sonnet-4",
				providerId: "anthropic",
				effort: "",
				contextWindow: "200k",
			},
		},
	});
	const catalog = {
		providers,
		active: { model, provider },
		contextWindow: { contextWindow: "200k", options },
		variant: { variant: "", variants: claude ? levels : [] },
	};
	requireRpcControl(page).setStubs({
		SwitchModel: ({ modelId, providerId }) => {
			const selected = providers
				.find((group) => group.id === providerId)
				?.models.find((candidate) => candidate.id === modelId);
			if (!selected)
				throw new Error(`Unknown picker model ${providerId}/${modelId}`);
			const selectedOptions = [...(selected.contextWindowOptions ?? [])];
			catalog.active = { model: modelId, provider: providerId };
			catalog.variant = {
				variant: "",
				variants: [...(selected.variants ?? [])],
			};
			catalog.contextWindow = {
				contextWindow:
					selectedOptions.find((option) => option.isDefault)?.value ??
					selectedOptions[0]?.value ??
					"",
				options: selectedOptions,
			};
			return {
				projectSlug: "myapp",
				...catalog.active,
				...catalog.variant,
				contextWindow: catalog.contextWindow,
			};
		},
	});
	await serveModelCatalog(page, catalog);
	if (new URL(page.url()).pathname.startsWith("/s/")) {
		// Cancellation scenarios deliberately pair a bound session with another
		// harness's model. Deliver that synthetic catalog with its session reply;
		// discovery on a different account must not leak into this session.
		const rpc = requireRpcControl(page);
		const getModels = rpc.stubs.GetModels ?? rpc.catalogStubs().GetModels;
		rpc.setStubs({
			GetModels: async (payload) => ({
				...(await getModels(payload)),
				...("sessionId" in payload ? { providers } : {}),
			}),
		});
		await refetchModelCatalog(page);
	}
	if (!new URL(page.url()).pathname.startsWith("/s/")) {
		// A held draft survives setting updates. Seed its displayed pick through the picker.
		await openModelPicker(page);
		const tab = page.getByTestId(`picker-harness-${harness.toLowerCase()}`);
		if (await tab.isVisible()) await tab.click();
		await page.getByTestId("picker-row-model").click();
		await page
			.locator("#model-picker .model-item")
			.filter({ hasText: claude ? "Sonnet 5" : "Sonnet 4" })
			.click();
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("model-picker")).toHaveCount(0);
	}
	// The unified trigger and Words controls announce the complete model name.
	await expect(
		page.getByTestId(
			/^(model-picker-trigger|composer-word-model|composer-words-sheet-trigger)$/,
		),
	).toHaveAttribute("aria-label", claude ? /Sonnet 5/ : /Sonnet 4/);
	pickerFixtureQuotaReads.set(
		page,
		requireRpcControl(page)
			.getRequests()
			.filter((request) => request.tag === "QuotaForAccounts").length,
	);
}

export const composerPickerHandlers: StepHandler[] = [
	{
		name: "assert the root Account row name and usage",
		match: /^the picker Account row reads (.+) with 5h (\d+)%$/,
		run: async ({ world, match }) => {
			const row = world.page.getByTestId("picker-row-account");
			await expect(row).toContainText("Account");
			await expect(row).toContainText(match[1] ?? "");
			await expect(row.getByTestId("picker-row-account-meta")).toHaveText(
				`5h ${match[2]}%`,
			);
			await expect(
				world.page.getByTestId("picker-account-section"),
			).toHaveCount(0);
		},
	},
	{
		name: "open the Account drill-in",
		match: /^I open the Account drill-in$/,
		run: async ({ world }) => {
			await openPickerAccounts(world.page);
		},
	},
	{
		name: "assert Account drill-in cards and Add account",
		match: /^the Account drill-in shows account cards and Add account$/,
		run: async ({ world }) => {
			const picker = world.page.getByTestId("model-picker");
			await expect(
				picker.getByRole("heading", { name: "Account", exact: true }),
			).toBeVisible();
			await expect(
				picker.getByTestId("picker-account-options").getByRole("radio"),
			).toHaveCount(2);
			await expect(picker.getByTestId("picker-account-add")).toHaveText(
				"Add account",
			);
			await expect(picker.getByTestId("picker-account-add")).toBeVisible();
			await expect(picker.getByTestId("picker-more")).toHaveCount(0);
			await expect(picker.getByTestId("picker-back")).toBeVisible();
		},
	},
	{
		name: "assert Back restores Account row focus",
		match: /^the Account row is focused$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("picker-row-account")).toBeFocused();
		},
	},
	{
		name: "open the Session actions menu",
		match: /^I open the Session actions menu$/,
		run: async ({ world }) => {
			await world.page.getByTestId("picker-more").click();
		},
	},
	{
		name: "assert the Session actions reload item",
		match: /^the Session actions menu offers Reload skills & commands$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("picker-reload-skills")).toHaveText(
				"Reload skills & commands",
			);
			await expect(
				world.page.getByTestId("picker-reload-skills"),
			).toBeVisible();
			await expect(world.page.getByTestId("model-picker")).toBeVisible();
		},
	},
	{
		name: "press Escape in the Session actions menu",
		match: /^I press Escape in the Session actions menu$/,
		run: async ({ world }) => {
			await world.page.keyboard.press("Escape");
		},
	},
	{
		name: "assert Escape closes only the Session actions menu",
		match: /^only the Session actions menu is closed$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("picker-reload-skills")).toHaveCount(
				0,
			);
			await expect(world.page.getByTestId("model-picker")).toBeVisible();
			await expect(world.page.getByTestId("picker-more")).toBeFocused();
		},
	},
	{
		name: "reload skills and commands from Session actions",
		match: /^I reload skills and commands from Session actions$/,
		run: async ({ world }) => {
			await world.page.getByTestId("picker-reload-skills").click();
			await requireRpcControl(world.page).waitForRequest(
				(request) =>
					request.tag === "ReloadProviderSession" &&
					request.payload["sessionId"] ===
						decodeURIComponent(
							new URL(world.page.url()).pathname.split("/")[2] ?? "",
						),
			);
			await expect(world.page.getByTestId("model-picker")).toHaveCount(0);
		},
	},
	{
		name: "assert desktop model chip returns to the picker root",
		match: /^the picker root shows Harness and focuses Model$/,
		run: async ({ world }) => {
			const picker = world.page.getByTestId("model-picker");
			await expect(picker.getByTestId("picker-harness-section")).toBeVisible();
			await expect(picker.getByTestId("picker-back")).toHaveCount(0);
			await expect(picker.getByTestId("picker-row-model")).toBeFocused();
		},
	},
	{
		name: "assert empty draft model label",
		match: /^the draft composer reads Select model$/,
		run: async ({ world }) => {
			const trigger = world.page
				.locator(
					'[data-testid="model-picker-trigger"]:visible, [data-testid="composer-word-model"]:visible, [data-testid="composer-words-sheet-trigger"]:visible',
				)
				.first();
			await expect(trigger).toHaveText("Select model");
			await expect(trigger).toHaveAttribute("data-shown-model", "");
			await expect(trigger).toHaveAttribute("data-shown-provider", "");
		},
	},
	{
		name: "assert explicit draft model pick",
		match: /^the draft composer holds model (\S+)$/,
		run: async ({ world, match }) => {
			await expect(
				world.page
					.locator(
						'[data-testid="model-picker-trigger"]:visible, [data-testid="composer-word-model"]:visible, [data-testid="composer-words-sheet-trigger"]:visible',
					)
					.first(),
			).toHaveAttribute("data-shown-model", match[1] ?? "");
		},
	},
	{
		name: "assert shared composer picker is closed",
		match: /^the shared composer picker is closed$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("model-picker")).toHaveCount(0);
		},
	},
	{
		name: "assert desktop icons control opens its picker section",
		match:
			/^the icons control opens the picker at (Harness|Account|Model|Effort)$/,
		run: async ({ world, match }) => {
			const picker = world.page.getByTestId("model-picker");
			await expect(picker).toBeVisible();
			if (match[1] === "Model") {
				await expect(picker.getByTestId("model-picker-list")).toBeVisible();
				await expect(picker.getByTestId("picker-back")).toBeVisible();
				// Phones focus Back, not search: search would raise the keyboard over the list.
				const phone = world.page.viewportSize()?.width === PHONE_VIEWPORT.width;
				await expect(
					picker.getByTestId(phone ? "picker-back" : "model-picker-search"),
				).toBeFocused();
			} else if (match[1] === "Account") {
				await expect(picker.getByTestId("picker-back")).toBeVisible();
				await expect(
					picker.getByTestId("picker-account-section"),
				).toBeVisible();
				await expect
					.poll(() =>
						picker
							.getByTestId("picker-account-section")
							.evaluate((element) => element.contains(document.activeElement)),
					)
					.toBe(true);
			} else {
				await expect(picker.getByTestId("picker-back")).toHaveCount(0);
				await expect(
					match[1] === "Harness"
						? picker.getByTestId("picker-harness-claude")
						: picker.getByTestId("picker-row-effort"),
				).toBeFocused();
			}
		},
	},
	{
		name: "seed composer picker catalog",
		match: /^the composer picker has the (Claude|OpenCode) catalog$/,
		run: async ({ world, match }) => {
			await seedComposerPickerCatalog(
				world.page,
				match[1] === "Claude" ? "Claude" : "OpenCode",
			);
		},
	},
	{
		name: "view picker choices",
		match:
			/^I view (Harness|Model|Agent|Account|Instance|Permissions|Checkout) choices in the picker$/,
		run: async ({ world, match }) => {
			await openModelPicker(world.page);
			if (match[1] === "Harness") {
				await expect(
					world.page.getByTestId("picker-harness-section"),
				).toBeVisible();
				await expect(world.page.getByTestId("picker-back")).toHaveCount(0);
				return;
			}
			if (match[1] === "Account" || match[1] === "Instance") {
				await openPickerAccounts(world.page);
				await expect(
					world.page.getByTestId("picker-account-section"),
				).toHaveAttribute("aria-label", match[1]);
				await expect(
					world.page.getByTestId("picker-account-options"),
				).toBeVisible();
				await expect(world.page.getByTestId("picker-back")).toBeVisible();
				return;
			}
			await world.page
				.getByTestId(`picker-row-${(match[1] ?? "").toLowerCase()}`)
				.click();
			await expect(world.page.getByTestId("picker-back")).toBeVisible();
		},
	},
	{
		name: "return to picker root",
		match: /^I go Back in the picker$/,
		run: async ({ world }) => {
			await world.page.getByTestId("picker-back").click();
			await expect(world.page.getByTestId("picker-row-model")).toBeVisible();
		},
	},
	{
		name: "close composer picker",
		match: /^I close the model picker$/,
		run: async ({ world }) => {
			await world.page.keyboard.press("Escape");
			await expect(world.page.locator("#model-picker")).toHaveCount(0);
		},
	},
	{
		name: "assert picker root rows",
		match: /^the picker root shows (Claude|OpenCode) and (.+)$/,
		run: async ({ world, match }) => {
			const picker = world.page.locator("#model-picker");
			await expect(picker).toBeVisible();
			await expect(picker).toContainText("Session");
			await expect(
				world.page.getByTestId(
					`picker-harness-${(match[1] ?? "").toLowerCase()}`,
				),
			).toHaveAttribute("aria-checked", "true");
			await expect(world.page.getByTestId("picker-row-model")).toContainText(
				match[2] ?? "",
			);
			await expect(world.page.getByTestId("picker-back")).toHaveCount(0);
		},
	},
	{
		name: "assert segmented Harness layout",
		match: /^the Harness section has (\d+) equal-width segmented tabs$/,
		run: async ({ world, match }) => {
			const row = world.page.getByTestId("picker-harness-options");
			await expect(row).toHaveAttribute("data-layout", "segmented");
			await expect(row).toHaveCSS("display", "grid");
			await expect(row.getByRole("radio")).toHaveCount(Number(match[1]));
			const widths = await row
				.getByRole("radio")
				.evaluateAll((items) =>
					items.map((item) => item.getBoundingClientRect().width),
				);
			expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
			for (const tab of await row.getByRole("radio").all()) {
				await expect(tab).toHaveCSS(
					"height",
					(world.page.viewportSize()?.width ?? 1024) < 768 ? "44px" : "30px",
				);
				await expect(tab.getByTestId("harness-logo")).toHaveCSS(
					"width",
					"18px",
				);
			}
		},
	},
	{
		name: "assert scrolling Harness layout",
		match: /^the Harness section has (\d+) scroll-snap tabs$/,
		run: async ({ world, match }) => {
			const row = world.page.getByTestId("picker-harness-options");
			await expect(row).toHaveAttribute("data-layout", "scroll");
			await expect(row).toHaveCSS("scroll-snap-type", "x mandatory");
			await expect(row).toHaveCSS("scrollbar-width", "none");
			await expect(row.getByRole("radio")).toHaveCount(Number(match[1]));
			expect(
				await row.evaluate(
					(element) => element.scrollWidth > element.clientWidth,
				),
			).toBe(true);
			for (const tab of await row.getByRole("radio").all()) {
				await expect(tab).toHaveCSS("width", "104px");
				await expect(tab).toHaveCSS(
					"height",
					(world.page.viewportSize()?.width ?? 1024) < 768 ? "44px" : "30px",
				);
				await expect(tab).toHaveCSS("scroll-snap-align", "start");
			}
		},
	},
	{
		name: "assert Harness overflow fade and clipped peek",
		match: /^the Harness row fades and cuts its last visible tab$/,
		run: async ({ world }) => {
			const row = world.page.getByTestId("picker-harness-options");
			await expect(row).toHaveAttribute("data-fade", "true");
			const mask = await row.evaluate(
				(element) => getComputedStyle(element).maskImage,
			);
			expect(mask).toContain("linear-gradient");
			expect(mask).toContain("28px");
			const peek = await row.evaluate((element) => {
				const bounds = element.getBoundingClientRect();
				const visible = Array.from(element.querySelectorAll('[role="radio"]'))
					.map((item) => item.getBoundingClientRect())
					.filter(
						(item) => item.left < bounds.right && item.right > bounds.left,
					);
				const last = visible.at(-1);
				return (
					!!last && last.left < bounds.right - 28 && last.right > bounds.right
				);
			});
			expect(peek).toBe(true);
		},
	},
	{
		name: "scroll Harness options",
		match: /^I scroll the Harness row to the (start|end)$/,
		run: async ({ world, match }) => {
			const row = world.page.getByTestId("picker-harness-options");
			await row.evaluate((element, edge) => {
				element.scrollTo({
					left: edge === "end" ? element.scrollWidth : 0,
					behavior: "instant",
				});
			}, match[1]);
			await expect
				.poll(() =>
					row.evaluate(
						(element, edge) =>
							edge === "end"
								? element.scrollWidth -
										element.clientWidth -
										element.scrollLeft <=
									1
								: element.scrollLeft <= 1,
						match[1],
					),
				)
				.toBe(true);
		},
	},
	{
		name: "assert Harness fade drops at the end",
		match: /^the Harness row has no right-edge fade$/,
		run: async ({ world }) => {
			const row = world.page.getByTestId("picker-harness-options");
			await expect(row).toHaveAttribute("data-fade", "false");
			await expect(row).toHaveCSS("mask-image", "none");
		},
	},
	{
		name: "assert selected Harness tab is outside the visible row",
		match:
			/^the (Claude|OpenCode|Codex|Gemini|Cursor) Harness tab is outside the visible row$/,
		run: async ({ world, match }) => {
			const tab = world.page.getByTestId(
				`picker-harness-${(match[1] ?? "").toLowerCase()}`,
			);
			await expect(tab).toHaveAttribute("aria-checked", "true");
			await expect
				.poll(() =>
					tab.evaluate((element) => {
						const row = element.closest(
							'[data-testid="picker-harness-options"]',
						);
						if (!row) return false;
						const bounds = row.getBoundingClientRect();
						const item = element.getBoundingClientRect();
						return item.left >= bounds.right || item.right <= bounds.left;
					}),
				)
				.toBe(true);
		},
	},
	{
		name: "assert unknown Harness logos render",
		match: /^the Codex, Gemini, Cursor Harness tabs have fallback logos$/,
		run: async ({ world }) => {
			for (const driver of ["codex", "gemini", "cursor"]) {
				const logo = world.page
					.getByTestId(`picker-harness-${driver}`)
					.getByTestId("harness-logo");
				await expect(logo).toHaveAttribute("data-driver", driver);
				await expect(logo.locator("svg")).toBeVisible();
			}
		},
	},
	{
		name: "assert single Harness section hidden",
		match: /^the picker has no Harness section$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("picker-harness-section"),
			).toHaveCount(0);
			await expect(
				world.page.getByTestId("picker-harness-options"),
			).toHaveCount(0);
			await expect(world.page.getByTestId("picker-row-model")).toBeVisible();
		},
	},
	{
		name: "assert Harness drill-in removed",
		match: /^the picker has no Harness drill-in$/,
		run: async ({ world }) => {
			await expect(world.page.getByTestId("picker-row-harness")).toHaveCount(0);
			await expect(world.page.getByTestId("picker-back")).toHaveCount(0);
		},
	},
	{
		name: "assert picker session subtitle",
		match: /^the picker subtitle is (new session|this session)$/,
		run: async ({ world, match }) => {
			const picker = world.page.locator("#model-picker");
			await expect(
				picker.getByText(match[1] ?? "", { exact: true }),
			).toBeVisible();
			await expect(picker.getByText(match[1] ?? "", { exact: true })).toHaveCSS(
				"font-size",
				"12px",
			);
			await expect(picker.getByRole("heading", { name: /^Session/ })).toHaveCSS(
				"font-size",
				"12px",
			);
		},
	},
	{
		name: "assert phone bottom sheet geometry",
		match: /^the picker is a phone bottom sheet$/,
		run: async ({ world }) => {
			const viewport = world.page.viewportSize();
			if (!viewport || viewport.width >= 768)
				throw new Error("Phone viewport was not initialised");
			await expect
				.poll(async () => {
					const box = await world.page.locator("#model-picker").boundingBox();
					return (
						box !== null &&
						box.y > 0 &&
						Math.abs(box.y + box.height - viewport.height) <= 2 &&
						Math.abs(box.width - viewport.width) <= 2
					);
				})
				.toBe(true);
			for (const row of [
				"model",
				"context",
				"effort",
				"agent",
				"permissions",
			]) {
				const box = await world.page
					.getByTestId(`picker-row-${row}`)
					.boundingBox();
				if (!box) throw new Error(`Picker ${row} row is missing`);
				expect(box.height).toBeGreaterThanOrEqual(50);
			}
		},
	},
	{
		name: "assert desktop popover geometry",
		match: /^the picker is a desktop popover$/,
		run: async ({ world }) => {
			const picker = await world.page.locator("#model-picker").boundingBox();
			const trigger = await world.page
				.getByTestId("model-picker-trigger")
				.boundingBox();
			if (!picker || !trigger) throw new Error("Picker or trigger is missing");
			expect(Math.abs(picker.width - 404)).toBeLessThanOrEqual(1);
			expect(picker.y + picker.height).toBeLessThanOrEqual(trigger.y + 2);
		},
	},
	{
		name: "assert selectable context windows",
		match: /^the picker offers context windows (.+)$/,
		run: async ({ world, match }) => {
			const options = (match[1] ?? "").split(", ");
			const row = world.page.getByTestId("picker-row-context");
			await expect(row.getByRole("radio")).toHaveCount(options.length);
			for (const value of options) {
				await expect(
					world.page.getByTestId(`picker-context-option-${value}`),
				).toHaveAttribute("role", "radio");
			}
		},
	},
	{
		name: "select picker context window",
		match: /^I select context window (\w+) in the picker$/,
		run: async ({ world, match }) => {
			await world.page.getByTestId(`picker-context-option-${match[1]}`).click();
		},
	},
	{
		name: "assert picker selected context persists in composer",
		match:
			/^the picker context (\w+) is selected and the composer reflects (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.getByTestId(`picker-context-option-${match[1]}`),
			).toHaveAttribute("aria-checked", "true");
			await expect(
				world.page.getByTestId("model-picker-trigger"),
			).toHaveAttribute("aria-label", new RegExp(match[2] ?? ""));
			await expect(world.page.getByTestId("picker-row-model")).toBeVisible();
		},
	},
	{
		name: "assert static context window",
		match: /^the picker shows a static (.+) context window$/,
		run: async ({ world, match }) => {
			const row = world.page.getByTestId("picker-row-context");
			await expect(row).toContainText(match[1] ?? "");
			await expect(row.getByRole("radio")).toHaveCount(0);
			await expect(row.getByRole("button")).toHaveCount(0);
			await expect(
				world.page.locator('[data-testid^="picker-context-option-"]'),
			).toHaveCount(0);
		},
	},
	{
		name: "assert picker effort options",
		match: /^the picker lists every effort level including xhigh$/,
		run: async ({ world }) => {
			const options = world.page.locator(
				'[data-testid^="picker-effort-option-"]',
			);
			await expect(options).toHaveCount(levels.length);
			for (const level of levels) {
				await expect(
					world.page.getByTestId(`picker-effort-option-${level}`),
				).toHaveAttribute("role", "radio");
			}
		},
	},
	{
		name: "select picker effort",
		match: /^I select effort (\w+) in the picker$/,
		run: async ({ world, match }) => {
			await world.page.getByTestId(`picker-effort-option-${match[1]}`).click();
		},
	},
	{
		name: "assert picker selected effort stays open",
		match: /^the picker effort (\w+) is selected while the root remains open$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.getByTestId(`picker-effort-option-${match[1]}`),
			).toHaveAttribute("aria-checked", "true");
			await expect(world.page.getByTestId("picker-row-model")).toBeVisible();
		},
	},
	{
		name: "assert Default leaves picker effort unselected",
		match: /^no effort segment in the picker is selected$/,
		run: async ({ world }) => {
			const options = effortOptions.get(world.page);
			if (!options) throw new Error("Effort options were not initialised");
			await expect(
				world.page.locator('[data-testid^="picker-effort-option-"]'),
			).toHaveCount(options.length);
			await expect(
				world.page.locator(
					'[data-testid^="picker-effort-option-"][aria-checked="true"]',
				),
			).toHaveCount(0);
		},
	},
	{
		name: "assert model context details",
		match: /^the picker model (.+) lists context windows (.+)$/,
		run: async ({ world, match }) => {
			const model = world.page
				.locator("#model-picker .model-item")
				.filter({ hasText: match[1] ?? "" });
			await expect(model).toBeVisible();
			for (const label of (match[2] ?? "").split(", ")) {
				await expect(model).toContainText(label);
			}
		},
	},
	{
		name: "select picker model",
		match: /^I select model (.+) in the picker$/,
		run: async ({ world, match }) => {
			await world.page
				.locator("#model-picker .model-item")
				.filter({ hasText: match[1] ?? "" })
				.click();
			await expect(world.page.getByTestId("picker-row-model")).toBeEnabled();
		},
	},
	{
		name: "assert picker permission mode label",
		match: /^the picker Permissions row reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(
				world.page.getByTestId("picker-row-permissions"),
			).toContainText(match[1] ?? "");
		},
	},
	{
		name: "assert ranked picker permission modes and selection",
		match:
			/^the picker lists permission modes (.+) with (dontAsk|plan|ask|acceptEdits|auto|full) selected$/,
		run: async ({ world, match }) => {
			const picker = world.page.getByTestId("model-picker");
			await expect(
				picker.getByRole("heading", { name: "Permissions", exact: true }),
			).toBeVisible();
			const modes = (match[1] ?? "").split(", ");
			const rows = picker.locator('[data-testid^="picker-permission-"]');
			await expect(rows).toHaveCount(modes.length);
			expect(
				await rows.evaluateAll((items) =>
					items.map((item) =>
						item.getAttribute("data-testid")?.replace("picker-permission-", ""),
					),
				),
			).toEqual(modes);
			for (const mode of modes) {
				await expect(
					picker.getByTestId(`picker-permission-${mode}`),
				).toHaveAttribute("aria-pressed", String(mode === match[2]));
			}
			await expect(picker.getByTestId("picker-permission-ask")).toContainText(
				"Ask before edits",
			);
			await expect(
				picker.getByTestId("picker-permission-acceptEdits"),
			).toContainText("Still asks before commands");
		},
	},
	{
		name: "choose picker permission mode",
		match:
			/^I choose permission (dontAsk|plan|ask|acceptEdits|auto|full) in the picker$/,
		run: async ({ world, match }) => {
			await world.page.getByTestId(`picker-permission-${match[1]}`).click();
			await expect(world.page.getByTestId("picker-back")).toHaveCount(0);
			await expect(
				world.page.getByTestId("picker-row-permissions"),
			).toBeVisible();
		},
	},
	{
		name: "seed checkout branch rename capability",
		match: /^the checkout branch can be renamed$/,
		run: ({ world }) => {
			const sessionId = new URL(world.page.url()).pathname.split("/")[2];
			if (!sessionId) throw new Error("Branch rename requires an open session");
			setSessionRowStatus(world.page, sessionId, "idle", {
				canRenameBranch: true,
			});
		},
	},
	{
		name: "go back from Checkout to the focused Session root",
		match: /^Back from Checkout returns to Session with Checkout focused$/,
		run: async ({ world }) => {
			const picker = world.page.getByTestId("model-picker");
			await picker.getByTestId("picker-back").click();
			await expect(picker.getByTestId("picker-back")).toHaveCount(0);
			await expect(picker.getByTestId("picker-row-checkout")).toBeFocused();
		},
	},
	{
		name: "assert Checkout drill-in details and branch rename",
		match: /^the Checkout drill-in shows git tiles and Rename branch$/,
		run: async ({ world }) => {
			const picker = world.page.getByTestId("model-picker");
			await expect(
				picker.getByRole("heading", { name: "Checkout", exact: true }),
			).toBeVisible();
			const details = picker.getByTestId("checkout-details");
			await expect(details.getByTestId("checkout-ahead")).toHaveText("2ahead");
			await expect(details.getByTestId("checkout-behind")).toHaveText(
				"1behind",
			);
			await expect(details.getByTestId("checkout-changes")).toHaveText(
				"3+12-4files changed",
			);
			await expect(details.getByTestId("session-branch-rename")).toBeVisible();
		},
	},
	{
		name: "assert picker checkout identity",
		match: /^the picker Checkout row reads (.+)$/,
		run: async ({ world, match }) => {
			await expect(world.page.getByTestId("picker-row-checkout")).toContainText(
				match[1] ?? "",
			);
		},
	},
	{
		name: "seed checkout worktree choices",
		match:
			/^the checkout worktrees are account-chip at \/workspace\/conduit and main at \/workspace\/conduit-main$/,
		run: ({ world }) => {
			let directory = "/workspace/conduit";
			requireRpcControl(world.page).setStubs({
				ListWorktrees: () => ({
					worktrees: [
						{ path: "/workspace/conduit", branch: "account-chip", main: false },
						{ path: "/workspace/conduit-main", branch: "main", main: true },
					],
					directory,
				}),
				MoveSessionWorkspace: ({ path }) => {
					directory = path;
					return { projectSlug: "myapp", directory };
				},
			});
		},
	},
	{
		name: "assert checkout worktree choices and current worktree",
		match: /^the picker lists both checkout worktrees with (.+) checked$/,
		run: async ({ world, match }) => {
			const picker = world.page.getByTestId("model-picker");
			await expect(
				picker.getByRole("heading", { name: "Checkout", exact: true }),
			).toBeVisible();
			const rows = picker.getByTestId("picker-worktree");
			await expect(rows).toHaveCount(2);
			await expect(rows.nth(0)).toHaveAttribute(
				"data-path",
				"/workspace/conduit",
			);
			await expect(rows.nth(0)).toContainText("account-chip");
			await expect(rows.nth(1)).toHaveAttribute(
				"data-path",
				"/workspace/conduit-main",
			);
			await expect(rows.nth(1)).toContainText("main · main worktree");
			await expect(rows.nth(1)).toContainText("/workspace/conduit-main");
			await expect(picker.getByTestId("current-worktree")).toHaveCount(1);
			await expect(
				rows.filter({ has: world.page.getByTestId("current-worktree") }),
			).toHaveAttribute("data-path", match[1] ?? "");
		},
	},
	{
		name: "choose another checkout worktree",
		match: /^I choose the picker worktree at (.+)$/,
		run: async ({ world, match }) => {
			await world.page
				.getByTestId("picker-worktree")
				.filter({ hasText: match[1] ?? "" })
				.click();
			await expect(world.page.getByTestId("model-picker")).toHaveCount(0);
		},
	},
	{
		name: "assert picker workspace mismatch warning and inline dismissal",
		match:
			/^the picker Checkout row has one warning and an inline mismatch notice for (.+)$/,
		run: async ({ world, match }) => {
			const row = world.page.getByTestId("picker-row-checkout");
			const warning = row.getByTestId("picker-checkout-warning");
			const label = `Workspace mismatch: Claude is working in ${match[1]}`;
			await expect(warning).toHaveCount(1);
			await expect(warning).toHaveAccessibleName(label);
			await expect(warning).toHaveAttribute("title", label);
			await expect(row.locator("svg.lucide-circle-alert")).toHaveCount(1);
			const notice = world.page.getByTestId("picker-checkout-notice");
			await expect(notice).toHaveCount(1);
			await expect(notice).toHaveAttribute("data-kind", "mismatch");
			await expect(notice).toContainText(label);
			await expect(
				notice.getByTestId("picker-checkout-notice-dismiss"),
			).toHaveText("Dismiss");
		},
	},
	{
		name: "dismiss picker checkout notice",
		match: /^I dismiss the picker checkout notice$/,
		run: async ({ world }) => {
			await world.page.getByTestId("picker-checkout-notice-dismiss").click();
		},
	},
	{
		name: "assert picker checkout notice and warning cleared",
		match: /^the picker checkout warning and inline notice are cleared$/,
		run: async ({ world }) => {
			await expect(
				world.page.getByTestId("picker-checkout-warning"),
			).toHaveCount(0);
			await expect(
				world.page.getByTestId("picker-checkout-notice"),
			).toHaveCount(0);
			await expect(world.page.getByTestId("picker-row-checkout")).toBeVisible();
		},
	},
];
