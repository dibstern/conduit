import type { Meta, StoryObj } from "@storybook/svelte-vite";
import { expect, userEvent, within } from "storybook/test";
import { createRawSnippet } from "svelte";
import Select from "./Select.svelte";

const options = () =>
	createRawSnippet(() => ({
		render: () =>
			'<optgroup label="Options"><option value="a">A</option><option value="b">B</option></optgroup>',
	}));

const meta = {
	title: "UI/Select",
	component: Select,
	tags: ["autodocs"],
	args: { "aria-label": "Choice", children: options() },
	argTypes: {
		size: { control: "inline-radio", options: ["sm", "md"] },
		invalid: { control: "boolean" },
		disabled: { control: "boolean" },
	},
} satisfies Meta<typeof Select>;

export default meta;
type Story = StoryObj<typeof meta>;

// macOS moves its native arrow between versions, which turned every picture of
// a select red with no code change. The arrow has to be ours.
export const Default: Story = {
	play: async ({ canvasElement }) => {
		const select = within(canvasElement).getByRole("combobox");
		await expect(getComputedStyle(select).appearance).toBe("none");
	},
};

export const Small: Story = {
	args: { size: "sm" },
};

export const Invalid: Story = {
	args: { invalid: true },
	play: async ({ canvasElement }) => {
		const select = within(canvasElement).getByRole("combobox");
		await expect(select).toHaveAttribute("aria-invalid", "true");
	},
};

export const Disabled: Story = {
	args: { disabled: true },
};

export const Selection: Story = {
	play: async ({ canvasElement }) => {
		const select = within(canvasElement).getByRole("combobox");
		await userEvent.selectOptions(select, "b");
		await expect((select as HTMLSelectElement).value).toBe("b");
	},
};

// The house focus ring is the only thing that marks the keyboard-focused
// field, and it is a box-shadow painted outside the border box — so without a
// story that forces the state, nothing in the suite would notice it vanishing.
// The visual spec pads the capture root for any story whose id says "focus".
// Scoped to the select: `true` would also ring the arrow, which never has focus.
export const FocusVisible: Story = {
	parameters: { pseudo: { focusVisible: ["select"] } },
};
