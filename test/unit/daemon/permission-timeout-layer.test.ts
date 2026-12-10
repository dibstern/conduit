// Failure modes of PermissionTimeoutLive: a timed-out permission no turn was
// waiting on is not recorded, or an awaited one is recorded too (its turn
// records it); a project nothing serves stops the loop; the loop checks once
// and never again.

import { describe, it } from "@effect/vitest";
import { Context, Effect, HashMap, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { PermissionTimeoutLive } from "../../../src/lib/domain/daemon/Layers/permission-timeout-layer.js";
import {
	ProjectRegistryTag,
	type ProjectState,
} from "../../../src/lib/domain/daemon/Services/project-registry-service.js";
import {
	type ProviderAdapterProjectContext,
	ProviderAdapters,
} from "../../../src/lib/domain/daemon/Services/provider-adapters.js";
import { PendingInteractionServiceTag } from "../../../src/lib/domain/project-services/Services/pending-interaction-service.js";
import { LoggerTag } from "../../../src/lib/domain/project-services/Services/services.js";
import { ENV } from "../../../src/lib/env.js";
import type { Logger } from "../../../src/lib/logger.js";

const project = (slug: string): [string, ProjectState] => [
	slug,
	{ _tag: "Ready", project: { slug, title: slug, folders: [`/${slug}`] } },
];

describe("PermissionTimeoutLive", () => {
	it.effect(
		"records each served project's unawaited timed-out permissions, every interval",
		() =>
			Effect.gen(function* () {
				const warnings: string[] = [];
				const logger: Logger = {
					debug: () => {},
					verbose: () => {},
					info: () => {},
					warn: (...args) => {
						warnings.push(args.map(String).join(" "));
					},
					error: () => {},
					child: () => logger,
				};
				let takes = 0;
				const served = Context.make(PendingInteractionServiceTag, {
					takeTimedOutPermissions: () =>
						Effect.sync(() => {
							takes++;
							return [
								{ id: `p${takes}`, sessionId: "s1", awaited: false },
								{ id: `awaited${takes}`, sessionId: "s1", awaited: true },
							];
						}),
				} as unknown as Context.Service.Shape<
					typeof PendingInteractionServiceTag
				>).pipe(Context.add(LoggerTag, logger));
				const adapters = {
					projectContext: (projectId: string) =>
						projectId === "served"
							? Option.some(
									served as unknown as Context.Context<ProviderAdapterProjectContext>,
								)
							: Option.none(),
				} as unknown as Context.Service.Shape<typeof ProviderAdapters>;

				yield* Layer.build(
					PermissionTimeoutLive.pipe(
						Layer.provide(
							Layer.mergeAll(
								Layer.succeed(ProviderAdapters, adapters),
								Layer.effect(
									ProjectRegistryTag,
									Ref.make(
										HashMap.make(project("unserved"), project("served")),
									),
								),
							),
						),
					),
				);
				yield* TestClock.adjust("1 millis");
				expect(takes).toBe(1);
				expect(warnings).toEqual([
					"permission p1 resolution not recorded: no read model is wired to write it to",
				]);

				yield* TestClock.adjust(ENV.permissionTimeoutCheckMs);
				expect(takes).toBe(2);
				expect(warnings).toHaveLength(2);
				expect(warnings[1]).toContain("permission p2 ");
			}),
	);
});
