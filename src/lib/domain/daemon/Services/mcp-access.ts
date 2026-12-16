import {
	createHash,
	randomBytes,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import {
	chmod,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
	Clock,
	Context,
	Data,
	Effect,
	Layer,
	Option,
	Ref,
	Schema,
	Semaphore,
} from "effect";
import {
	type McpToken,
	McpTokenSchema,
} from "../../../contracts/mcp-access.js";
import { DaemonStateTag } from "./daemon-state.js";

export class McpAccessError extends Data.TaggedError("McpAccessError")<{
	readonly message: string;
}> {}

export interface McpAccessService {
	/** Mints a token and returns its secret, which is never stored. */
	readonly create: (
		token: Pick<McpToken, "name" | "access" | "ceiling">,
	) => Effect.Effect<string, McpAccessError>;
	readonly list: Effect.Effect<readonly McpToken[]>;
	readonly revoke: (name: string) => Effect.Effect<void, McpAccessError>;
	/** The live token a bearer secret names, stamped as used; none for an unknown or revoked one. */
	readonly authenticate: (
		secret: string,
	) => Effect.Effect<Option.Option<McpToken>>;
}

/** The single owner of MCP tokens: it alone reads and writes the token file. */
export class McpAccess extends Context.Service<McpAccess, McpAccessService>()(
	"McpAccess",
) {}

const StoredTokenSchema = Schema.Struct({
	...McpTokenSchema.fields,
	/** SHA-256 of the secret, hex. */
	hash: Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
});
type StoredToken = typeof StoredTokenSchema.Type;
const TokenFileSchema = Schema.fromJsonString(
	Schema.Struct({ tokens: Schema.Array(StoredTokenSchema) }),
);

const hashSecret = (secret: string) =>
	createHash("sha256").update(secret).digest();

const withoutHash = ({ hash: _hash, ...token }: StoredToken): McpToken => token;

export const makeMcpAccess = (configDir: string) =>
	Effect.gen(function* () {
		const directory = join(configDir, "credentials");
		const filename = join(directory, "mcp-tokens.json");
		const lock = yield* Semaphore.make(1);
		let tokens: readonly StoredToken[] = yield* Effect.tryPromise({
			try: async () => {
				let content: string;
				try {
					content = await readFile(filename, "utf8");
				} catch (error) {
					if (
						error instanceof Error &&
						"code" in error &&
						error.code === "ENOENT"
					)
						return [];
					throw error;
				}
				await chmod(directory, 0o700);
				await chmod(filename, 0o600);
				return Schema.decodeUnknownSync(TokenFileSchema)(content).tokens;
			},
			catch: () => new McpAccessError({ message: "Could not load MCP tokens" }),
		});
		// Uninterruptible so an interrupted caller cannot release the lock while
		// its write is still in flight and later overwrite a newer save.
		const save = (next: readonly StoredToken[]) =>
			Effect.suspend(() => {
				const temporary = join(directory, `.mcp-tokens.tmp.${randomUUID()}`);
				return Effect.tryPromise({
					try: async () => {
						await mkdir(directory, { recursive: true, mode: 0o700 });
						await chmod(directory, 0o700);
						await writeFile(
							temporary,
							Schema.encodeSync(TokenFileSchema)({ tokens: next }),
							{ encoding: "utf8", mode: 0o600, flag: "wx" },
						);
						await rename(temporary, filename);
						tokens = next;
					},
					catch: () =>
						new McpAccessError({ message: "Could not save MCP tokens" }),
				}).pipe(
					Effect.ensuring(
						Effect.tryPromise(() => rm(temporary, { force: true })).pipe(
							Effect.ignore,
						),
					),
					Effect.uninterruptible,
				);
			});
		return McpAccess.of({
			create: (token) =>
				lock.withPermits(1)(
					Effect.gen(function* () {
						if (tokens.some(({ name }) => name === token.name))
							return yield* new McpAccessError({
								message: `An MCP token named "${token.name}" already exists`,
							});
						const secret = randomBytes(32).toString("base64url");
						yield* save([
							...tokens,
							{
								...token,
								hash: hashSecret(secret).toString("hex"),
								createdAt: yield* Clock.currentTimeMillis,
							},
						]);
						return secret;
					}),
				),
			list: Effect.sync(() => tokens.map(withoutHash)),
			revoke: (name) =>
				lock.withPermits(1)(
					Effect.suspend(() =>
						tokens.some((token) => token.name === name)
							? save(tokens.filter((token) => token.name !== name))
							: new McpAccessError({ message: `No MCP token named "${name}"` }),
					),
				),
			authenticate: (secret) =>
				lock.withPermits(1)(
					Effect.gen(function* () {
						const digest = hashSecret(secret);
						const match = tokens.find((token) =>
							timingSafeEqual(Buffer.from(token.hash, "hex"), digest),
						);
						if (!match) return Option.none();
						const used = {
							...match,
							lastUsedAt: yield* Clock.currentTimeMillis,
						};
						yield* save(
							tokens.map((token) => (token === match ? used : token)),
						).pipe(
							Effect.catch((error) =>
								Effect.logWarning("Could not record MCP token use", error),
							),
						);
						return Option.some(withoutHash(used));
					}),
				),
		});
	});

export const McpAccessLive = Layer.effect(
	McpAccess,
	Effect.gen(function* () {
		const { configDir } = yield* Ref.get(yield* DaemonStateTag);
		return yield* makeMcpAccess(configDir);
	}),
);
