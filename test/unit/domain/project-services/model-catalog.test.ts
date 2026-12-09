// The model catalog, through publishDiscoveredModels and loadModelCatalog. How it could fail:
// 1. a discovered catalog is published under the wrong provider name, or out of name order;
// 2. a model's variants, parameters, limit, context-window or routing options are dropped, or
//    empty ones are published, or an option gains or loses isDefault;
// 3. an empty catalog publishes a provider with no models instead of none;
// 4. publishing without project settings fails instead of doing nothing;
// 5. an account of another driver is asked for the harness's catalog;
// 6. a failed discovery keeps the stale catalog, throws, or does not warn;
// 7. without an OpenCode model service the load fails; a failed OpenCode list is swallowed or
//    not warned about; listed models lose their provider, or keep an empty name.
import { describe, it } from "@effect/vitest";
import { Cause, Effect, Layer, Ref } from "effect";
import { expect } from "vitest";
import { AccountIdSchema } from "../../../../src/lib/contracts/provider-instance.js";
import { AccountDirectory } from "../../../../src/lib/domain/daemon/Services/account-directory.js";
import {
	loadModelCatalog,
	publishDiscoveredModels,
} from "../../../../src/lib/domain/project-services/Services/model-catalog.js";
import {
	ProjectSettingsLive,
	ProjectSettingsTag,
} from "../../../../src/lib/domain/project-services/Services/project-settings.js";
import {
	LoggerTag,
	OpenCodeModelServiceTag,
	OrchestrationEngineTag,
} from "../../../../src/lib/domain/project-services/Services/services.js";
import type { ModelInfo } from "../../../../src/lib/provider/types.js";
import {
	makeMockAccountDirectory,
	makeMockLogger,
} from "../../../helpers/mock-factories.js";
import { withDispatchEffect } from "../../../helpers/orchestration-engine-test-double.js";

const published = (accountId: string) =>
	Effect.gen(function* () {
		const facts = yield* Ref.get((yield* ProjectSettingsTag).live);
		return facts[`providerModels:${accountId}`]?.providers;
	});

const model = (id: string, name: string, extra: Partial<ModelInfo> = {}) => ({
	id,
	name,
	providerId: "",
	...extra,
});

describe("publishDiscoveredModels", () => {
	it.effect(
		"publishes one provider named for its driver, models sorted by name",
		() =>
			Effect.gen(function* () {
				yield* publishDiscoveredModels(
					[model("b", "beta"), model("a", "Alpha"), model("c", "alpha 2")],
					{ id: AccountIdSchema.make("c1"), driver: "cursor" },
				);
				yield* publishDiscoveredModels([model("x", "X")], {
					id: AccountIdSchema.make("x1"),
					driver: "codex",
				});
				expect(yield* published("c1")).toEqual([
					{
						id: "cursor",
						name: "Cursor",
						configured: true,
						models: [
							{ id: "a", name: "Alpha", provider: "cursor" },
							{ id: "c", name: "alpha 2", provider: "cursor" },
							{ id: "b", name: "beta", provider: "cursor" },
						],
					},
				]);
				expect((yield* published("x1"))?.[0]?.name).toBe("codex");
			}).pipe(Effect.provide(ProjectSettingsLive)),
	);

	it.effect("copies each model's choices and drops empty ones", () =>
		Effect.gen(function* () {
			const parameters = {
				rows: [
					{
						id: "effort",
						label: "Effort",
						values: [{ value: "high", label: "High" }],
					},
				],
				combinations: [
					{ variant: "high", values: { effort: "high" }, isDefault: true },
				],
			};
			yield* publishDiscoveredModels(
				[
					model("full", "Full", {
						parameters,
						limit: { context: 200, output: 10 },
						contextWindowOptions: [
							{ value: "1m", label: "1M", isDefault: true },
							{ value: "200k", label: "200K" },
						],
						routingOptions: [{ value: "us", label: "US", isDefault: false }],
					}),
					model("variants", "Variants", { variants: { low: {}, max: {} } }),
					model("empty", "Empty", {
						variants: {},
						contextWindowOptions: [],
						routingOptions: [],
					}),
				],
				{ id: AccountIdSchema.make("claude"), driver: "claude" },
			);
			const [provider] = (yield* published("claude")) ?? [];
			expect(provider?.name).toBe("Anthropic - claude");
			expect(provider?.models).toEqual([
				{ id: "empty", name: "Empty", provider: "claude" },
				{
					id: "full",
					name: "Full",
					provider: "claude",
					variants: ["high"],
					parameters,
					limit: { context: 200, output: 10 },
					contextWindowOptions: [
						{ value: "1m", label: "1M", isDefault: true },
						{ value: "200k", label: "200K" },
					],
					routingOptions: [{ value: "us", label: "US", isDefault: false }],
				},
				{
					id: "variants",
					name: "Variants",
					provider: "claude",
					variants: ["low", "max"],
				},
			]);
		}).pipe(Effect.provide(ProjectSettingsLive)),
	);

	it.effect("publishes no providers for an empty catalog", () =>
		Effect.gen(function* () {
			yield* publishDiscoveredModels([], {
				id: AccountIdSchema.make("claude"),
				driver: "claude",
			});
			expect(yield* published("claude")).toEqual([]);
		}).pipe(Effect.provide(ProjectSettingsLive)),
	);

	it.effect("does nothing without project settings", () =>
		publishDiscoveredModels([model("a", "A")], {
			id: AccountIdSchema.make("claude"),
			driver: "claude",
		}),
	);
});

