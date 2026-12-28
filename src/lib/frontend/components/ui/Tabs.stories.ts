import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, userEvent, within } from "storybook/test";
import TabsSnippetHost from "./__fixtures__/TabsSnippetHost.svelte";
import { TAB_VARIANT_NAMES } from "./segmented-styles.js";
import Tabs from "./Tabs.svelte";

const SECTIONS = [
	{ value: "notifications", label: "Alerts" },
	{ value: "appearance", label: "Theme" },
	{ value: "visibility", label: "Agents & Models" },
];

const meta = {
	title: "UI/Tabs",
	component: Tabs,
	tags: ["autodocs"],
	parameters: { layout: "padded" },
	args: {
		value: "notifications",
		options: SECTIONS,
		label: "Settings sections",
	},
	argTypes: {
		variant: { control: "select", options: TAB_VARIANT_NAMES },
	},
} satisfies Meta<typeof Tabs>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The default look: an underline pulled over the strip's rule. */
export const Underline: Story = {};

export const Footer: Story = {
	args: {
		variant: "footer",
		label: "Show",
		value: "most",
		options: [
			{ value: "answer", label: "Answer" },
			{ value: "key", label: "Key" },
			{ value: "most", label: "Most" },
			{ value: "all", label: "All messages" },
			{ value: "log", label: "Full log", groupLabel: "Every step" },
		],
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByRole("tablist")).toHaveAccessibleName("Show");
		const most = canvas.getByRole("tab", { name: "Most" });
		await expect(most).toHaveAttribute("aria-selected", "true");
		await expect(most).toHaveStyle({
			borderTopWidth: "2px",
			boxShadow: "none",
			borderRadius: "0px",
		});
		most.focus();
		await userEvent.keyboard("{ArrowRight}");
		await expect(
			canvas.getByRole("tab", { name: "All messages" }),
		).toHaveFocus();
		await userEvent.keyboard("{End}");
		await expect(canvas.getByRole("tab", { name: "Full log" })).toHaveAttribute(
			"aria-selected",
			"true",
		);
	},
};

/** The Question dock's header: small tabs that scroll sideways in a narrow strip. */
export const Question: Story = {
	args: {
		variant: "question",
		label: "Questions",
		value: "migrations",
		class: "max-w-[240px]",
		options: [
			{ value: "database", label: "Database" },
			{ value: "migrations", label: "Migrations" },
			{ value: "seed", label: "Seed data" },
			{ value: "pool", label: "Connection pool" },
		],
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const list = canvas.getByRole("tablist", { name: "Questions" });
		await expect(list.scrollWidth).toBeGreaterThan(list.clientWidth);
		const current = canvas.getByRole("tab", { name: "Migrations" });
		await expect(current).toHaveAttribute("aria-selected", "true");
		await expect(current).toHaveStyle({
			fontSize: "12.5px",
			borderRadius: "7px",
		});
	},
};

/** DiffView's Unified/Split switch, the only variant that hovers a border colour. */
export const Pill: Story = {
	args: {
		variant: "pill",
		value: "unified",
		label: "Diff view mode",
		options: [
			{ value: "unified", label: "Unified" },
			{ value: "split", label: "Split" },
		],
	},
};

export const CustomOptionContent: Story = {
	render: (args) => ({ Component: TabsSnippetHost, props: args }),
	parameters: { a11y: { test: "error" } },
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const terminal = canvas.getByRole("tab", { name: "Terminal" });
		await expect(canvas.getByTestId("content-chat")).toHaveTextContent(
			"Chat selected",
		);
		await expect(terminal).toHaveTextContent("2");
		await expect(terminal).toHaveTextContent("⌘J");
		await expect(canvas.getByRole("tab", { name: "Diff" })).toBeDisabled();
		await userEvent.click(terminal);
		await expect(canvas.getByTestId("content-terminal")).toHaveTextContent(
			"Terminal selected",
		);
	},
};

/** The last option selected, so the unselected recipe is what is mostly on screen. */
export const LastSelected: Story = {
	args: { value: "visibility" },
};

