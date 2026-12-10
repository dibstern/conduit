import { Result } from "effect";
import {
	type ModelParameters,
	modelParameterChoices,
	type ParamValue,
} from "../../../provider/turn-settings.js";

type ParameterKind = "effort" | "context" | "thinking" | "fast";
type ParameterRow = ModelParameters["rows"][number];
type ParameterModel = Parameters<typeof modelParameterChoices>[0];

const ROW_KINDS = new Map<string, ParameterKind>([
	["effort", "effort"],
	["reasoning", "effort"],
	["reasoning_effort", "effort"],
	["context", "context"],
	["thinking", "thinking"],
	["fast", "fast"],
]);

const ROW_TITLES: Record<ParameterKind, string> = {
	effort: "Effort",
	context: "Context",
	thinking: "Thinking",
	fast: "Fast",
};

function valueRecord(
	values: readonly ParamValue[] | undefined,
): Record<string, string> {
	return Object.fromEntries((values ?? []).map(({ id, value }) => [id, value]));
}

function optionLabel(
	kind: ParameterKind,
	value: string,
	label: string,
): string {
	if (kind === "effort") return value;
	if (kind === "context") return label;
	return value === "true" ? "On" : "Off";
}

function parameterRow(
	row: ParameterRow,
	value: string,
	withValue: (id: string, value: string) => unknown,
) {
	const kind = ROW_KINDS.get(row.id);
	if (!kind) return [];
	const options = row.values.map((option) => ({
		value: option.value,
		label: optionLabel(kind, option.value, option.label),
		testId: `picker-${kind}-option-${option.value}`,
		disabled: withValue(row.id, option.value) === undefined,
	}));
	return [
		{
			id: row.id,
			kind,
			title: ROW_TITLES[kind],
			options,
			value,
			label: options.find((option) => option.value === value)?.label ?? value,
		},
	];
}

function parameterRows(
	model: ParameterModel | undefined,
	values: Record<string, string>,
	withValue: (id: string, value: string) => unknown,
) {
	return (model?.parameters?.rows ?? []).flatMap((row) =>
		parameterRow(row, values[row.id] ?? "", withValue),
	);
}

/** Resolve each parameter independently while preserving the other values. */
export function resolveModelParameters(
	model: ParameterModel | undefined,
	variant: string | null | undefined,
) {
	const pick = variant ?? "";
	const choices = modelParameterChoices(model ?? { id: "" });
	const resolved = choices.resolve(pick);
	const defaultValues = valueRecord(
		Result.getOrUndefined(choices.resolve(""))?.values,
	);
	const unavailable = Result.isFailure(resolved) ? resolved.failure : undefined;
	// Keep stale picks visible. An explicit replacement starts from the provider
	// default; rendering never changes the stored choice.
	const values = Result.isSuccess(resolved)
		? valueRecord(resolved.success.values)
		: defaultValues;
	const withValue = (id: string, value: string) =>
		choices.withValue(unavailable ? "" : pick, id, value);
	return {
		defaultValues,
		unavailable,
		variantUnavailable: unavailable !== undefined,
		rows: parameterRows(model, values, withValue),
		withValue,
	};
}
