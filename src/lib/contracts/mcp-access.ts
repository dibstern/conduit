import { Schema } from "effect";
import { SessionPermissionModeSchema } from "../shared-types.js";

/** read tokens may only look; drive tokens may also launch and steer sessions. */
export const McpTokenAccessSchema = Schema.Literals(["read", "drive"]);

/** The highest permission mode a token may use, ordered ask < acceptEdits < auto < full. */
export const McpTokenCeilingSchema = SessionPermissionModeSchema.pick([
	"ask",
	"acceptEdits",
	"auto",
	"full",
]);

/** Where a token's webhook POSTs: an http or https URL. */
export const McpWebhookUrlSchema = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((url) =>
			["http:", "https:"].includes(URL.parse(url)?.protocol ?? ""),
		),
	),
);

/**
 * An MCP token as the CLI sees it. Its secret, and its webhook signing secret,
 * are shown once, at creation.
 */
export const McpTokenSchema = Schema.Struct({
	name: Schema.NonEmptyString,
	access: McpTokenAccessSchema,
	ceiling: McpTokenCeilingSchema,
	createdAt: Schema.Number,
	lastUsedAt: Schema.optional(Schema.Number),
	webhookUrl: Schema.optional(McpWebhookUrlSchema),
});
export type McpToken = typeof McpTokenSchema.Type;
