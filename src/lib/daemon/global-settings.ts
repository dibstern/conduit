// Load/save settings.jsonc in the config dir (DEFAULT_CONFIG_DIR).
// Separate from OpenCode's own config — conduit has its own settings file.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import type { ClaudeSettingsOverrides } from "../contracts/claude-settings.js";
import {
	type DefaultSessionMode,
	DefaultSessionModeSchema,
	type SessionMode,
	SessionModeSchema,
} from "../contracts/project-file.js";
import type { KnownProviderDriverKind } from "../contracts/provider-instance.js";
import { TerminalKeysSetting } from "../contracts/terminal-keys.js";
import {
	type TextGenerationSelection,
	TextGenerationSelectionSchema,
	type TextGenerationSetting,
} from "../contracts/text-generation.js";
import type { ModelOverride } from "../domain/project-services/Services/session-overrides-state.js";
import { DEFAULT_CONFIG_DIR } from "../env.js";
import {
	type SessionPermissionMode,
	SessionPermissionModeSchema,
} from "../shared-types.js";

export interface GlobalSettings {
	defaultModel?: string;
	titleGeneration?: TextGenerationSelection;
	summaryGeneration?: TextGenerationSelection;
	harnessDefaults?: Partial<
		Record<
			KnownProviderDriverKind,
			{ providerId: string; modelId: string; contextWindow: string }
		>
	>;
	defaultPermissionMode?: SessionPermissionMode;
	defaultSessionMode?: DefaultSessionMode;
	/** The mode the last composer-created session started in, read when the default is "last". */
	lastSessionMode?: SessionMode;
	terminalKeys?: TerminalKeysSetting;
	defaultVariants?: Record<string, string>;
	/** Model keys ("<providerId>/<modelId>") hidden from the model dropdown. */
	hiddenModels?: string[];
	/** Agent keys ("<scopeId>/<agentId>") hidden from the agent dropdown. */
	hiddenAgents?: string[];
	/** Global Claude SDK flag-layer overrides. */
	claudeSettings?: ClaudeSettingsOverrides;
}

const SETTINGS_FILE = "settings.jsonc";

function resolveDir(configDir?: string): string {
	return configDir ?? DEFAULT_CONFIG_DIR;
}