/**
 * The reason the primitive exists. Both hand-written strips it replaced were,
 * to a screen reader, a row of unrelated buttons: no tablist, no tab roles, no
 * aria-selected. This asserts all three, and that exactly one tab is selected.
 */
export const AnnouncesTabSemantics: Story = {
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);

		await expect(canvas.getByRole("tablist")).toHaveAccessibleName(
			"Settings sections",
		);

		const tabs = canvas.getAllByRole("tab");
		await expect(tabs).toHaveLength(3);
		await expect(
			tabs.filter((t) => t.getAttribute("aria-selected") === "true"),
		).toHaveLength(1);
		await expect(tabs[0]).toHaveAttribute("aria-selected", "true");
	},
};

/**
 * Roving tabindex plus arrow keys is the behaviour neither hand-written strip
 * had, and the whole reason this is built on bits-ui rather than hand-rolled.
 * Only the selected tab is reachable by Tab; the arrows move between them.
 */
export const ArrowKeysMoveSelection: Story = {
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		const tabs = canvas.getAllByRole("tab");

		// Roving: one stop in the tab order, not three.
		await expect(tabs.filter((t) => t.tabIndex === 0)).toHaveLength(1);

		tabs[0]?.focus();
		await userEvent.keyboard("{ArrowRight}");

		await expect(tabs[1]).toHaveAttribute("aria-selected", "true");
		await expect(tabs[0]).toHaveAttribute("aria-selected", "false");
	},
};

/**
 * The underline is drawn by `border-b-2` + `border-accent`, not by an inline
 * style. The as-found SettingsPanel markup carried `border-none`, which sets
 * border-style to none and so killed `border-b-2` outright; the underline was
 * being drawn entirely by an inline `style="border-bottom: ..."` while the
 * conditional border-colour class sat there as dead code contradicting it.
 * This asserts the classes are load-bearing again and no inline style remains.
 *
 * All three strips use the accent family for selection.
 */
export const UnderlineIsDrawnByClasses: Story = {
	play: async ({ canvasElement }) => {
		const selected = within(canvasElement)
			.getAllByRole("tab")
			.find((t) => t.getAttribute("aria-selected") === "true");

		await expect(selected).toBeDefined();
		await expect(selected?.getAttribute("style")).toBeNull();
		await expect(selected?.className).toContain("border-accent");
		await expect(selected?.className).not.toContain("border-none");
	},
};

/**
 * Settings' left section list (frame H). Vertical orientation: ArrowDown and
 * ArrowUp move the selection, ArrowLeft/Right do nothing, and the list says
 * so with `aria-orientation`.
 */
export const Vertical: Story = {
	args: {
		variant: "sections",
		orientation: "vertical",
		class: "w-[150px]",
		options: [
			{ value: "notifications", label: "Alerts" },
			{ value: "appearance", label: "Theme" },
			{ value: "composer", label: "Composer" },
			{ value: "visibility", label: "Agents & Models" },
			{ value: "claude", label: "Claude" },
			{ value: "instances", label: "Instances" },
			{ value: "debug", label: "Debug" },
		],
	},
	play: async ({ canvasElement }) => {
		const canvas = within(canvasElement);
		await expect(canvas.getByRole("tablist")).toHaveAttribute(
			"aria-orientation",
			"vertical",
		);
		const tabs = canvas.getAllByRole("tab");
		tabs[0]?.focus();

		await userEvent.keyboard("{ArrowRight}");
		await expect(tabs[0]).toHaveAttribute("aria-selected", "true");

		await userEvent.keyboard("{ArrowDown}{ArrowDown}");
		await expect(tabs[2]).toHaveAttribute("aria-selected", "true");
		await expect(tabs[2]).toHaveFocus();

		await userEvent.keyboard("{ArrowUp}");
		await expect(tabs[1]).toHaveAttribute("aria-selected", "true");

		// Back to the first section, so the captured baseline is the default.
		await userEvent.keyboard("{Home}");
		await expect(tabs[0]).toHaveAttribute("aria-selected", "true");
	},
};
