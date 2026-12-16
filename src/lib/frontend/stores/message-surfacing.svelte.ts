import {
	type CategorySet,
	DEFAULT_CATEGORY_SET,
} from "../../contracts/category-set.js";
import {
	DEFAULT_MESSAGE_SURFACING_SETTINGS,
	sessionJevEnabled as jevEnabledFor,
	type MessageSurfacingPatch,
	type MessageSurfacingStatus,
} from "../../contracts/message-surfacing.js";
import { rpc } from "../transport/ws-rpc-client.js";
import type { SurfaceLevel } from "../utils/surface-turn.js";
import { loadSurfacingFeedback } from "./surfacing-feedback.svelte.js";

const STORAGE_KEY = "surfacing-level-by-session";
const LIMIT = 100;
let memory: Map<string, SurfaceLevel> | undefined;
const validLevel = (value: unknown): value is SurfaceLevel =>
	value === "final" ||
	value === "key" ||
	value === "balanced" ||
	value === "all";

function overrides(): Map<string, SurfaceLevel> {
	if (memory) return memory;
	memory = new Map();
	try {
		const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
		if (raw && typeof raw === "object" && !Array.isArray(raw)) {
			for (const [id, level] of Object.entries(raw))
				if (validLevel(level)) memory.set(id, level);
		}
		while (memory.size > LIMIT) memory.delete(memory.keys().next().value ?? "");
	} catch {
		/* Storage is optional. */
	}
	return memory;
}

const state = $state<{
	status: MessageSurfacingStatus;
	categorySet: CategorySet;
	revision: number;
}>({
	status: {
		...DEFAULT_MESSAGE_SURFACING_SETTINGS,
		// Summaries stay off until the daemon says otherwise, like Jev.
		summariesEnabled: false,
		active: false,
		key: { source: "none", rejected: false },
	},
	categorySet: DEFAULT_CATEGORY_SET,
	revision: 0,
});
/** Read-only: every write goes through `showMessageSurfacing`. */
export const messageSurfacing: Readonly<typeof state> = state;

export const sessionJevEnabled = (
	session: Parameters<typeof jevEnabledFor>[0],
	status: MessageSurfacingStatus = messageSurfacing.status,
): boolean => jevEnabledFor(session, status);

// Each field has its own version, so a save drops only the read of the field
// it wrote and the other field still lands.
let statusVersion = 0;
let categorySetVersion = 0;
/** The one writer: whatever it shows is newer than any read still in flight. */
export function showMessageSurfacing(next: {
	status?: MessageSurfacingStatus;
	categorySet?: CategorySet;
}): void {
	if (next.status) {
		statusVersion++;
		state.status = next.status;
	}
	if (next.categorySet) {
		categorySetVersion++;
		state.categorySet = next.categorySet;
	}
}

/** Reconnects fail closed; a partial or stale response cannot enable the UI. */
export async function loadMessageSurfacing(): Promise<void> {
	const statusAt = ++statusVersion;
	const categorySetAt = ++categorySetVersion;
	try {
		const [status, categorySet] = await Promise.all([
			rpc("GetMessageSurfacing", {}),
			rpc("GetCategorySet", {}),
		]);
		const statusCurrent = statusAt === statusVersion;
		showMessageSurfacing({
			...(statusCurrent && { status }),
			...(categorySetAt === categorySetVersion && { categorySet }),
		});
		if (statusCurrent && status.key.source !== "none" && !status.key.rejected)
			void loadSurfacingFeedback();
	} catch {
		if (statusAt === statusVersion)
			showMessageSurfacing({
				status: {
					...state.status,
					active: false,
					summariesEnabled: false,
					key: { source: "none", rejected: false },
				},
			});
	}
}

export async function updateMessageSurfacing(
	patch: MessageSurfacingPatch,
): Promise<MessageSurfacingStatus> {
	const status = await rpc("UpdateMessageSurfacing", patch);
	showMessageSurfacing({ status });
	return status;
}

export async function replaceCategorySet(
	input: Parameters<typeof rpc<"ReplaceCategorySet">>[1],
): Promise<CategorySet> {
	const categorySet = await rpc("ReplaceCategorySet", input);
	showMessageSurfacing({ categorySet });
	return categorySet;
}

export function sessionSurfaceLevel(
	sessionId: string | undefined,
): SurfaceLevel | undefined {
	void state.revision;
	return sessionId ? overrides().get(sessionId) : undefined;
}

export function setSessionSurfaceLevel(
	sessionId: string,
	level: SurfaceLevel | null,
): void {
	const entries = overrides();
	entries.delete(sessionId);
	if (level !== null) entries.set(sessionId, level);
	while (entries.size > LIMIT)
		entries.delete(entries.keys().next().value ?? "");
	state.revision++;
	try {
		localStorage.setItem(
			STORAGE_KEY,
			JSON.stringify(Object.fromEntries(entries)),
		);
	} catch {
		/* Retain the in-memory choice. */
	}
}

/** An access refreshes recency, like the files-pane memory. */
export function touchSurfaceSession(sessionId: string): void {
	const level = overrides().get(sessionId);
	if (level !== undefined) setSessionSurfaceLevel(sessionId, level);
}

export async function makeSurfaceDefault(
	sessionId: string,
	level: SurfaceLevel,
): Promise<void> {
	await updateMessageSurfacing({ defaultLevel: level });
	setSessionSurfaceLevel(sessionId, null);
}
