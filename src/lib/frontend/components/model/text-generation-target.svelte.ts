import { Result } from "effect";
import {
	BUILTIN_TEXT_GENERATION,
	type TextGenerationSelection,
	type TextGenerationSetting,
} from "../../../contracts/text-generation.js";
import { modelParameterChoices } from "../../../provider/turn-settings.js";
import {
	accountRefForSelection,
	applyTextGeneration,
	defaultInstanceFor,
	discoveryState,
	getAvailableInstances,
	getModelCatalogForInstance,
	getProviderGroupsForInstance,
	type InstanceSelection,
	loadModelCatalog,
	modelMatchesId,
} from "../../stores/discovery.svelte.js";
import { selection as appSelection } from "../../stores/selection.svelte.js";
import { showToast } from "../../stores/ui.svelte.js";
import { toastFailure } from "../../transport/rpc-errors.js";
import { rpc } from "../../transport/ws-rpc-client.js";
import type { Immutable, ModelInfo } from "../../types.js";
import type { ModelSelectionTarget } from "./model-selection-target.js";

const NO_MODELS = "No models available for this account.";

function selectionAccountId(
	selection: TextGenerationSelection,
): string | undefined {
	const ref = selection.account;
	return ref._tag === "Id" ? ref.id : defaultInstanceFor(ref.driver)?.id;
}

/** The stored effort when the model offers it, else the model's default. */
function keptEffort(model: Immutable<ModelInfo>, effort: string): string {
	return Result.isSuccess(modelParameterChoices(model).resolve(effort))
		? effort
		: "";
}

/** A selection moved to another account keeps its model when the account
 * offers it, else takes the built-in model, else the account's first model. */
function movedSelection(
	setting: TextGenerationSetting,
	next: TextGenerationSelection,
	models: readonly Immutable<ModelInfo>[],
): TextGenerationSelection | undefined {
	const previous = models.find(
		(model) =>
			model.provider === next.providerId && modelMatchesId(model, next.modelId),
	);
	const model =
		previous ??
		models.find((model) =>
			modelMatchesId(model, BUILTIN_TEXT_GENERATION[setting].modelId),
		) ??
		models[0];
	if (!model) return undefined;
	return {
		...next,
		providerId: model.provider,
		modelId: previous ? next.modelId : model.id,
		effort: keptEffort(model, next.effort),
	};
}

type CatalogRead = { project: string; account: string; promise: Promise<void> };

/** One shared catalog read per project and account; only the latest read
 * reports into the inventory. */
class CatalogReads {
	readonly inventory = $state({ loading: false, error: null as string | null });
	private current: CatalogRead | undefined;

	load(project: string, account: string, refresh = false): Promise<void> {
		const current = this.current;
		if (
			current?.project === project &&
			current.account === account &&
			(!refresh || this.inventory.loading)
		)
			return current.promise;
		this.inventory.loading = true;
		this.inventory.error = null;
		const read: CatalogRead = {
			project,
			account,
			promise: loadModelCatalog(project, account),
		};
		this.current = read;
		read.promise = read.promise.then(
			() => this.settle(read),
			(error: unknown) => this.fail(read, error),
		);
		return read.promise;
	}

	private settle(read: CatalogRead): void {
		if (this.current === read) this.inventory.loading = false;
	}

	private fail(read: CatalogRead, error: unknown): never {
		if (this.current === read) {
			this.current = undefined;
			this.inventory.loading = false;
			this.inventory.error = "Couldn't load models for this account.";
		}
		throw error;
	}
}

class TextModelSelection implements ModelSelectionTarget {
	saving = $state(false);
	private localSelection = $state<TextGenerationSelection | null>(null);
	private readonly selection = $derived(this.shownSelection());
	readonly accounts = $derived(getAvailableInstances());
	private readonly accountId = $derived(selectionAccountId(this.selection));
	private readonly reads = new CatalogReads();
	readonly loading = false;
	readonly contextWindowOptions = [];

	constructor(private readonly setting: TextGenerationSetting) {
		// The picker hands these to child components as bare callbacks.
		this.selectAccount = this.selectAccount.bind(this);
		this.selectModel = this.selectModel.bind(this);
		this.selectEffort = this.selectEffort.bind(this);
		this.loadCatalog = this.loadCatalog.bind(this);
	}

