// Pins resolveModelParameters: which rows the picker shows, their labels and
// titles, which options are reachable from the current pick, and how a stale
// pick falls back to the provider default without changing the stored choice.

import { describe, expect, it } from "vitest";
import { resolveModelParameters } from "../../../src/lib/frontend/components/model/model-parameters.js";

const onOff = [
	{ value: "false", label: "no" },
	{ value: "true", label: "yes" },
];

const model = {
	id: "story-model",
	parameters: {
		rows: [
			{
				id: "reasoning_effort",
				label: "Reasoning",
				values: [
					{ value: "low", label: "Low" },
					{ value: "high", label: "High" },
				],
			},
			{
				id: "context",
				label: "Context",
				values: [
					{ value: "200k", label: "200K" },
					{ value: "1m", label: "1M" },
				],
			},
			{ id: "thinking", label: "Thinking", values: onOff },
			{ id: "fast", label: "Fast", values: onOff },
			{
				id: "verbosity",
				label: "Verbosity",
				values: [{ value: "false", label: "no" }],
			},
		],
		combinations: [
			{
				variant: "low",
				isDefault: true,
				values: {
					reasoning_effort: "low",
					context: "200k",
					thinking: "false",
					fast: "false",
				},
			},
			{
				variant: "low-fast",
				values: {
					reasoning_effort: "low",
					context: "200k",
					thinking: "false",
					fast: "true",
				},
			},
			{
				variant: "high",
				values: {
					reasoning_effort: "high",
					context: "200k",
					thinking: "true",
					fast: "false",
				},
			},
			{
				variant: "high-1m",
				values: {
					reasoning_effort: "high",
					context: "1m",
					thinking: "true",
					fast: "false",
				},
			},
		],
	},
};

const option = (
	kind: string,
	value: string,
	label: string,
	disabled = false,
) => ({
	value,
	label,
	testId: `picker-${kind}-option-${value}`,
	disabled,
});

describe("resolveModelParameters", () => {
	it("offers nothing for a missing model", () => {
		const state = resolveModelParameters(undefined, undefined);
		expect(state).toMatchObject({
			defaultValues: {},
			unavailable: undefined,
			variantUnavailable: false,
			rows: [],
		});
		expect(state.withValue("effort", "high")).toBeUndefined();
	});

	it("shows the default pick's rows, titles and reachable options", () => {
		const state = resolveModelParameters(model, "");
		expect(state.defaultValues).toEqual(
			model.parameters.combinations[0]?.values,
		);
		expect(state.variantUnavailable).toBe(false);
		expect(state.rows).toEqual([
			{
				id: "reasoning_effort",
				kind: "effort",
				title: "Effort",
				options: [
					option("effort", "low", "low"),
					option("effort", "high", "high", true),
				],
				value: "low",
				label: "low",
			},
			{
				id: "context",
				kind: "context",
				title: "Context",
				options: [
					option("context", "200k", "200K"),
					option("context", "1m", "1M", true),
				],
				value: "200k",
				label: "200K",
			},
			{
				id: "thinking",
				kind: "thinking",
				title: "Thinking",
				options: [
					option("thinking", "false", "Off"),
					option("thinking", "true", "On", true),
				],
				value: "false",
				label: "Off",
			},
			{
				id: "fast",
				kind: "fast",
				title: "Fast",
				options: [option("fast", "false", "Off"), option("fast", "true", "On")],
				value: "false",
				label: "Off",
			},
		]);
		expect(state.withValue("fast", "true")).toBe("low-fast");
	});

	it("reads a chosen variant's values and moves from them", () => {
		const state = resolveModelParameters(model, "high");
		expect(state.rows.map((row) => row.value)).toEqual([
			"high",
			"200k",
			"true",
			"false",
		]);
		expect(state.rows[1]?.options.map((entry) => entry.disabled)).toEqual([
			false,
			false,
		]);
		expect(state.withValue("context", "1m")).toBe("high-1m");
		expect(state.withValue("reasoning_effort", "low")).toBeUndefined();
	});

	it("keeps a stale pick visible as unavailable and replaces it from the default", () => {
		const state = resolveModelParameters(model, "gone");
		expect(state.variantUnavailable).toBe(true);
		expect(state.unavailable).toMatchObject({
			_tag: "ModelParametersUnavailable",
			choice: "gone",
		});
		expect(state.rows.map((row) => row.value)).toEqual([
			"low",
			"200k",
			"false",
			"false",
		]);
		expect(state.withValue("fast", "true")).toBe("low-fast");
	});

	it("treats effort and reasoning row ids as the effort row", () => {
		for (const id of ["effort", "reasoning"]) {
			const state = resolveModelParameters(
				{
					id: "m",
					parameters: {
						rows: [{ id, label: id, values: [{ value: "max", label: "Max" }] }],
						combinations: [{ variant: "max", values: { [id]: "max" } }],
					},
				},
				"max",
			);
			expect(state.rows).toMatchObject([
				{ id, kind: "effort", title: "Effort", value: "max", label: "max" },
			]);
		}
	});

	it("leaves a row blank when no default fills it, and labels an unknown value as itself", () => {
		const state = resolveModelParameters(
			{
				id: "m",
				parameters: {
					rows: [
						{
							id: "context",
							label: "Context",
							values: [{ value: "1m", label: "1M" }],
						},
						{ id: "fast", label: "Fast", values: [] },
					],
					combinations: [{ variant: "odd", values: { context: "2m" } }],
				},
			},
			"missing",
		);
		expect(state.defaultValues).toEqual({});
		expect(state.rows.map(({ value, label }) => ({ value, label }))).toEqual([
			{ value: "", label: "" },
			{ value: "", label: "" },
		]);
		const odd = resolveModelParameters(
			{
				id: "m",
				parameters: {
					rows: [
						{
							id: "context",
							label: "Context",
							values: [{ value: "1m", label: "1M" }],
						},
					],
					combinations: [{ variant: "odd", values: { context: "2m" } }],
				},
			},
			"odd",
		);
		expect(odd.rows[0]).toMatchObject({ value: "2m", label: "2m" });
	});
});
