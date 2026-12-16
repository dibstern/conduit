import { Schema } from "effect";
import { untrack } from "svelte";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { accountLimit } from "../../contracts/account-limit.js";
import { SCRATCH_PROJECT_SLUG } from "../../contracts/scratch-project.js";
import { WorkspaceMoveError } from "../../contracts/session-workspace.js";
import type {
	InputDelivery,
	SteerBlocker,
} from "../../contracts/stored-event.js";
import { WorktreeCreationError } from "../../contracts/worktree.js";
import {
	DraftAlreadySent,
	DraftAttachmentMissing,
	type InputDraftKey,
} from "../../contracts/ws-rpc.js";
import { stopBackgroundTasks } from "../components/session/background-tasks.svelte.js";
import { toastFailure } from "../transport/rpc-errors.js";
import { rpc } from "../transport/ws-rpc-client.js";
import type { SessionInfo, UserMessage } from "../types.js";
import {
	getOrCreateSessionSlot,
	getSessionPhase,
	localSends,
	sessionMessages,
} from "./chat.svelte.js";
import { getBrowserClientId } from "./client-identity.js";
import { clock } from "./clock.svelte.js";
import {
	getAvailableInstances,
	getDraftPick,
	getEffectiveInstanceId,
} from "./discovery.svelte.js";
import {
	getDriverTraits,
	getInstanceById,
	instanceState,
} from "./instance.svelte.js";
import { permissionsState } from "./permissions.svelte.js";
import { getDraftProject, projectState } from "./project-state.svelte.js";
import { selection } from "./selection.svelte.js";
import { findSession, sessionState } from "./session.svelte.js";
import { dismissToast, showToast, uiState } from "./ui.svelte.js";
import { usageState } from "./usage.svelte.js";
import { rateLimitChatSend } from "./ws-send.svelte.js";

export type SendOutcome =
	| { readonly kind: "started" }
	| { readonly kind: "waiting" }
	| { readonly kind: "refused"; readonly reason: SteerBlocker }
	| {
			readonly kind: "failed";
			readonly alreadySent?: boolean;
			readonly draftAttachmentMissing?: string;
	  };

type CreateSessionRequest = Parameters<typeof rpc<"CreateSession">>[1];

type SendInput = {
	readonly text: string;
	/** What the sent message shows until the server places it: the sent draft attachments. */
	readonly attachments?: UserMessage["attachments"];
	readonly draftKey?: InputDraftKey;
	readonly draftText?: string;
	readonly attachmentIds?: readonly string[];
	readonly delivery: InputDelivery;
	readonly inputId?: string;
	readonly from?: typeof selection.scope;
} & (
	| { readonly sessionId: string }
	| {
			readonly draft: Parameters<typeof rpc<"CreateSession">>[1];
			readonly onCreated?: (sessionId: string) => void;
	  }
	| {
			readonly sideThread: {
				readonly sessionId: string;
				readonly title: string;
			};
			readonly onCreated?: (sessionId: string) => void;
	  }
);

const refusals = new SvelteMap<string, { readonly reason: SteerBlocker }>();
/** Drafts whose CreateSession is in flight, by draft id. */
const creatingDrafts = new SvelteSet<string | undefined>();
let dismissTaskStopToast: (() => void) | undefined;

export function turn() {
	const shown = selection.shown;
	const sessionId = shown.kind === "placed" ? shown.sessionId : null;
	const draft =
		shown.kind === "draft" ||
		(shown.kind === "none" && selection.scope !== null);
	const draftProject = draft
		? projectState.projects.find(
				(project) => project.slug === getDraftProject(),
			)
		: undefined;

	return {
		// A placed session works exactly when its row says so; a draft has no
		// row until its CreateSession returns.
		working:
			sessionId === null
				? draft && creatingDrafts.has(selection.scope?.draftId)
				: getSessionPhase(sessionId) !== "idle" &&
					findSession(sessionId)?.canStop !== false,
		refusal: sessionId === null ? null : (refusals.get(sessionId) ?? null),
		ready:
			shown.kind === "placed" ||
			(draft &&
				!(
					(draftProject?.folders.length ?? 0) > 1 &&
					getAvailableInstances().find(
						(instance) => instance.id === getEffectiveInstanceId(),
					)?.capabilities?.supportsMultiFolder === false
				) &&
				(getDraftPick() !== undefined ||
					(instanceState.loaded && !getEffectiveInstanceId()))),
	};
}

/**
 * A send that will start a turn shows at once; a queued one shows in the
 * tray, and a steer stays in the composer until it lands. A draft's send
 * already placed in its session stays gone.
 */
function showsAtOnce(
	input: SendInput,
	inputId: string,
	sessionId: string,
): boolean {
	return "draft" in input
		? localSends.has(inputId)
		: input.delivery !== "steer" && predictsHandoff(sessionId);
}

