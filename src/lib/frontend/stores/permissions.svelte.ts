// Pending permission requests and user questions.

import { SvelteMap } from "svelte/reactivity";
import { type Approval, PermissionId } from "../../shared-types.js";
import {
	type Change,
	emptySubscription,
	reduce,
	type SubscriptionState,
} from "../transport/subscription-state.js";
import type { PermissionRequest, QuestionRequest } from "../types.js";
import {
	machines,
	ownedKeys,
	scopedId,
	sessionRef,
} from "./environment-session.svelte.js";
import { sessionState } from "./session.svelte.js";

// Every pending entry is a request reported by the approvals subscription
// (ni8.9), its only writer. The client half is the answers this page sent
// (sendAnswer). The answer in progress lives in the answering store
// (answering.svelte.ts) until it is submitted.

let approvals = $state.raw<SubscriptionState<Approval>>(emptySubscription());

export function approvalKey(id: string, sessionId: string | null) {
	const owner = sessionId ? sessionRef(sessionId) : undefined;
	return owner ? scopedId(owner, id) : id;
}
function allApprovals(): Approval[] {
	const rows = [...approvals.rows.values()];
	for (const machine of machines.values()) {
		const key = (id: string) => scopedId(machine.profile, id);
		for (const item of machine.approvals.rows.values()) {
			const common = {
				sessionId: key(item.sessionId),
				...(item.toolUseId ? { toolUseId: key(item.toolUseId) } : {}),
			};
			rows.push(
				item._tag === "permission"
					? {
							...item,
							...common,
							requestId: PermissionId.make(key(item.requestId)),
						}
					: { ...item, ...common, toolId: key(item.toolId) },
			);
		}
	}
	return rows;
}

const approvalId = (approval: Approval): string =>
	approval._tag === "permission" ? approval.requestId : approval.toolId;

const toPermission = (
	approval: Extract<Approval, { _tag: "permission" }>,
): PermissionRequest & { id: string } => ({
	id: approval.requestId,
	requestId: approval.requestId,
	sessionId: approval.sessionId,
	toolName: approval.toolName,
	toolInput: approval.toolInput,
	...(approval.toolUseId != null && { toolUseId: approval.toolUseId }),
	...(approval.always != null && { always: [...approval.always] }),
	...(approval.permissionSuggestions != null && {
		permissionSuggestions: [...approval.permissionSuggestions],
	}),
	...(approval.permissionTitle != null && {
		permissionTitle: approval.permissionTitle,
	}),
	...(approval.permissionDisplayName != null && {
		permissionDisplayName: approval.permissionDisplayName,
	}),
	...(approval.permissionDescription != null && {
		permissionDescription: approval.permissionDescription,
	}),
	...(approval.permissionReason != null && {
		permissionReason: approval.permissionReason,
	}),
});

const toQuestion = (
	approval: Extract<Approval, { _tag: "question" }>,
): QuestionRequest => ({
	toolId: approval.toolId,
	sessionId: approval.sessionId,
	...(approval.toolUseId != null && { toolUseId: approval.toolUseId }),
	...(approval.providerId != null && { providerId: approval.providerId }),
	...(approval.delivery != null && { delivery: approval.delivery }),
	questions: approval.questions.map((question) => ({
		question: question.question,
		header: question.header,
		multiSelect: question.multiSelect,
		...(question.custom != null && { custom: question.custom }),
		...(question.isOther != null && { isOther: question.isOther }),
		...(question.isSecret != null && { isSecret: question.isSecret }),
		options: question.options.map(({ label, description }) => ({
			label,
			...(description != null && { description }),
		})),
	})),
});

const rows = $derived(allApprovals());
let pendingPermissions = $derived(
	rows.flatMap((row) => (row._tag === "permission" ? [toPermission(row)] : [])),
);
let pendingQuestions = $derived(
	rows.flatMap((row) => (row._tag === "question" ? [toQuestion(row)] : [])),
);
export const permissionsState = {
	get pendingPermissions() {
		return pendingPermissions;
	},
	set pendingPermissions(value) {
		pendingPermissions = value;
	},
	get pendingQuestions() {
		return pendingQuestions;
	},
	set pendingQuestions(value) {
		pendingQuestions = value;
	},
};

/**
 * Fold one approvals envelope into the store. Returns the approvals that were
 * not pending before it, which are the ones worth a notification: a replayed
 * upsert or a reconnect snapshot re-reports what the user was already told.
 */
export function applyApprovalEnvelope(change: Change<Approval>): Approval[] {
	const before = approvals;
	const next = reduce(before, change, approvalId);
	if (next === before) return [];
	approvals = next;
	return [...next.rows].flatMap(([id, approval]) =>
		before.rows.has(id) ||
		(approval._tag === "question" && approval.delivery === "async")
			? []
			: [approval],
	);
}

/** The pending question correlated to a tool call by id, never by wording. */
export function pendingQuestionFor(
	id: string,
	sessionId: string | null = sessionState.currentId,
): QuestionRequest | undefined {
	const toolId = approvalKey(id, sessionId);
	return (
		permissionsState.pendingQuestions.find((q) => q.toolUseId === toolId) ??
		permissionsState.pendingQuestions.find((q) => q.toolId === toolId)
	);
}