describe("loadModelCatalog", () => {
	const dispatches: unknown[] = [];
	const discovery = (
		answer: Effect.Effect<{ models: readonly ModelInfo[] }, Error>,
	) =>
		Layer.succeed(OrchestrationEngineTag)(
			withDispatchEffect({
				dispatchEffect: (command: unknown) => {
					dispatches.push(command);
					return answer;
				},
			}),
		);
	const base = (logger = makeMockLogger()) =>
		Layer.mergeAll(
			Layer.succeed(AccountDirectory)(makeMockAccountDirectory()),
			Layer.succeed(LoggerTag)(logger),
			ProjectSettingsLive,
		);
	const openCode = (logger = makeMockLogger()) =>
		Layer.merge(
			base(logger),
			discovery(Effect.die("OpenCode never discovers")),
		);

	it.effect("returns nothing for an account of another driver", () =>
		Effect.gen(function* () {
			dispatches.length = 0;
			expect(yield* loadModelCatalog("opencode", "claude")).toEqual([]);
			expect(dispatches).toEqual([]);
		}).pipe(
			Effect.provide(
				Layer.merge(base(), discovery(Effect.succeed({ models: [] }))),
			),
		),
	);

	it.effect("discovers the default account's catalog and publishes it", () =>
		Effect.gen(function* () {
			dispatches.length = 0;
			const models = [model("opus", "Opus")];
			expect(yield* loadModelCatalog("claude")).toEqual(models);
			expect(dispatches).toMatchObject([
				{ type: "discover", providerId: "claude", account: { id: "claude" } },
			]);
			expect((yield* published("claude"))?.[0]?.models).toEqual([
				{ id: "opus", name: "Opus", provider: "claude" },
			]);
		}).pipe(
			Effect.provide(
				Layer.merge(
					base(),
					discovery(Effect.succeed({ models: [model("opus", "Opus")] })),
				),
			),
		),
	);

	it.effect("a failed discovery clears the catalog and warns", () => {
		const logger = makeMockLogger();
		return Effect.gen(function* () {
			yield* publishDiscoveredModels([model("old", "Old")], {
				id: AccountIdSchema.make("claude"),
				driver: "claude",
			});
			expect(yield* loadModelCatalog("claude", "claude")).toEqual([]);
			expect(yield* published("claude")).toEqual([]);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining("Failed to fetch claude model catalog: down"),
			);
		}).pipe(
			Effect.provide(
				Layer.merge(base(logger), discovery(Effect.fail(new Error("down")))),
			),
		);
	});

	it.effect("returns nothing without an OpenCode model service", () =>
		Effect.gen(function* () {
			expect(yield* loadModelCatalog("opencode")).toEqual([]);
		}).pipe(Effect.provide(openCode())),
	);

	it.effect(
		"lists OpenCode models under their provider for the account",
		() => {
			const asked: unknown[] = [];
			return Effect.gen(function* () {
				expect(
					yield* loadModelCatalog("opencode", undefined, {
						startIfStopped: true,
					}),
				).toEqual([
					{ id: "gpt", name: "gpt", providerId: "openai" },
					{ id: "n", name: "N", providerId: "Named" },
					{ id: "u", name: "U", providerId: "" },
				]);
				expect(asked).toEqual([
					{ startIfStopped: true, instanceId: "opencode" },
				]);
			}).pipe(
				Effect.provide(openCode()),
				Effect.provideService(OpenCodeModelServiceTag, {
					listProviders: (options) => {
						asked.push(options);
						return Effect.succeed({
							connected: [],
							defaults: {},
							providers: [
								{
									id: "openai",
									name: "OpenAI",
									models: [{ id: "gpt", name: "" }],
								},
								{ id: "", name: "Named", models: [{ id: "n", name: "N" }] },
								{ id: "", name: "", models: [{ id: "u", name: "U" }] },
								{ id: "none", name: "None" },
							],
						});
					},
					cachedProviders: () => Effect.succeedNone,
					persistDefaultModel: () => Effect.void,
				}),
			);
		},
	);

	it.effect("a failed OpenCode list warns and fails with its error", () => {
		const logger = makeMockLogger();
		const failure = new Cause.UnknownError(
			new Error("timed out"),
			"list failed",
		);
		return Effect.gen(function* () {
			const result = yield* Effect.result(loadModelCatalog("opencode"));
			expect(result).toMatchObject({ _tag: "Failure", failure });
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining("Failed to fetch OpenCode model catalog:"),
			);
		}).pipe(
			Effect.provide(openCode(logger)),
			Effect.provideService(OpenCodeModelServiceTag, {
				listProviders: () => Effect.fail(failure),
				cachedProviders: () => Effect.succeedNone,
				persistDefaultModel: () => Effect.void,
			}),
		);
	});
});
