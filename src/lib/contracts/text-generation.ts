import { Schema } from "effect";
import { AccountRefSchema } from "./account.js";

export const TextGenerationSelectionSchema = Schema.Struct({
	account: AccountRefSchema,
	providerId: Schema.String,
	modelId: Schema.String,
	effort: Schema.String,
});
export type TextGenerationSelection = typeof TextGenerationSelectionSchema.Type;

export const TextGenerationStateSchema = Schema.Struct({
	selection: Schema.NullOr(TextGenerationSelectionSchema),
	status: Schema.Literals(["ok", "missing", "invalid", "unverified"]),
	problem: Schema.optional(Schema.String),
});
export type TextGenerationState = typeof TextGenerationStateSchema.Type;

/** What each background text setting uses until the user picks something else.
 *  The keys name the setting in settings.jsonc and in the settings stream. */
export const BUILTIN_TEXT_GENERATION = {
	titleGeneration: {
		account: { _tag: "DriverDefault", driver: "claude" },
		providerId: "claude",
		modelId: "opus",
		effort: "",
	},
	/** Turn summaries, Ask explanations and goal summaries. */
	summaryGeneration: {
		account: { _tag: "DriverDefault", driver: "claude" },
		providerId: "claude",
		modelId: "sonnet",
		effort: "",
	},
} as const satisfies Record<string, TextGenerationSelection>;
export type TextGenerationSetting = keyof typeof BUILTIN_TEXT_GENERATION;