/** Whether an approval is still waiting on the user. */
export function isApprovalPending(id: string): boolean {
	return rows.some((row) => approvalId(row) === id);
}

export type ApprovalAnswer =
	| "allow"
	| "allow_always"
	| "deny"
	| "submitted"
	| "skipped";

/**
 * The answers this page has sent, by `answerKey`; `sent` turns true when the
 * server accepts one. The pending rows above say whether an ask is still open;
 * this says what the user did about it, so every card for an ask reads one
 * answer. Kept after the row leaves: a running question tool falls back to a
 * card built from its input until its result lands.
 */
const answers = new SvelteMap<
	string,
	{ answer: ApprovalAnswer; sent: boolean }
>();

/** Questions key by tool call so the tool's own fallback card finds them. */
export const answerKey = (
	request: PermissionRequest | QuestionRequest,
): string =>
	"requestId" in request
		? request.requestId
		: (request.toolUseId ?? request.toolId);

export function clearMachineAnswers(prefix: string) {
	for (const key of ownedKeys(answers.keys(), prefix)) answers.delete(key);
}

export const answerFor = (key: string) => answers.get(key);

/** Send one answer per ask. A refused or lost send forgets it, so the card
 *  offers the choice again. */
export function sendAnswer(
	key: string,
	answer: ApprovalAnswer,
	send: () => Promise<unknown>,
): Promise<void> {
	if (answers.has(key)) return Promise.resolve();
	answers.set(key, { answer, sent: false });
	return send().then(
		() => {
			if (answers.has(key)) answers.set(key, { answer, sent: true });
		},
		(error: unknown) => {
			answers.delete(key);
			throw error;
		},
	);
}

// Components should wrap in $derived() for reactive caching.

/** Get the total number of pending items requiring user attention. */
export function getPendingCount(): number {
	return (
		permissionsState.pendingPermissions.length +
		permissionsState.pendingQuestions.filter(
			(question) => question.delivery !== "async",
		).length
	);
}

/** Get whether any pending permissions or questions need user attention. */
export function getHasPending(): boolean {
	return getPendingCount() > 0;
}

/**
 * Collect all descendant session IDs (children, grandchildren, etc.)
 * for a given session, from `sessionState.familySessions` which includes
 * `parentID` for subagent sessions.
 *
 * Reads the family exactly once: a workflow can own thousands of subagents,
 * and rescanning the reactive array per descendant was quadratic in tracked
 * reads, freezing the UI for seconds on every family update.
 */
export function getDescendantSessionIds(parentId: string): Set<string> {
	const childrenByParent = new Map<string, string[]>();
	for (const { id, parentID } of sessionState.familySessions) {
		if (!parentID) continue;
		const siblings = childrenByParent.get(parentID);
		if (siblings) siblings.push(id);
		else childrenByParent.set(parentID, [id]);
	}
	const descendants = new Set<string>();
	const pending = [parentId];
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		for (const child of childrenByParent.get(id) ?? []) {
			if (descendants.has(child)) continue;
			descendants.add(child);
			pending.push(child);
		}
	}
	return descendants;
}

/**
 * Permissions for the session the user is currently viewing → full PermissionCard.
 * Includes permissions from descendant (subagent) sessions so that when
 * viewing a parent session, its subagents' permission requests appear inline.
 * Also includes permissions with unknown session (sessionId="") since they
 * need human attention and have no better place to render.
 */
export function getLocalPermissions(
	currentSessionId: string | null,
): (PermissionRequest & { id: string })[] {
	if (!currentSessionId) return [];
	const descendants = getDescendantSessionIds(currentSessionId);
	return permissionsState.pendingPermissions.filter(
		(p) =>
			p.sessionId === currentSessionId ||
			descendants.has(p.sessionId) ||
			p.sessionId === "",
	);
}

/**
 * Permissions for OTHER sessions → notification component.
 * Excludes permissions from descendant (subagent) sessions of the
 * current session, since those appear inline via getLocalPermissions.
 * Also excludes unknown-session permissions (sessionId="") since
 * those are shown inline via getLocalPermissions.
 */
export function getRemotePermissions(
	currentSessionId: string | null,
): (PermissionRequest & { id: string })[] {
	if (!currentSessionId) return permissionsState.pendingPermissions;
	const descendants = getDescendantSessionIds(currentSessionId);
	return permissionsState.pendingPermissions.filter(
		(p) =>
			p.sessionId !== currentSessionId &&
			!descendants.has(p.sessionId) &&
			p.sessionId !== "",
	);
}

/** Clear all pending items (e.g. on disconnect).
 *  Cross-session indicators need no clearing: they are on the session rows, and
 *  the next snapshot replaces them wholesale. */
export function clearAll(): void {
	approvals = emptySubscription();
}

/** Clear all permissions state (when the approvals feed stops). */
export function clearAllPermissions(): void {
	approvals = emptySubscription();
}
