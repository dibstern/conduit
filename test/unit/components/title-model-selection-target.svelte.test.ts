// Pins the title-generation picker's target (createTitleModelSelectionTarget):
// the pick it shows, the catalog reads it starts and shares, and the
// selection it saves when the account, model or effort changes.

import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TitleGenerationSelection } from "../../../src/lib/contracts/title-generation.js";

type Model = {
	id: string;
	name: string;
	provider: string;
	variants?: string[];
	parameters?: {
		rows: {
			id: string;
			label: string;
			values: { value: string; label: string }[];
		}[];
		combinations: {
			variant: string;
			values: Record<string, string>;
			isDefault?: boolean;
		}[];
	};
};

const world = vi.hoisted(() => ({
	project: "conduit" as string | undefined,
	stored: null as TitleGenerationSelection | null,
	instances: [] as {
		id: string;
		driver: string;
		label: string;
		isDefault: boolean;
	}[],
	catalogs: new Map<string, { id: string; models: Model[] }[]>(),
	loadModelCatalog:
		vi.fn<(project: string, account: string) => Promise<void>>(),
	applyTitleGeneration: vi.fn(),
	rpc: vi.fn(),
	showToast: vi.fn(),
	failures: [] as { message: string; error: unknown }[],
}));

vi.mock(
	"../../../src/lib/frontend/stores/discovery.svelte.js",
	async (importOriginal) => ({
		...(await importOriginal<object>()),
		discoveryState: {
			get titleGeneration() {
				return { selection: world.stored };
			},
		},
		getAvailableInstances: () => world.instances,
		defaultInstanceFor: (driver: string) =>
			world.instances.find(
				(account) => account.driver === driver && account.isDefault,
			),
		accountRefForSelection: (selection: string) =>
			selection === "unknown" ? undefined : { _tag: "Id", id: selection },
		applyTitleGeneration: world.applyTitleGeneration,
		getModelCatalogForInstance: (id: string, project: string) =>
			project ? (world.catalogs.get(id) ?? []) : [],
		getProviderGroupsForInstance: (id: string | undefined, project: string) =>
			(id && project ? (world.catalogs.get(id) ?? []) : []).map((provider) => ({
				provider: { id: provider.id },
				models: provider.models,
			})),
		loadModelCatalog: world.loadModelCatalog,
	}),
);
vi.mock("../../../src/lib/frontend/stores/selection.svelte.js", () => ({
	selection: {
		get scope() {
			return world.project ? { project: world.project } : undefined;
		},
	},
}));
vi.mock("../../../src/lib/frontend/stores/ui.svelte.js", () => ({
	showToast: world.showToast,
}));
vi.mock("../../../src/lib/frontend/transport/rpc-errors.js", () => ({
	toastFailure: (message: string) => (error: unknown) =>
		world.failures.push({ message, error }),
}));
vi.mock("../../../src/lib/frontend/transport/ws-rpc-client.js", () => ({
	rpc: world.rpc,
}));

const { createTitleModelSelectionTarget } = await import(
	"../../../src/lib/frontend/components/model/title-model-selection-target.svelte.js"
);

const leveled: Model = {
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
		],
		combinations: [
			{ variant: "high", values: { effort: "high" }, isDefault: true },
			{ variant: "low", values: { effort: "low" } },
		],
	},
};
const opus: Model = {
	id: "opus",
	name: "Opus",
	provider: "claude",
	variants: ["max", "high"],
};
const sonnet: Model = {
	id: "claude-sonnet",
	name: "Sonnet",
	provider: "claude",
};

const selectionOf = (
	account: TitleGenerationSelection["account"],
	providerId: string,
	modelId: string,
	effort = "",
): TitleGenerationSelection => ({ account, providerId, modelId, effort });

