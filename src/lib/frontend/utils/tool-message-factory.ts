// Single factory for constructing ToolMessage objects.
// Used by history-logic.ts for projected transcript parts.

import type { ToolFileChange } from "../../contracts/stored-event.js";
import type { ToolPresentation } from "../../contracts/tool-wire.js";
import type { ToolMessage, ToolPreview } from "../types.js";

/** Initialization data for creating a ToolMessage. */
export interface ToolMessageInit {
	uuid: string;
	id: string;
	name: string;
	status: ToolMessage["status"];
	endedBy?: NonNullable<ToolMessage["endedBy"]>;
	background?: true;
	fileChanges?: readonly ToolFileChange[];
	presentation?: ToolPresentation;
	result?: string;
	input?: unknown;
	metadata?: Record<string, unknown>;
	messageId?: string;
	preview?: ToolPreview;
	createdAt?: number;
	endedAt?: number;
	progressAt?: number;
	latestStep?: ToolMessage;
}

/** Optional fields, in the order they appear on the message. */
const OPTIONAL_FIELDS = [
	"endedBy",
	"background",
	"fileChanges",
	"presentation",
	"result",
	"input",
	"metadata",
	"messageId",
	"preview",
	"createdAt",
	"endedAt",
	"progressAt",
	"latestStep",
] as const satisfies readonly (keyof ToolMessageInit)[];

function definedFields<T extends object, K extends keyof T>(
	source: T,
	keys: readonly K[],
): Partial<Pick<T, K>> {
	const fields: Partial<Pick<T, K>> = {};
	for (const key of keys)
		if (source[key] !== undefined) fields[key] = source[key];
	return fields;
}

/**
 * Create a ToolMessage from initialization data.
 *
 * Optional fields are only included when their values are defined,
 * keeping the object shape clean (no `undefined` property values).
 */
export function createToolMessage(init: ToolMessageInit): ToolMessage {
	return {
		type: "tool",
		uuid: init.uuid,
		id: init.id,
		name: init.name,
		status: init.status,
		...definedFields(init, OPTIONAL_FIELDS),
	};
}
