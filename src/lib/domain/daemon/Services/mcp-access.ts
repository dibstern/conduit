import {
	createHash,
	createHmac,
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
	/**
	 * Mints a token and returns its secret, which is never stored, and, when it
	 * has a webhook, the webhook's signing secret, which is.
	 */
	readonly create: (
		token: Pick<McpToken, "name" | "access" | "ceiling" | "webhookUrl">,
	) => Effect.Effect<
		{ readonly token: string; readonly webhookSecret?: string | undefined },
		McpAccessError
	>;
	readonly list: Effect.Effect<readonly McpToken[]>;
	readonly revoke: (name: string) => Effect.Effect<void, McpAccessError>;
	/** The live token a bearer secret names, stamped as used; none for an unknown or revoked one. */
	readonly authenticate: (
		secret: string,
	) => Effect.Effect<Option.Option<McpToken>>;
	/**
	 * Where to POST a webhook body for the token minted at `createdAt`, and the
	 * body's `X-Conduit-Signature`: none once that token is revoked. The signing
	 * secret never leaves this service.
	 */
	readonly signWebhook: (
		token: Pick<McpToken, "name" | "createdAt">,
		body: string,
	) => Effect.Effect<
		Option.Option<{ readonly url: string; readonly signature: string }>
	>;
}

/** The single owner of MCP tokens: it alone reads and writes the token file. */
export class McpAccess extends Context.Service<McpAccess, McpAccessService>()(
	"McpAccess",
) {}

const StoredTokenSchema = Schema.Struct({
	...McpTokenSchema.fields,
	/** SHA-256 of the secret, hex. */
	hash: Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
	/** Signs webhook bodies; set with webhookUrl. */
	webhookSecret: Schema.optional(Schema.String),
});
type StoredToken = typeof StoredTokenSchema.Type;
const TokenFileSchema = Schema.fromJsonString(
	Schema.Struct({ tokens: Schema.Array(StoredTokenSchema) }),
);

const hashSecret = (secret: string) =>
	createHash("sha256").update(secret).digest();

const newSecret = () => randomBytes(32).toString("base64url");

const withoutSecrets = ({
	hash: _hash,
	webhookSecret: _webhookSecret,
	...token
}: StoredToken): McpToken => token;

const signWebhook = (
	tokens: readonly StoredToken[],
	{ name, createdAt }: Pick<McpToken, "name" | "createdAt">,
	body: string,
) => {
	const { webhookUrl, webhookSecret } =
		tokens.find(
			(token) => token.name === name && token.createdAt === createdAt,
		) ?? {};
	return webhookUrl === undefined || webhookSecret === undefined
		? Option.none()
		: Option.some({
				url: webhookUrl,
				signature: `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`,
			});
};

/** The saved tokens, none before the first save; tightens the file's permissions. */
const readTokens = (directory: string, filename: string) =>
	Effect.tryPromise({
		try: async (): Promise<readonly StoredToken[]> => {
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

export const makeMcpAccess = (configDir: string) =>
	Effect.gen(function* () {
		const directory = join(configDir, "credentials");
		const filename = join(directory, "mcp-tokens.json");
		const lock = yield* Semaphore.make(1);
		let tokens = yield* readTokens(directory, filename);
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
						const secret = newSecret();
						const webhookSecret =
							token.webhookUrl === undefined ? undefined : newSecret();
						yield* save([
							...tokens,
							{
								...token,
								hash: hashSecret(secret).toString("hex"),
								webhookSecret,
								createdAt: yield* Clock.currentTimeMillis,
							},
						]);
						return { token: secret, webhookSecret };
					}),
				),
			list: Effect.sync(() => tokens.map(withoutSecrets)),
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
						return Option.some(withoutSecrets(used));
					}),
				),
			signWebhook: (minted, body) =>
				Effect.sync(() => signWebhook(tokens, minted, body)),
		});
	});

export const McpAccessLive = Layer.effect(
	McpAccess,
	Effect.gen(function* () {
		const { configDir } = yield* Ref.get(yield* DaemonStateTag);
		return yield* makeMcpAccess(configDir);
	}),
);