/** Strip single-line (//) and multi-line (/* *​/) comments from JSONC text. */
function stripComments(text: string): string {
	return text.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

const isSessionPermissionMode = Schema.is(SessionPermissionModeSchema);
const isDefaultSessionMode = Schema.is(DefaultSessionModeSchema);
const isSessionMode = Schema.is(SessionModeSchema);

const TEXT_SETTINGS = ["titleGeneration", "summaryGeneration"] as const;
const decodeSelection = Schema.decodeUnknownOption(
	TextGenerationSelectionSchema,
);

/** Copies every readable selection; null clears one. */
function mergeTextSelections(
	target: GlobalSettings,
	source: { readonly [setting in TextGenerationSetting]?: unknown },
): void {
	for (const setting of TEXT_SETTINGS) {
		if (source[setting] === null) delete target[setting];
		const decoded = decodeSelection(source[setting]);
		if (decoded._tag === "Some") target[setting] = decoded.value;
	}
}

/**
 * Load global settings from the config directory.
 * Returns empty object if file doesn't exist or is corrupt.
 */
export function loadGlobalSettings(configDir?: string): GlobalSettings {
	try {
		const dir = resolveDir(configDir);
		const raw = readFileSync(join(dir, SETTINGS_FILE), "utf-8");
		const settings = JSON.parse(stripComments(raw)) as GlobalSettings & {
			/** Retired with Project Groups (ADR-0011); dropped on the next save. */
			defaultGroupingMode?: unknown;
		};
		// The file is hand-editable. Drop unknown modes so consumers use their defaults.
		const {
			defaultPermissionMode,
			defaultSessionMode,
			lastSessionMode,
			defaultGroupingMode: _retired,
			terminalKeys,
			titleGeneration,
			summaryGeneration,
			...rest
		} = settings;
		const decodedTerminalKeys =
			Schema.decodeUnknownOption(TerminalKeysSetting)(terminalKeys);
		const loaded: GlobalSettings = {
			...rest,
			...(defaultPermissionMode !== undefined &&
				isSessionPermissionMode(defaultPermissionMode) && {
					defaultPermissionMode,
				}),
			...(defaultSessionMode !== undefined &&
				isDefaultSessionMode(defaultSessionMode) && { defaultSessionMode }),
			...(lastSessionMode !== undefined &&
				isSessionMode(lastSessionMode) && { lastSessionMode }),
			...(decodedTerminalKeys._tag === "Some" && {
				terminalKeys: decodedTerminalKeys.value,
			}),
		};
		mergeTextSelections(loaded, { titleGeneration, summaryGeneration });
		return loaded;
	} catch {
		return {};
	}
}

/**
 * Save global settings to the config directory.
 * Uses load-merge-save to preserve existing fields not present in the update.
 * Creates the directory if it doesn't exist. Uses atomic write (tmp + rename).
 */
export function saveGlobalSettings(
	settings: Omit<GlobalSettings, TextGenerationSetting> & {
		[setting in TextGenerationSetting]?: TextGenerationSelection | null;
	},
	configDir?: string,
): void {
	const dir = resolveDir(configDir);
	mkdirSync(dir, { recursive: true });

	// Load-merge-save: preserve existing fields not present in the new settings
	const existing = loadGlobalSettings(configDir);
	const merged: GlobalSettings = { ...existing };

	if (settings.defaultModel !== undefined) {
		merged.defaultModel = settings.defaultModel;
	}
	mergeTextSelections(merged, settings);
	if (settings.harnessDefaults) {
		merged.harnessDefaults = {
			...existing.harnessDefaults,
			...settings.harnessDefaults,
		};
	}
	if (settings.defaultPermissionMode !== undefined) {
		merged.defaultPermissionMode = settings.defaultPermissionMode;
	}
	if (settings.defaultSessionMode !== undefined) {
		merged.defaultSessionMode = settings.defaultSessionMode;
	}
	if (settings.lastSessionMode !== undefined) {
		merged.lastSessionMode = settings.lastSessionMode;
	}
	if (settings.terminalKeys !== undefined) {
		merged.terminalKeys = settings.terminalKeys;
	}

	// Merge defaultVariants map (shallow merge of entries)
	if (settings.defaultVariants) {
		merged.defaultVariants = {
			...existing.defaultVariants,
			...settings.defaultVariants,
		};
	}

	// Hidden lists use replace semantics: a provided array wins wholesale,
	// including an empty array (which clears the list).
	if (settings.hiddenModels !== undefined) {
		merged.hiddenModels = [...settings.hiddenModels];
	}
	if (settings.hiddenAgents !== undefined) {
		merged.hiddenAgents = [...settings.hiddenAgents];
	}

	// Claude settings use replace semantics so removing a key unpins it.
	if (settings.claudeSettings !== undefined) {
		merged.claudeSettings = { ...settings.claudeSettings };
	}

	const tmpPath = join(dir, `.${SETTINGS_FILE}.tmp`);
	const finalPath = join(dir, SETTINGS_FILE);
	writeFileSync(tmpPath, JSON.stringify(merged, null, 2), "utf-8");
	renameSync(tmpPath, finalPath);
}

/**
 * Parse a "provider/model" string into a ModelOverride.
 * Returns undefined for empty or missing input.
 */
export function parseDefaultModel(
	value: string | undefined,
): ModelOverride | undefined {
	if (!value) return undefined;
	const slashIdx = value.indexOf("/");
	if (slashIdx <= 0) return undefined;
	return {
		providerID: value.slice(0, slashIdx),
		modelID: value.slice(slashIdx + 1),
	};
}