	private shownSelection(): TextGenerationSelection {
		return (
			(this.saving
				? this.localSelection
				: discoveryState.textGeneration[this.setting].selection) ??
			BUILTIN_TEXT_GENERATION[this.setting]
		);
	}

	private get project(): string {
		return appSelection.scope?.project ?? "";
	}

	get pick() {
		const cheapest =
			this.selection.effort === "" && this.activeModel
				? modelParameterChoices(this.activeModel).cheapest()
				: undefined;
		return {
			account: this.accountId,
			driver: this.accounts.find((account) => account.id === this.accountId)
				?.driver,
			providerId: this.selection.providerId,
			modelId: this.selection.modelId,
			effort:
				cheapest?._tag === "Chosen" ? cheapest.key : this.selection.effort,
			contextWindow: null,
		};
	}

	get catalog() {
		return getProviderGroupsForInstance(this.accountId, this.project);
	}

	get activeModel() {
		if (!this.accountId) return undefined;
		return getModelCatalogForInstance(this.accountId, this.project)
			.find((provider) => provider.id === this.selection.providerId)
			?.models.find((model) => modelMatchesId(model, this.selection.modelId));
	}

	get inventory() {
		return this.reads.inventory;
	}

	get effortOptions() {
		const choices = this.activeModel
			? modelParameterChoices(this.activeModel).offered()
			: [];
		return choices.length ? ["", ...choices] : [];
	}

	get pending() {
		return {
			model: this.saving,
			effort: this.saving,
			contextWindow: this.saving,
		};
	}

	selectAccount(accountSelection: InstanceSelection): void {
		const account = accountRefForSelection(accountSelection);
		if (account) void this.save({ ...this.selection, account }, true);
	}

	selectModel(pick: { modelId: string; providerId: string }): void {
		if (!this.accountId) return;
		const model = this.catalog
			.find((group) => group.provider.id === pick.providerId)
			?.models.find((model) => modelMatchesId(model, pick.modelId));
		if (!model) return;
		void this.save({
			account: this.selection.account,
			...pick,
			effort: keptEffort(model, this.selection.effort),
		});
	}

	selectEffort(effort: string): void {
		if (!this.accountId) return;
		void this.save({ ...this.selection, effort });
	}

	selectContextWindow(): void {}

	loadCatalog(refresh = false): void {
		const project = this.project;
		if (project && this.accountId)
			void this.reads
				.load(project, this.accountId, refresh)
				.catch(() => undefined);
	}

	async save(
		next: TextGenerationSelection | null,
		changingAccount = false,
	): Promise<void> {
		const projectSlug = this.project;
		if (!projectSlug || this.saving) return;
		this.saving = true;
		this.localSelection = next;
		try {
			const selection = await this.prepare(projectSlug, next, changingAccount);
			if (selection === undefined) return;
			const response = await rpc(
				this.setting === "titleGeneration"
					? "SetTitleGeneration"
					: "SetSummaryGeneration",
				{ projectSlug, selection },
			);
			applyTextGeneration(this.setting, response);
		} catch (error) {
			toastFailure("Failed to save the model setting", "warn")(error);
		} finally {
			this.saving = false;
		}
	}

	/** The selection to store once its account's catalog is read, or
	 * undefined when a moved account has no model to store. */
	private async prepare(
		projectSlug: string,
		next: TextGenerationSelection | null,
		changingAccount: boolean,
	): Promise<TextGenerationSelection | null | undefined> {
		const id = this.accountId;
		if (!next || !id) return next;
		await this.reads.load(projectSlug, id);
		if (!changingAccount) return next;
		const moved = movedSelection(
			this.setting,
			next,
			getModelCatalogForInstance(id, projectSlug).flatMap(
				(provider) => provider.models,
			),
		);
		if (!moved) {
			this.reads.inventory.error = NO_MODELS;
			showToast(NO_MODELS, { variant: "warn" });
			return undefined;
		}
		this.localSelection = moved;
		return moved;
	}
}

export function createTextGenerationTarget(setting: TextGenerationSetting) {
	const target = new TextModelSelection(setting);
	$effect(() => target.loadCatalog());
	return {
		target: target as ModelSelectionTarget,
		get saving() {
			return target.saving;
		},
		refreshCatalog() {
			target.loadCatalog(true);
		},
		reset() {
			void target.save(null);
		},
	};
}
