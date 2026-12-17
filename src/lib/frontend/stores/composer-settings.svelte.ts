import { resolveModelParameters } from "../components/model/model-parameters.js";
import { PERMISSION_MODES } from "../permission-modes.js";
import { toastFailure } from "../transport/rpc-errors.js";
import { rpc } from "../transport/ws-rpc-client.js";
import type {
	ContextWindowOption,
	Immutable,
	SessionPermissionMode,
} from "../types.js";
import {
	chooseContextWindow,
	chooseModel,
	choosePermissionMode,
	chooseVariant,
	discoveryState,
	followSessionPickChange,
	getActiveContextWindowOptions,
	getActiveModel,
	getActiveModelVariants,
	getEffectiveInstanceId,
	getProviderGroupsForInstance,
	refreshCatalogs,
} from "./discovery.svelte.js";
import { selection } from "./selection.svelte.js";
import { findSession, sessionState } from "./session.svelte.js";

export type ComposerSetting<T> = {
	readonly options: readonly T[];
	readonly current: T | null;
	readonly pending: boolean;
	select(value: T | null): void;
	cycle(): void;
};

export type ComposerModel = {
	readonly modelId: string;
	readonly providerId: string;
};

type ApprovalOption = (typeof PERMISSION_MODES)[number];

const APPROVAL_CYCLE_ORDER: readonly SessionPermissionMode[] = [
	"plan",
	"ask",
	"acceptEdits",
	"auto",
	"full",
	"dontAsk",
];
const APPROVAL_MENU_ORDER: readonly SessionPermissionMode[] = [
	"dontAsk",
	"plan",
	"ask",
	"acceptEdits",
	"auto",
	"full",
];

const pending = $state({ effort: 0, approvals: 0, contextWindow: 0, model: 0 });

function switchSetting(
	setting: keyof typeof pending,
	undo: () => void,
	request: () => Promise<unknown>,
	failure: string,
): void {
	pending[setting] += 1;
	void request()
		.then(() => {
			void refreshCatalogs();
		})
		.catch((error: unknown) => {
			undo();
			toastFailure(failure, "warn")(error);
		})
		.finally(() => {
			pending[setting] -= 1;
		});
}

function approvalOptions(
	order: readonly SessionPermissionMode[],
): readonly ApprovalOption[] {
	const traits = discoveryState.currentTraits;
	// OpenCode enforces Plan only on Side Threads, through session rules.
	const sideThread =
		findSession(sessionState.currentId ?? "")?.sideThread === true;
	return order.flatMap((mode) =>
		PERMISSION_MODES.filter(
			(option) =>
				option.mode === mode &&
				((traits?.permissionModes.includes(option.mode) ??
					(!option.claudeOnly && !option.sessionOnly)) ||
					(sideThread && option.mode === "plan")),
		),
	);
}

export function getRankedApprovalOptions(): readonly ApprovalOption[] {
	return approvalOptions(APPROVAL_MENU_ORDER);
}

export const effort: ComposerSetting<string> = {
	get options() {
		return getActiveModelVariants();
	},
	get current() {
		return discoveryState.currentVariant || null;
	},
	get pending() {
		return pending.effort > 0;
	},
	select(value) {
		const variant = value ?? "";
		const undo = chooseVariant(variant);
		const projectSlug = selection.scope?.project;
		const sessionId = sessionState.currentId;
		if (!projectSlug || !sessionId) return;
		const apply = followSessionPickChange(sessionId, undo);
		switchSetting(
			"effort",
			undo,
			() =>
				rpc("SwitchVariant", { sessionId, variant }).then((response) =>
					apply({
						variant: response.variant,
						variants: [...response.variants],
					}),
				),
			`Couldn't switch thinking level to "${variant || "default"}"`,
		);
	},
	cycle() {
		const parameters = resolveModelParameters(getActiveModel(), effort.current);
		const row = parameters.rows.find((row) => row.kind === "effort");
		if (row) {
			const options = row.options.filter((option) => !option.disabled);
			const next =
				options[
					(options.findIndex((option) => option.value === row.value) + 1) %
						options.length
				];
			const choice = next && parameters.withValue(row.id, next.value);
			if (choice !== undefined) effort.select(choice);
			return;
		}
		const options = effort.options;
		const next =
			options[(options.indexOf(effort.current ?? "") + 1) % options.length];
		if (next !== undefined) effort.select(next);
	},
};

