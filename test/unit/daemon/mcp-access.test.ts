import { createHmac } from "node:crypto";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect, Exit, Option } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect } from "vitest";
import {
	CreateMcpToken,
	ListMcpTokens,
	RevokeMcpToken,
} from "../../../src/lib/contracts/ws-rpc.js";
import { DaemonWsRpcHandlersTag } from "../../../src/lib/domain/daemon/Layers/daemon-ws-rpc-layer.js";
import { makeMcpAccess } from "../../../src/lib/domain/daemon/Services/mcp-access.js";
import { RpcCaller } from "../../../src/lib/server/ws-rpc.js";
import { makeDaemonRpcTestLayer } from "../../helpers/daemon-rpc.js";

// Failure modes: an unknown or revoked token is accepted (spec 5); the raw
// secret reaches disk; the token file is readable by others; a duplicate name
// replaces a live token; revoking an unknown name reports success; tokens or
// lastUsedAt are lost across a restart; a corrupt file loads as "no tokens";
// a browser, rather than the CLI socket, manages tokens; a webhook secret is
// listed, or lost across a restart.
const directories: string[] = [];
const directory = () => {
	const dir = mkdtempSync("/tmp/mcp-access-");
	directories.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const tokenFile = (dir: string) => join(dir, "credentials", "mcp-tokens.json");
const bot = { name: "bot", access: "drive", ceiling: "auto" } as const;

describe("MCP Access", () => {
	it.effect("authenticates only a live token's secret", () =>
		Effect.gen(function* () {
			const access = yield* makeMcpAccess(directory());
			const { token: secret } = yield* access.create(bot);
			expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

			yield* TestClock.adjust("1 second");
			const known = yield* access.authenticate(secret);
			expect(Option.getOrThrow(known)).toMatchObject({
				...bot,
				createdAt: 0,
				lastUsedAt: 1000,
			});
			expect(Option.isNone(yield* access.authenticate(`${secret}x`))).toBe(
				true,
			);
			expect(Option.isNone(yield* access.authenticate(""))).toBe(true);

			yield* access.revoke("bot");
			expect(Option.isNone(yield* access.authenticate(secret))).toBe(true);
			expect(yield* access.list).toEqual([]);
		}),
	);

	it.effect("stores only a hash, owner-only, and reloads after restart", () =>
		Effect.gen(function* () {
			const dir = directory();
			const access = yield* makeMcpAccess(dir);
			const { token: secret } = yield* access.create(bot);
			yield* TestClock.adjust("1 second");
			yield* access.authenticate(secret);

			const stored = readFileSync(tokenFile(dir), "utf8");
			expect(stored).not.toContain(secret);
			expect(statSync(tokenFile(dir)).mode & 0o777).toBe(0o600);
			expect(statSync(join(dir, "credentials")).mode & 0o777).toBe(0o700);

			const restarted = yield* makeMcpAccess(dir);
			expect(yield* restarted.list).toEqual([
				{ ...bot, createdAt: 0, lastUsedAt: 1000 },
			]);
			expect(Option.isSome(yield* restarted.authenticate(secret))).toBe(true);
		}),
	);

	it.effect(
		"lists a webhook's URL but never its secret, and signs with it after a restart",
		() =>
			Effect.gen(function* () {
				const dir = directory();
				const webhookUrl = "https://bot.example.com/hook";
				const { webhookSecret } = yield* (yield* makeMcpAccess(dir)).create({
					...bot,
					webhookUrl,
				});
				expect(webhookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
				const restarted = yield* makeMcpAccess(dir);
				expect(yield* restarted.list).toEqual([
					{ ...bot, webhookUrl, createdAt: 0 },
				]);
				const signed = yield* restarted.signWebhook(
					{ name: "bot", createdAt: 0 },
					"{}",
				);
				expect(Option.getOrThrow(signed)).toEqual({
					url: webhookUrl,
					signature: `sha256=${createHmac("sha256", webhookSecret ?? "")
						.update("{}")
						.digest("hex")}`,
				});
				// A token without a webhook, or a same-named one minted later, signs nothing.
				yield* restarted.revoke("bot");
				yield* restarted.create(bot);
				expect(
					Option.isNone(
						yield* restarted.signWebhook({ name: "bot", createdAt: 0 }, "{}"),
					),
				).toBe(true);
			}),
	);

	it.effect("refuses a duplicate name and an unknown revoke", () =>
		Effect.gen(function* () {
			const access = yield* makeMcpAccess(directory());
			const { token: secret } = yield* access.create(bot);
			const duplicate = yield* Effect.exit(
				access.create({ ...bot, access: "read" }),
			);
			expect(Exit.isFailure(duplicate)).toBe(true);
			expect(Option.getOrThrow(yield* access.authenticate(secret)).access).toBe(
				"drive",
			);

			const unknown = yield* Effect.exit(access.revoke("nobody"));
			expect(Exit.isFailure(unknown)).toBe(true);
			expect((yield* access.list).map((token) => token.name)).toEqual(["bot"]);
		}),
	);

	it.effect("fails to load a corrupt token file", () =>
		Effect.gen(function* () {
			const dir = directory();
			yield* (yield* makeMcpAccess(dir)).create(bot);
			writeFileSync(tokenFile(dir), "{not json");
			const loaded = yield* Effect.exit(makeMcpAccess(dir));
			expect(Exit.isFailure(loaded)).toBe(true);
		}),
	);

	it.effect("manages tokens only from the CLI socket", () =>
		Effect.gen(function* () {
			const handlers = yield* DaemonWsRpcHandlersTag;
			const cli = Effect.provideService(RpcCaller, { kind: "cli" });
			const browser = Effect.provideService(RpcCaller, {
				kind: "browser",
				ip: "127.0.0.1",
			});
			const create = handlers.CreateMcpToken(
				CreateMcpToken.payloadSchema.make(bot),
			);
			const list = handlers.ListMcpTokens(ListMcpTokens.payloadSchema.make({}));
			const revoke = handlers.RevokeMcpToken(
				RevokeMcpToken.payloadSchema.make({ name: "bot" }),
			);
			const calls: ReadonlyArray<Effect.Effect<unknown, unknown, RpcCaller>> = [
				create,
				list,
				revoke,
			];
			for (const call of calls)
				expect(Exit.isFailure(yield* Effect.exit(browser(call)))).toBe(true);

			const { token } = yield* cli(create);
			expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
			const { tokens } = yield* cli(list);
			expect(tokens).toEqual([{ ...bot, createdAt: 0 }]);
			expect(JSON.stringify(tokens)).not.toContain(token);
			yield* cli(revoke);
			expect(yield* cli(list)).toEqual({ tokens: [] });
		}).pipe(
			Effect.provide(
				makeDaemonRpcTestLayer([], undefined, { configDir: directory() }),
			),
		),
	);
});