function predictsHandoff(sessionId: string): boolean {
	const row = findSession(sessionId);
	if (!row) return true;
	const inbox = sessionMessages.get(sessionId)?.transcript;
	return (
		getSessionPhase(sessionId) === "idle" &&
		!row.retrying &&
		!permissionsState.pendingPermissions.some(
			(permission) => permission.sessionId === sessionId,
		) &&
		!permissionsState.pendingQuestions.some(
			(question) =>
				question.sessionId === sessionId && question.delivery !== "async",
		) &&
		!inbox?.pending.length &&
		!inbox?.paused &&
		!waitsForReset(row.accountId, row.model?.model, row.limitRecovery)
	);
}

/** The account's limit holds a user's turn until it resets. */
function waitsForReset(
	accountId: string | null | undefined,
	modelId: string | undefined,
	recovery?: SessionInfo["limitRecovery"],
): boolean {
	const reading = usageState.readings.find(
		(reading) => reading.accountId === accountId,
	);
	return (
		accountLimit({
			asker: "user",
			modelId,
			...(reading ? { reading } : {}),
			...(recovery && !recovery.switched ? { recovery } : {}),
			now: clock.now,
		}).kind === "wait-until"
	);
}

/** A feed removal alone is not a deletion. */
export function deleteTurn(sessionId: string): void {
	refusals.delete(sessionId);
}

export async function stop(sessionId: string): Promise<void> {
	const session = findSession(sessionId);
	const driver = getInstanceById(session?.accountId ?? "")?.driver;
	const hadTasks =
		getDriverTraits(driver)?.sessionCapabilities.supportsTaskStop &&
		(session?.backgroundTasks?.length ?? 0) > 0;
	try {
		await rpc("CancelSession", {
			sessionId,
			commandId: crypto.randomUUID(),
		});
		if (!hadTasks || sessionState.currentId !== sessionId) return;
		const count = findSession(sessionId)?.backgroundTasks?.length ?? 0;
		if (count === 0) return;
		dismissTaskStopToast?.();
		const id = showToast(
			`Turn stopped. ${count} ${count === 1 ? "task" : "tasks"} still running`,
			{
				duration: 6000,
				action: {
					label: "Stop them",
					run: () => {
						if (sessionState.currentId === sessionId)
							void stopBackgroundTasks(sessionId);
					},
				},
			},
		);
		// The offer follows the shown session, independent of composer mounts.
		dismissTaskStopToast = $effect.root(() => {
			$effect(() => {
				const count = findSession(sessionId)?.backgroundTasks?.length ?? 0;
				const active = sessionState.currentId === sessionId;
				const toast = uiState.toasts.find((toast) => toast.id === id);
				untrack(() => {
					if (!active || count === 0 || !toast) {
						dismissTaskStopToast?.();
						dismissTaskStopToast = undefined;
					} else
						toast.title = `Turn stopped. ${count} ${count === 1 ? "task" : "tasks"} still running`;
				});
			});
			return () => dismissToast(id);
		});
	} catch (error) {
		toastFailure("Failed to stop session")(error);
	}
}

/** The user message a pane shows from the click until the server places it. */
function userMessage(
	uuid: string,
	text: string,
	attachments: UserMessage["attachments"],
) {
	return {
		type: "user",
		uuid,
		text,
		createdAt: Date.now(),
		...(attachments?.length ? { attachments } : {}),
	} as const;
}

/** What every send carries beside its text: the composer's draft and the sending browser. */
function composerFields(input: SendInput) {
	return {
		...(input.draftText !== undefined ? { draftText: input.draftText } : {}),
		...(input.attachmentIds ? { attachmentIds: input.attachmentIds } : {}),
		originId: getBrowserClientId(),
	};
}

type SubmitReply = Awaited<ReturnType<typeof rpc<"input.submit">>>;

/** Submits the input to its session once the chat send rate limit allows. */
function submitInput(
	sessionId: string,
	inputId: string,
	input: SendInput,
): Promise<SubmitReply> {
	return new Promise((resolve, reject) =>
		rateLimitChatSend(() => {
			rpc("input.submit", {
				sessionId,
				text: input.text,
				inputId,
				delivery: input.delivery,
				...("draft" in input
					? { draftKey: { session: sessionId } }
					: input.draftKey
						? { draftKey: input.draftKey }
						: {}),
				...composerFields(input),
			}).then(resolve, reject);
		}),
	);
}

/**
 * A draft sent from its project's checkout launches locally: the CreateSession
 * that makes the session admits its first message in the same commit.
 */