export const approvals: ComposerSetting<ApprovalOption> = {
	get options() {
		return approvalOptions(APPROVAL_CYCLE_ORDER);
	},
	get current() {
		return (
			PERMISSION_MODES.find(
				(option) => option.mode === discoveryState.permissionMode,
			) ?? null
		);
	},
	get pending() {
		return pending.approvals > 0;
	},
	select(value) {
		if (!value) return;
		// Re-assert even unchanged modes: a daemon restart can reset its mode.
		const mode = value.mode;
		const settle = choosePermissionMode(mode);
		const projectSlug = selection.scope?.project;
		const sessionId = sessionState.currentId;
		if (!projectSlug || !sessionId) return;
		// A settled click hands back to the session row, which the server wrote before replying.
		switchSetting(
			"approvals",
			settle,
			() => rpc("SwitchPermissionMode", { sessionId, mode }).then(settle),
			`Couldn't switch approval mode to "${value.label}"`,
		);
	},
	cycle() {
		const options = approvals.options;
		const index = options.findIndex(
			(option) => option.mode === approvals.current?.mode,
		);
		const next = options[(index + 1) % options.length];
		if (next) approvals.select(next);
	},
};

export const contextWindow: ComposerSetting<Immutable<ContextWindowOption>> = {
	get options() {
		return getActiveContextWindowOptions();
	},
	get current() {
		const options = contextWindow.options;
		const selectedValue = discoveryState.currentContextWindow;
		return (
			options.find((option) => option.value === selectedValue) ??
			(selectedValue ? { value: selectedValue, label: selectedValue } : null)
		);
	},
	get pending() {
		return pending.contextWindow > 0;
	},
	select(value) {
		const contextWindowValue = value?.value ?? "";
		const undo = chooseContextWindow(contextWindowValue);
		const projectSlug = selection.scope?.project;
		const sessionId = sessionState.currentId;
		if (projectSlug && sessionId) {
			const apply = followSessionPickChange(sessionId, undo);
			switchSetting(
				"contextWindow",
				undo,
				() =>
					rpc("SwitchContextWindow", {
						sessionId,
						contextWindow: contextWindowValue,
					}).then((response) =>
						apply({
							contextWindow: response.contextWindow,
							contextWindowOptions: response.options.map((option) => ({
								...option,
							})),
						}),
					),
				`Couldn't switch context window to "${value?.label ?? "default"}"`,
			);
		}
	},
	cycle() {
		const options = contextWindow.options;
		const index = options.findIndex(
			(option) => option.value === contextWindow.current?.value,
		);
		const next = options[(index + 1) % options.length];
		if (next) contextWindow.select(next);
	},
};

export const model: ComposerSetting<ComposerModel> = {
	get options() {
		const instanceId = sessionState.currentId
			? findSession(sessionState.currentId)?.accountId
			: getEffectiveInstanceId();
		return getProviderGroupsForInstance(instanceId).flatMap((group) =>
			group.models.flatMap((entry) =>
				[
					entry.id,
					...(entry.routingOptions?.map((option) => option.value) ?? []),
				].map((modelId) => ({ modelId, providerId: entry.provider })),
			),
		);
	},
	get current() {
		return discoveryState.currentModelId
			? {
					modelId: discoveryState.currentModelId,
					providerId: discoveryState.currentProviderId,
				}
			: null;
	},
	get pending() {
		return pending.model > 0;
	},
	select(value) {
		if (!value) return;
		const undo = chooseModel(value);
		const projectSlug = selection.scope?.project;
		const sessionId = sessionState.currentId;
		if (!projectSlug || !sessionId) return;
		const apply = followSessionPickChange(sessionId, undo);
		switchSetting(
			"model",
			undo,
			() =>
				rpc("SwitchModel", { sessionId, ...value }).then((response) => {
					apply({
						modelId: response.model,
						providerId: response.provider,
						variant: response.variant,
						variants: [...response.variants],
						...(response.contextWindow
							? {
									contextWindow: response.contextWindow.contextWindow,
									contextWindowOptions: response.contextWindow.options.map(
										(option) => ({
											...option,
										}),
									),
								}
							: {}),
					});
				}),
			`Couldn't switch model to "${value.modelId}"`,
		);
	},
	cycle() {},
};
