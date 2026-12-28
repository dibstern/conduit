// ContinuationRow heads the work after an Answer message, inside the same Turn.
// Ways it can fail, each covered below:
// - the head drops its time or counts, or reads "Working" (only the strip does);
// - a missing time or empty counts leaves a stray "for" or "·";
// - aria-expanded doesn't follow `open`, so the fold isn't announced;
// - a click doesn't reach `ontoggle`;
// - the log renders while folded, or stays hidden while open;
// - the key isn't on the row, so a reload can't find the same Continuation.
import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ContinuationRow from "../../../src/lib/frontend/components/chat/ContinuationRow.svelte";

const log = createRawSnippet(() => ({
	render: () => `<div data-testid="continuation-log">log</div>`,
}));

function row(
	props: Partial<{
		duration: number | undefined;
		counts: string;
		open: boolean;
		ontoggle: () => void;
	}> = {},
) {
	return render(ContinuationRow, {
		key: "answer:call-1",
		duration: 20_000,
		counts: "1 read",
		open: false,
		ontoggle: () => {},
		children: log,
		...props,
	});
}

describe("ContinuationRow", () => {
	afterEach(cleanup);

	it("reads its own time and counts, never Working", () => {
		const { getByTestId } = row();
		const toggle = getByTestId("turn-continuation-toggle");
		expect(toggle.textContent?.replace(/\s+/g, " ").trim()).toBe(
			"Continued for 20s · 1 read",
		);
		expect(getByTestId("turn-continuation").textContent).not.toMatch(/Working/);
	});

	it.each([
		[undefined, "1 read", "Continued · 1 read"],
		[20_000, "", "Continued for 20s"],
	])("drops a missing part cleanly (%s, %j)", (duration, counts, text) => {
		const toggle = row({ duration, counts }).getByTestId(
			"turn-continuation-toggle",
		);
		expect(toggle.textContent?.replace(/\s+/g, " ").trim()).toBe(text);
	});

	it("shows its log only while open, and says so", () => {
		const folded = row();
		expect(
			folded
				.getByTestId("turn-continuation-toggle")
				.getAttribute("aria-expanded"),
		).toBe("false");
		expect(folded.queryByTestId("continuation-log")).toBeNull();
		cleanup();
		const open = row({ open: true });
		expect(
			open
				.getByTestId("turn-continuation-toggle")
				.getAttribute("aria-expanded"),
		).toBe("true");
		expect(open.getByTestId("continuation-log")).toBeTruthy();
	});

	it("toggles on click and carries its key", async () => {
		const ontoggle = vi.fn();
		const { getByTestId } = row({ ontoggle });
		await fireEvent.click(getByTestId("turn-continuation-toggle"));
		expect(ontoggle).toHaveBeenCalledOnce();
		expect(
			getByTestId("turn-continuation").getAttribute("data-continuation"),
		).toBe("answer:call-1");
	});
});