function localLaunch(
	input: SendInput,
	inputId: string,
): CreateSessionRequest | undefined {
	if (!("draft" in input)) return undefined;
	const { draft } = input;
	if (
		draft.draftId === undefined ||
		draft.newWorktree ||
		draft.worktreePath !== undefined ||
		draft.projectSlug === SCRATCH_PROJECT_SLUG
	)
		return undefined;
	return {
		...draft,
		firstMessage: {
			inputId,
			text: input.text,
			...(input.draftText !== undefined && { draftText: input.draftText }),
			...(input.attachmentIds && { attachmentIds: input.attachmentIds }),
		},
	};
}

/** A launch's first message is already admitted: its turn starts unless the account waits for a reset. */
function launched(launch: CreateSessionRequest): SendOutcome {
	return {
		kind: waitsForReset(launch.instanceId, launch.model?.modelId)
			? "waiting"
			: "started",
	};
}

/** Submits the input and follows it to the session that took it. */
async function submitted(
	input: SendInput,
	inputId: string,
	sessionId: string,
	from: typeof selection.scope,
): Promise<SendOutcome> {
	const sentFrom =
		"draft" in input && from ? { project: from.project, sessionId } : from;
	const reply = await submitInput(sessionId, inputId, input);
	if (!reply.ok) {
		localSends.delete(inputId);
		refusals.set(sessionId, { reason: reply.reason });
		return { kind: "refused", reason: reply.reason };
	}
	if (reply.sessionId !== sessionId) {
		const shown = localSends.get(inputId);
		if (shown)
			localSends.set(inputId, { ...shown, sessionId: reply.sessionId });
		selection.follow(sentFrom, reply.sessionId, "replace");
	}
	return {
		kind: reply.handedOff && input.delivery !== "steer" ? "started" : "waiting",
	};
}

export async function send(input: SendInput): Promise<SendOutcome> {
	const from = input.from === undefined ? selection.scope : input.from;
	const inputId = input.inputId ?? crypto.randomUUID();
	let sessionId: string | undefined;
	let creating = false;
	const worktreeLaunch =
		"draft" in input && input.draft.newWorktree === true
			? { accountId: input.draft.instanceId }
			: undefined;
	const message = userMessage(inputId, input.text, input.attachments);
	const launch = localLaunch(input, inputId);
	try {
		if ("sideThread" in input) {
			const created = await rpc("StartSideThread", {
				sessionId: input.sideThread.sessionId,
				title: input.sideThread.title,
				inputId,
				text: input.text,
				...(input.draftKey ? { draftKey: input.draftKey } : {}),
				...composerFields(input),
			});
			// Settle the source composer before navigation resets its attachments.
			input.onCreated?.(created.sessionId);
			selection.follow(from, created.sessionId, "push");
			return { kind: "started" };
		}
		if ("draft" in input) {
			creating = true;
			const draftId = from?.draftId;
			creatingDrafts.add(draftId);
			localSends.set(inputId, {
				sessionId: null,
				draftId,
				message,
				opensSession: true,
				worktreeLaunch,
			});
			try {
				const created = await rpc("CreateSession", launch ?? input.draft);
				sessionId = created.sessionId;
			} finally {
				creatingDrafts.delete(draftId);
			}
			creating = false;
		} else sessionId = input.sessionId;

		getOrCreateSessionSlot(sessionId);
		refusals.delete(sessionId);
		if (showsAtOnce(input, inputId, sessionId))
			localSends.set(inputId, {
				sessionId,
				message,
				opensSession: "draft" in input,
				worktreeLaunch,
			});
		// The sender follows the draft's promotion to the session, as every other view of it does.
		if ("draft" in input) {
			selection.place(sessionId, input.draft.projectSlug);
			input.onCreated?.(sessionId);
		}
		return await (launch
			? launched(launch)
			: submitted(input, inputId, sessionId, from));
	} catch (error) {
		localSends.delete(inputId);
		if (Schema.is(DraftAttachmentMissing)(error))
			return { kind: "failed", draftAttachmentMissing: error.message };
		const worktreeFailed =
			Schema.is(WorktreeCreationError)(error) ||
			Schema.is(WorkspaceMoveError)(error);
		// CreateSession saves the failure on the draft, which shows it on every
		// client. A sender still on the draft sees a worktree failure there alone.
		const shown = selection.scope;
		if (
			creating &&
			worktreeLaunch &&
			worktreeFailed &&
			shown?.sessionId === null &&
			shown.project === from?.project &&
			shown.draftId === from?.draftId
		)
			return { kind: "failed" };
		toastFailure(
			"sideThread" in input
				? "Failed to start Side Thread"
				: creating
					? worktreeFailed
						? "Could not start session"
						: "Failed to create session"
					: "Failed to send message",
		)(error);
		return {
			kind: "failed",
			...(Schema.is(DraftAlreadySent)(error) ? { alreadySent: true } : {}),
		};
	}
}
