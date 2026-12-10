// Pins the model picker's shared presentation (createModelSelectionState) and
// its formatting helpers: the trigger's name and effort word, the parameter
// and legacy effort/context segments, and pending writes disabling them.

import { describe, expect, it, vi } from "vitest";
import {
	createModelSelectionState,
	formatCost,
	modelContextLabel,
	stripDateSuffix,
} from "../../../src/lib/frontend/components/model/model-selection.svelte.js";
import type { ModelSelectionTarget } from "../../../src/lib/frontend/components/model/model-selection-target.js";

type Model = NonNullable<ModelSelectionTarget["activeModel"]>;
type Pick = ModelSelectionTarget["pick"];

const onOff = [
	{ value: "false", label: "no" },
	{ value: "true", label: "yes" },
];

const paramModel: Model = {
	id: "gpt-x",
	name: "GPT X",
	provider: "openai",
	parameters: {
		rows: [
			{
				id: "effort",
				label: "Effort",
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
			{ id: "fast", label: "Fast", values: onOff },
		],
		combinations: [
			{
				variant: "low",
				isDefault: true,
				values: { effort: "low", context: "200k", fast: "false" },
			},
			{
				variant: "high-fast",
				values: { effort: "high", context: "200k", fast: "true" },
			},
			{
				variant: "high",
				values: { effort: "high", context: "200k", fast: "false" },
			},
		],
	},
};

const thinkingModel = (thinking: string, fast?: string): Model => ({
	id: "think",
	name: "Think",
	provider: "anthropic",
	parameters: {
		rows: [
			{ id: "thinking", label: "Thinking", values: onOff },
			...(fast ? [{ id: "fast", label: "Fast", values: onOff }] : []),
		],
		combinations: [
			{
				variant: "only",
				isDefault: true,
				values: { thinking, ...(fast ? { fast } : {}) },
			},
		],
	},
});

function stateFor(
	patch: Partial<Omit<ModelSelectionTarget, "pick">> = {},
	pick: Partial<Pick> = {},
) {
	const target: ModelSelectionTarget = {
		pick: {
			account: "acct",
			driver: undefined,
			providerId: "openai",
			modelId: "",
			effort: null,
			contextWindow: null,
			...pick,
		},
		accounts: [],
		catalog: [],
		activeModel: undefined,
		inventory: { loading: false, error: null },
		loading: false,
		effortOptions: [],
		contextWindowOptions: [],
		pending: { model: false, effort: false, contextWindow: false },
		selectAccount: vi.fn(),
		selectModel: vi.fn(),
		selectEffort: vi.fn(),
		selectContextWindow: vi.fn(),
		...patch,
	};
	return { target, state: createModelSelectionState(() => target) };
}

describe("createModelSelectionState", () => {
	it("exposes the pick and the active model's parameter rows", () => {
		const { state } = stateFor(
			{ activeModel: paramModel },
			{ modelId: "gpt-x", effort: "high" },
		);
		expect(state.activeModelId).toBe("gpt-x");
		expect(state.activeProviderId).toBe("openai");
		expect(state.activeModel).toBe(paramModel);
		expect(state.parameters).toBe(paramModel.parameters);
		expect(state.defaultValues).toEqual({
			effort: "low",
			context: "200k",
			fast: "false",
		});
		expect(state.variantUnavailable).toBe(false);
		expect(state.parameterRows.map((row) => row.kind)).toEqual([
			"effort",
			"context",
			"fast",
		]);
		expect(state.parameterEffort?.value).toBe("high");
		expect(state.parameterContext?.value).toBe("200k");
		expect(state.parameterToggles.map((row) => row.id)).toEqual(["fast"]);
		expect(state.parameterEffortWord).toBe("high");
		expect(state.effortSegments).toBe(state.parameterEffort?.options);
		expect(state.contextSegments).toBe(state.parameterContext?.options);
		expect(state.contextSegments.map((segment) => segment.disabled)).toEqual([
			false,
			true,
		]);
	});

	it("selects a reachable parameter combination unless an effort write is pending", () => {
		const { target, state } = stateFor(
			{ activeModel: paramModel },
			{ effort: "high" },
		);
		state.selectParameter("fast", "true");
		expect(target.selectEffort).toHaveBeenCalledWith("high-fast");
		state.selectParameter("context", "1m");
		expect(target.selectEffort).toHaveBeenCalledTimes(1);

		const pending = stateFor(
			{
				activeModel: paramModel,
				pending: { model: false, effort: true, contextWindow: false },
			},
			{ effort: "high" },
		);
		pending.state.selectParameter("fast", "true");
		expect(pending.target.selectEffort).not.toHaveBeenCalled();
		expect(
			pending.state.parameterRows.flatMap((row) =>
				row.options.map((option) => option.disabled),
			),
		).toEqual([true, true, true, true, true, true]);
	});

	it("words the effort from the effort row, thinking and fast", () => {
		expect(
			stateFor({ activeModel: paramModel }, { effort: "high-fast" }).state
				.parameterEffortWord,
		).toBe("high · Fast");
		expect(
			stateFor({ activeModel: thinkingModel("true") }).state
				.parameterEffortWord,
		).toBe("Thinking");
		expect(
			stateFor({ activeModel: thinkingModel("false", "true") }).state
				.parameterEffortWord,
		).toBe("No thinking · Fast");
		expect(stateFor().state.parameterEffortWord).toBe("Standard");
		const fastOnly: Model = {
			...paramModel,
			parameters: {
				rows: [{ id: "fast", label: "Fast", values: onOff }],
				combinations: [
					{ variant: "fast", isDefault: true, values: { fast: "true" } },
				],
			},
		};
		expect(stateFor({ activeModel: fastOnly }).state.parameterEffortWord).toBe(
			"Fast",
		);
	});

	it("words a stale parameter pick as the stored choice", () => {
		const stale = stateFor({ activeModel: paramModel }, { effort: "gone" });
		expect(stale.state.variantUnavailable).toBe(true);
		expect(stale.state.parameterEffortWord).toBe("gone");
		const legacy = stateFor(
			{
				activeModel: { ...paramModel, parameters: undefined, variants: ["a"] },
			},
			{ effort: "gone" },
		);
		expect(legacy.state.variantUnavailable).toBe(true);
		expect(legacy.state.parameterEffortWord).toBe("Standard");
	});

	it("builds legacy effort and context segments when the model has no parameters", () => {
		const contextOption = { value: "1m", label: "1M" };
		const { state } = stateFor(
			{
				activeModel: {
					id: "old",
					name: "Old",
					provider: "p",
					variants: ["max"],
				},
				effortOptions: ["", "max"],
				contextWindowOptions: [contextOption],
				pending: { model: false, effort: true, contextWindow: true },
			},
			{ contextWindow: contextOption },
		);
		expect(state.contextOptions).toEqual([contextOption]);
		expect(state.selectedContext).toBe(contextOption);
		expect(state.contextSegments).toEqual([
			{
				value: "1m",
				label: "1M",
				testId: "picker-context-option-1m",
				disabled: true,
			},
		]);
		expect(state.effortSegments).toEqual([
			{
				value: "",
				label: "Default",
				testId: "picker-effort-option-",
				disabled: true,
			},
			{
				value: "max",
				label: "max",
				testId: "picker-effort-option-max",
				disabled: true,
			},
		]);
	});

	it("offers no legacy effort segments for a parameter model without an effort row", () => {
		const { state } = stateFor({
			activeModel: thinkingModel("true"),
			effortOptions: ["", "max"],
		});
		expect(state.effortSegments).toEqual([]);
	});

	it("names the trigger from loading, the active model, its scope and the pick", () => {
		const routed: Model = {
			id: "claude-opus-20250514",
			name: "",
			provider: "bedrock",
			routingOptions: [{ value: "us.claude-opus", label: "US" }],
		};
		expect(
			stateFor({ inventory: { loading: true, error: null } }).state.displayName,
		).toBe("Loading…");
		expect(
			stateFor({ activeModel: routed }, { modelId: "us.claude-opus" }).state
				.displayName,
		).toBe("claude-opus · US");
		expect(
			stateFor({ activeModel: routed }, { modelId: "claude-opus-20250514" })
				.state.displayName,
		).toBe("claude-opus");
		expect(
			stateFor({ activeModel: { id: "x", name: "Named", provider: "p" } }).state
				.displayName,
		).toBe("Named");
		expect(stateFor({}, { modelId: "sonnet-20250101" }).state.displayName).toBe(
			"sonnet",
		);
		expect(stateFor({ loading: true }).state.displayName).toBe("Loading…");
		expect(stateFor().state.displayName).toBe("Select model");
	});
});

describe("stripDateSuffix", () => {
	it("drops only a trailing eight-digit date", () => {
		expect(stripDateSuffix("opus-20250514")).toBe("opus");
		expect(stripDateSuffix("opus-2025")).toBe("opus-2025");
	});
});

describe("modelContextLabel", () => {
	it("joins context window options before falling back to the limit", () => {
		expect(
			modelContextLabel({
				id: "m",
				name: "m",
				provider: "p",
				limit: { context: 1_000_000 },
				contextWindowOptions: [
					{ value: "200k", label: "200K" },
					{ value: "1m", label: "1M" },
				],
			}),
		).toBe("200K / 1M");
	});

	it("formats the context limit in K or M, or nothing", () => {
		const withLimit = (context?: number) =>
			modelContextLabel({
				id: "m",
				name: "m",
				provider: "p",
				limit: context === undefined ? {} : { context },
				contextWindowOptions: [],
			});
		expect(withLimit(1_000_000)).toBe("1M");
		expect(withLimit(2_500_000)).toBe("2.5M");
		expect(withLimit(200_000)).toBe("200K");
		expect(withLimit(128_500)).toBe("129K");
		expect(withLimit(undefined)).toBe("");
		expect(withLimit(0)).toBe("");
		expect(modelContextLabel(undefined)).toBe("");
	});
});

describe("formatCost", () => {
	it("prices input and output per 1K tokens", () => {
		expect(formatCost(undefined)).toBe("");
		expect(formatCost({})).toBe("");
		expect(formatCost({ input: 0.000003, output: 0.000015 })).toBe(
			"$0.003/1K in, $0.015/1K out",
		);
		expect(formatCost({ input: 0 })).toBe("$0/1K in");
		expect(formatCost({ output: 0.0000001234567 })).toBe("$0.000123/1K out");
	});
});
