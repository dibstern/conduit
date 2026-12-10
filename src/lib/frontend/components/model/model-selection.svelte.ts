import { formatModelName } from "../../stores/discovery.svelte.js";
import type { Immutable, ModelCost, ModelInfo } from "../../types.js";
import { resolveModelParameters } from "./model-parameters.js";
import type { ModelSelectionTarget } from "./model-selection-target.js";

/** Shared reactive presentation for the panel and its trigger. */
export function createModelSelectionState(
	getTarget: () => ModelSelectionTarget,
) {
	const target = $derived(getTarget());
	const activeModelId = $derived(target.pick.modelId);
	const activeProviderId = $derived(target.pick.providerId);
	const activeModel = $derived(target.activeModel);
	const parameters = $derived(activeModel?.parameters);
	const parameterState = $derived(
		resolveModelParameters(activeModel, target.pick.effort),
	);
	const defaultValues = $derived(parameterState.defaultValues);
	function selectParameter(id: string, value: string) {
		const next = parameterState.withValue(id, value);
		if (next !== undefined && !target.pending.effort) target.selectEffort(next);
	}
	const parameterRows = $derived(
		disableWhilePending(parameterState.rows, target.pending.effort),
	);
	const parameterEffort = $derived(rowOfKind(parameterRows, "effort"));
	const parameterContext = $derived(rowOfKind(parameterRows, "context"));
	const parameterToggles = $derived(parameterRows.filter(isToggleRow));
	const parameterEffortWord = $derived(
		effortWord(target, parameterState.variantUnavailable, parameterRows),
	);
	const contextOptions = $derived(target.contextWindowOptions);
	const selectedContext = $derived(target.pick.contextWindow);
	const contextSegments = $derived(
		contextSegmentsFor(target, parameterContext),
	);
	const effortSegments = $derived(effortSegmentsFor(target, parameterEffort));

	/** Display name for the trigger button, with date suffix stripped.
	 *  Grouped models (Bedrock geo routing) append the active scope label. */
	const displayName = $derived(triggerName(target));

	return {
		get activeModelId() {
			return activeModelId;
		},
		get activeProviderId() {
			return activeProviderId;
		},
		get activeModel() {
			return activeModel;
		},
		get parameters() {
			return parameters;
		},
		get defaultValues() {
			return defaultValues;
		},
		get parameterContext() {
			return parameterContext;
		},
		get parameterRows() {
			return parameterRows;
		},
		get variantUnavailable() {
			return parameterState.variantUnavailable;
		},
		get parameterEffortWord() {
			return parameterEffortWord;
		},
		get contextOptions() {
			return contextOptions;
		},
		get selectedContext() {
			return selectedContext;
		},
		get contextSegments() {
			return contextSegments;
		},
		get effortSegments() {
			return effortSegments;
		},
		get parameterEffort() {
			return parameterEffort;
		},
		get parameterToggles() {
			return parameterToggles;
		},
		get displayName() {
			return displayName;
		},
		selectParameter,
	};
}

type ParameterRow = ReturnType<typeof resolveModelParameters>["rows"][number];

function disableWhilePending(
	rows: readonly ParameterRow[],
	pending: boolean,
): ParameterRow[] {
	return rows.map((row) => ({
		...row,
		options: row.options.map((option) => ({
			...option,
			disabled: pending || option.disabled,
		})),
	}));
}

function rowOfKind(
	rows: readonly ParameterRow[],
	kind: ParameterRow["kind"],
): ParameterRow | undefined {
	return rows.find((row) => row.kind === kind);
}

function isToggleRow(row: ParameterRow): boolean {
	return row.kind === "thinking" || row.kind === "fast";
}

function thinkingWord(row: ParameterRow | undefined): string {
	if (!row) return "";
	return row.value === "true" ? "Thinking" : "No thinking";
}

function rowsEffortWord(rows: readonly ParameterRow[]): string {
	const fast = rowOfKind(rows, "fast")?.value === "true";
	const label =
		rowOfKind(rows, "effort")?.label ??
		thinkingWord(rowOfKind(rows, "thinking"));
	if (!label) return fast ? "Fast" : "Standard";
	return fast ? `${label} · Fast` : label;
}

/** A stale parameter pick reads as the stored choice. */
function effortWord(
	target: ModelSelectionTarget,
	variantUnavailable: boolean,
	rows: readonly ParameterRow[],
): string {
	if (target.activeModel?.parameters && variantUnavailable)
		return target.pick.effort ?? "";
	return rowsEffortWord(rows);
}

function contextSegmentsFor(
	target: ModelSelectionTarget,
	row: ParameterRow | undefined,
) {
	return (
		row?.options ??
		target.contextWindowOptions.map((option) => ({
			value: option.value,
			label: option.label,
			testId: `picker-context-option-${option.value}`,
			disabled: target.pending.contextWindow,
		}))
	);
}

function effortSegmentsFor(
	target: ModelSelectionTarget,
	row: ParameterRow | undefined,
) {
	if (row) return row.options;
	if (target.activeModel?.parameters) return [];
	return target.effortOptions.map((variant) => ({
		value: variant,
		label: variant || "Default",
		testId: `picker-effort-option-${variant}`,
		disabled: target.pending.effort,
	}));
}

function scopedModelName(model: Immutable<ModelInfo>, modelId: string): string {
	const base = stripDateSuffix(formatModelName(model));
	const scope = model.routingOptions?.find(
		(option) => option.value === modelId,
	);
	return scope ? `${base} · ${scope.label}` : base;
}

function triggerName(target: ModelSelectionTarget): string {
	if (target.inventory.loading) return "Loading…";
	if (target.activeModel)
		return scopedModelName(target.activeModel, target.pick.modelId);
	if (target.pick.modelId) return stripDateSuffix(target.pick.modelId);
	return target.loading ? "Loading…" : "Select model";
}

/** Strip date suffixes like -20250514 from model names. */
export function stripDateSuffix(name: string): string {
	return name.replace(/-\d{8}$/, "");
}

export function modelContextLabel(
	model: Immutable<ModelInfo> | undefined,
): string {
	if (model?.contextWindowOptions?.length) {
		return model.contextWindowOptions.map((option) => option.label).join(" / ");
	}
	const limit = model?.limit?.context;
	if (!limit) return "";
	return limit >= 1_000_000
		? `${limit / 1_000_000}M`
		: `${Math.round(limit / 1_000)}K`;
}

/** Format cost for display as per 1K tokens. */
export function formatCost(cost?: ModelCost): string {
	if (!cost) return "";
	const parts: string[] = [];
	if (cost.input != null) {
		parts.push(`$${formatCostValue(cost.input * 1000)}/1K in`);
	}
	if (cost.output != null) {
		parts.push(`$${formatCostValue(cost.output * 1000)}/1K out`);
	}
	return parts.join(", ");
}

function formatCostValue(value: number): string {
	if (value === 0) return "0";
	return Number.parseFloat(value.toFixed(6)).toString();
}