function deferred() {
	let resolve!: () => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const flush = async () => {
	for (let i = 0; i < 5; i += 1) await Promise.resolve();
	flushSync();
};

let destroy: (() => void) | undefined;

function mount() {
	let setting!: ReturnType<typeof createTitleModelSelectionTarget>;
	destroy = $effect.root(() => {
		setting = createTitleModelSelectionTarget();
	});
	flushSync();
	return setting;
}

beforeEach(() => {
	world.project = "conduit";
	world.stored = null;
	world.instances = [
		{ id: "claude-main", driver: "claude", label: "Claude", isDefault: true },
		{ id: "codex", driver: "codex", label: "Codex", isDefault: false },
	];
	world.catalogs = new Map([
		["claude-main", [{ id: "claude", models: [sonnet, opus] }]],
		["codex", [{ id: "openai", models: [leveled] }]],
	]);
	world.loadModelCatalog.mockReset().mockResolvedValue(undefined);
	world.rpc.mockReset().mockImplementation(async (_method, input) => ({
		selection: input.selection,
		status: "ok",
	}));
	world.applyTitleGeneration.mockReset();
	world.showToast.mockReset();
	world.failures = [];
});

afterEach(() => {
	destroy?.();
	destroy = undefined;
});

describe("createTitleModelSelectionTarget pick", () => {
	it("shows the built-in default on the driver's default account", () => {
		const { target, saving } = mount();
		expect(saving).toBe(false);
		expect(target.pick).toEqual({
			account: "claude-main",
			driver: "claude",
			providerId: "claude",
			modelId: "opus",
			effort: "",
			contextWindow: null,
		});
		expect(target.accounts).toBe(world.instances);
		expect(target.activeModel).toBe(opus);
		expect(target.effortOptions).toEqual(["", "max", "high"]);
		expect(target.contextWindowOptions).toEqual([]);
		expect(target.loading).toBe(false);
		expect(target.pending).toEqual({
			model: false,
			effort: false,
			contextWindow: false,
		});
		expect(target.catalog).toEqual([
			{ provider: { id: "claude" }, models: [sonnet, opus] },
		]);
		target.selectContextWindow(null);
	});

	it("reads an unset effort as the model's cheapest combination", () => {
		world.stored = selectionOf({ _tag: "Id", id: "codex" }, "openai", "gpt-x");
		const { target } = mount();
		expect(target.pick).toMatchObject({
			account: "codex",
			driver: "codex",
			effort: "low",
		});
		expect(target.effortOptions).toEqual(["", "high", "low"]);
	});

	it("keeps a chosen effort, and offers none for a model without choices", () => {
		world.stored = selectionOf(
			{ _tag: "Id", id: "claude-main" },
			"claude",
			"claude-sonnet",
			"max",
		);
		const { target } = mount();
		expect(target.pick.effort).toBe("max");
		expect(target.effortOptions).toEqual([]);
	});

	it("has no active model without an account or a matching model", () => {
		world.stored = selectionOf(
			{ _tag: "DriverDefault", driver: "cursor" },
			"cursor",
			"auto",
		);
		const missing = mount();
		expect(missing.target.pick.account).toBeUndefined();
		expect(missing.target.pick.driver).toBeUndefined();
		expect(missing.target.activeModel).toBeUndefined();
		expect(missing.target.effortOptions).toEqual([]);
		expect(world.loadModelCatalog).not.toHaveBeenCalled();
		destroy?.();

		world.stored = selectionOf({ _tag: "Id", id: "codex" }, "openai", "gone");
		expect(mount().target.activeModel).toBeUndefined();
	});

	it("reads no catalog outside a project", () => {
		world.project = undefined;
		const { target, refreshCatalog } = mount();
		refreshCatalog();
		expect(world.loadModelCatalog).not.toHaveBeenCalled();
		expect(target.activeModel).toBeUndefined();
		expect(target.catalog).toEqual([]);
	});
});

describe("createTitleModelSelectionTarget catalog reads", () => {
	it("loads the account's catalog once and refreshes only after it settles", async () => {
		const first = deferred();
		world.loadModelCatalog.mockReturnValueOnce(first.promise);
		const { target, refreshCatalog } = mount();
		expect(world.loadModelCatalog).toHaveBeenCalledWith(
			"conduit",
			"claude-main",
		);
		expect(target.inventory).toEqual({ loading: true, error: null });

		refreshCatalog();
		expect(world.loadModelCatalog).toHaveBeenCalledTimes(1);

		first.resolve();
		await flush();
		expect(target.inventory.loading).toBe(false);

		refreshCatalog();
		expect(world.loadModelCatalog).toHaveBeenCalledTimes(2);
		await flush();
		expect(target.inventory).toEqual({ loading: false, error: null });
	});

	it("reports a failed read and retries it on the next load", async () => {
		const failed = deferred();
		world.loadModelCatalog.mockReturnValueOnce(failed.promise);
		const { target, refreshCatalog } = mount();
		failed.reject(new Error("offline"));
		await flush();
		expect(target.inventory).toEqual({
			loading: false,
			error: "Couldn't load models for this account.",
		});
		refreshCatalog();
		expect(world.loadModelCatalog).toHaveBeenCalledTimes(2);
		await flush();
		expect(target.inventory).toEqual({ loading: false, error: null });
	});

	for (const outcome of ["resolves", "rejects"] as const) {
		it(`ignores a superseded read that ${outcome} late`, async () => {
			const first = deferred();
			const second = deferred();
			world.loadModelCatalog
				.mockReturnValueOnce(first.promise)
				.mockReturnValueOnce(second.promise);
			const { target } = mount();
			target.selectAccount("codex");
			await flush();
			expect(world.loadModelCatalog).toHaveBeenLastCalledWith(
				"conduit",
				"codex",
			);
			if (outcome === "resolves") first.resolve();
			else first.reject(new Error("late"));
			await flush();
			expect(target.inventory).toEqual({ loading: true, error: null });
			second.resolve();
			await flush();
			expect(target.inventory).toEqual({ loading: false, error: null });
			expect(world.rpc.mock.calls[0]?.[1].selection).toEqual(
				selectionOf({ _tag: "Id", id: "codex" }, "openai", "gpt-x"),
			);
		});
	}
});

describe("createTitleModelSelectionTarget saves", () => {
	it("keeps a reachable effort when picking a model", async () => {
		world.stored = selectionOf(
			{ _tag: "Id", id: "claude-main" },
			"claude",
			"claude-sonnet",
			"max",
		);
		const setting = mount();
		const { selectModel } = setting.target;
		selectModel({ providerId: "claude", modelId: "opus" });
		expect(setting.saving).toBe(true);
		expect(setting.target.pending).toEqual({
			model: true,
			effort: true,
			contextWindow: true,
		});
		expect(setting.target.pick.modelId).toBe("opus");
		await flush();
		expect(world.rpc).toHaveBeenCalledWith("SetTitleGeneration", {
			projectSlug: "conduit",
			selection: selectionOf(
				{ _tag: "Id", id: "claude-main" },
				"claude",
				"opus",
				"max",
			),
		});
		expect(world.applyTitleGeneration).toHaveBeenCalledOnce();
		expect(setting.saving).toBe(false);
	});

	it("drops an effort the new model does not offer, and ignores unknown models", async () => {
		world.stored = selectionOf(
			{ _tag: "Id", id: "claude-main" },
			"claude",
			"opus",
			"max",
		);
		const { target } = mount();
		target.selectModel({ providerId: "claude", modelId: "missing" });
		target.selectModel({ providerId: "other", modelId: "claude-sonnet" });
		expect(world.rpc).not.toHaveBeenCalled();
		target.selectModel({ providerId: "claude", modelId: "claude-sonnet" });
		await flush();
		expect(world.rpc.mock.calls[0]?.[1].selection.effort).toBe("");
	});

	it("saves an effort, and does nothing without an account", async () => {
		const { selectEffort } = mount().target;
		selectEffort("high");
		await flush();
		expect(world.rpc.mock.calls[0]?.[1].selection).toEqual({
			account: { _tag: "DriverDefault", driver: "claude" },
			providerId: "claude",
			modelId: "opus",
			effort: "high",
		});
		destroy?.();

		world.instances = [];
		const orphan = mount();
		orphan.target.selectEffort("high");
		orphan.target.selectModel({ providerId: "claude", modelId: "opus" });
		expect(world.rpc).toHaveBeenCalledTimes(1);
	});

	it("resets to the built-in default, once at a time, only in a project", async () => {
		const setting = mount();
		setting.reset();
		setting.reset();
		await flush();
		expect(world.rpc).toHaveBeenCalledOnce();
		expect(world.rpc).toHaveBeenCalledWith("SetTitleGeneration", {
			projectSlug: "conduit",
			selection: null,
		});
		destroy?.();

		world.project = undefined;
		mount().reset();
		await flush();
		expect(world.rpc).toHaveBeenCalledOnce();
	});

	it("toasts a failed save and clears saving", async () => {
		world.rpc.mockRejectedValueOnce(new Error("nope"));
		const setting = mount();
		setting.target.selectEffort("high");
		await flush();
		expect(world.failures).toEqual([
			{
				message: "Failed to save title generation setting",
				error: new Error("nope"),
			},
		]);
		expect(setting.saving).toBe(false);
	});

	it("keeps the model when moving to an account that offers it", async () => {
		world.catalogs.set("claude-alt", [{ id: "claude", models: [sonnet] }]);
		world.stored = selectionOf(
			{ _tag: "Id", id: "claude-main" },
			"claude",
			"claude-sonnet",
		);
		// The panel passes selectAccount to OptionRow unbound.
		const { selectAccount } = mount().target;
		selectAccount("claude-alt");
		await flush();
		expect(world.loadModelCatalog).toHaveBeenCalledWith(
			"conduit",
			"claude-alt",
		);
		expect(world.rpc.mock.calls[0]?.[1].selection).toEqual(
			selectionOf({ _tag: "Id", id: "claude-alt" }, "claude", "claude-sonnet"),
		);
	});

	it("moves to opus, else the first model, and drops an effort it lacks", async () => {
		world.catalogs.set("claude-alt", [
			{ id: "claude", models: [sonnet, opus] },
		]);
		world.stored = selectionOf(
			{ _tag: "Id", id: "codex" },
			"openai",
			"gpt-x",
			"low",
		);
		const first = mount();
		first.target.selectAccount("claude-alt");
		await flush();
		expect(world.rpc.mock.calls[0]?.[1].selection).toEqual(
			selectionOf({ _tag: "Id", id: "claude-alt" }, "claude", "opus", ""),
		);
		destroy?.();

		world.stored = selectionOf(
			{ _tag: "Id", id: "claude-main" },
			"claude",
			"opus",
			"high",
		);
		const second = mount();
		second.target.selectAccount("codex");
		await flush();
		expect(world.rpc.mock.calls[1]?.[1].selection).toEqual(
			selectionOf({ _tag: "Id", id: "codex" }, "openai", "gpt-x", "high"),
		);
	});

	it("falls back to the account's first model without opus", async () => {
		world.catalogs.set("claude-alt", [{ id: "claude", models: [sonnet] }]);
		const { target } = mount();
		target.selectAccount("claude-alt");
		await flush();
		expect(world.rpc.mock.calls[0]?.[1].selection).toEqual(
			selectionOf({ _tag: "Id", id: "claude-alt" }, "claude", "claude-sonnet"),
		);
	});

	it("warns and keeps the setting when the new account has no models", async () => {
		world.catalogs.set("empty", []);
		const setting = mount();
		setting.target.selectAccount("empty");
		await flush();
		expect(world.rpc).not.toHaveBeenCalled();
		// Saving ends on the stored account, whose catalog read clears the error.
		expect(world.loadModelCatalog).toHaveBeenLastCalledWith(
			"conduit",
			"claude-main",
		);
		expect(setting.target.inventory.error).toBeNull();
		expect(world.showToast).toHaveBeenCalledWith(
			"No models available for this account.",
			{ variant: "warn" },
		);
		expect(setting.saving).toBe(false);
	});

	it("ignores an account it cannot resolve", () => {
		const { target } = mount();
		target.selectAccount("unknown");
		expect(world.rpc).not.toHaveBeenCalled();
	});
});
