import { Schema } from "effect";
import { untrack } from "svelte";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { accountLimit } from "../../contracts/account-limit.js";
import { WorkspaceMoveError } from "../../contracts/session-workspace.js";
import type {
	InputDelivery,
	SteerBlocker,
} from "../../contracts/stored-event.js";
import { WorktreeCreationError } from "../../contracts/worktree.js";
import {
	DraftAlreadySent,
	DraftAttachmentMissing,
	DraftLaunchFailed,
	type InputDraftKey,
} from "../../contracts/ws-rpc.js";
import { activeTasks } from "../../root-tasks.js";
import { stopBackgroundTasks } from "../components/session/background-tasks.svelte.js";
import { toastFailure } from "../transport/rpc-errors.js";
import { rpc } from "../transport/ws-rpc-client.js";
import type { SessionInfo, UserMessage } from "../types.js";
import {
	getOrCreateSessionSlot,
	getSessionPhase,
	sessionMessages,
} from "./chat.svelte.js";
import { getBrowserClientId } from "./client-identity.js";
import { clock, serverNow } from "./clock.svelte.js";
import {
	getAvailableInstances,
	getDraftPick,
	getEffectiveInstanceId,
} from "./discovery.svelte.js";
import {
	clearOwned,
	localId,
	ownerOf,
	scopedId,
	sessionRef,
} from "./environment-session.svelte.js";
import {
	getDriverTraits,
	getInstanceById,
	instanceState,
} from "./instance.svelte.js";
import { permissionsState } from "./permissions.svelte.js";
import { getDraftProject, projectState } from "./project-state.svelte.js";
import { sessionRuns } from "./root-tasks.svelte.js";
import { getCurrentRoute } from "./router.svelte.js";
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
			readonly draft: CreateSessionRequest & { readonly draftId: string };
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
	// A reply that beats the draft's promotion leaves the send on the draft the
	// sender still shows; the promotion moves it as the sender follows.
	return "draft" in input
		? localSends.has(inputId) && localSends.get(inputId)?.draftId === undefined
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
		!waitsForReset(
			sessionId,
			row.accountId,
			row.model?.model,
			row.limitRecovery,
		)
	);
}

/** The account's limit holds a user's turn until it resets. */
function waitsForReset(
	address: string,
	accountId: string | null | undefined,
	modelId: string | undefined,
	recovery?: SessionInfo["limitRecovery"],
): boolean {
	const machine = ownerOf(address);
	const reading = (machine?.settings.usage ?? usageState).readings.find(
		(reading) => reading.accountId === accountId,
	);
	return (
		accountLimit({
			asker: "user",
			modelId,
			...(reading ? { reading } : {}),
			...(recovery && !recovery.switched ? { recovery } : {}),
			now: (machine?.clock ?? clock).now,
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
	// A task its agent waits on ends with the turn, so only a backgrounded one is worth the offer.
	const outliving = () => {
		const tasks = activeTasks(sessionRuns(sessionId));
		return tasks.some((task) => task.backgrounded) ? tasks.length : 0;
	};
	const hadTasks =
		getDriverTraits(driver)?.sessionCapabilities.supportsTaskStop &&
		outliving() > 0;
	try {
		await rpc("CancelSession", {
			sessionId,
			commandId: crypto.randomUUID(),
		});
		if (!hadTasks || sessionState.currentId !== sessionId) return;
		const count = outliving();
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
				const count = outliving();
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
	now: number,
) {
	return {
		type: "user",
		uuid,
		text,
		createdAt: now,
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
	const signal = ownerOf(sessionId)?.signal;
	const payload = {
		sessionId,
		text: input.text,
		inputId,
		delivery: input.delivery,
		...(input.draftKey ? { draftKey: input.draftKey } : {}),
		...composerFields(input),
	};
	return new Promise((resolve, reject) =>
		rateLimitChatSend(() => {
			if (signal?.aborted) {
				reject(signal.reason);
				return;
			}
			rpc("input.submit", payload).then(resolve, reject);
		}),
	);
}

/** A launch's first message is already admitted: its turn starts unless the account waits for a reset. */
function launched(launch: CreateSessionRequest): SendOutcome {
	return {
		kind: waitsForReset(
			launch.projectSlug,
			launch.instanceId,
			launch.model?.modelId,
		)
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
	const reply = await submitInput(sessionId, localId(inputId), input);
	if (!reply.ok) {
		localSends.delete(inputId);
		refusals.set(sessionId, { reason: reply.reason });
		return { kind: "refused", reason: reply.reason };
	}
	if (reply.sessionId !== sessionId) {
		const shown = localSends.get(inputId);
		if (shown)
			localSends.set(inputId, { ...shown, sessionId: reply.sessionId });
		selection.follow(from, reply.sessionId, "replace");
	}
	return {
		kind: reply.handedOff && input.delivery !== "steer" ? "started" : "waiting",
	};
}

type LocalSend = {
	/** Null while a draft's create is in flight: that draft's pane shows it. */
	readonly sessionId: string | null;
	readonly draftId?: string | undefined;
	readonly message: UserMessage;
	/** A draft's first send: it starts its session, so the pane begins with it. */
	readonly opensSession: boolean;
	/** That first send also creates a worktree on this account: the pane shows its launch rail. */
	readonly worktreeLaunch?:
		| { readonly accountId: string | undefined }
		| undefined;
};

export function clearMachineTurns(prefix: string) {
	clearOwned(localSends, prefix);
	clearOwned(refusals, prefix);
}

/** Sends shown from the click until the server places them, by input id.
 *  A user message otherwise appears only once the server places it. `send`
 *  writes it, and `retirePlacedSends` once the server places one. */
const localSends = new SvelteMap<string, LocalSend>();

/** The sends to show in a pane: `null` names the shown draft. */
export function localSendsIn(sessionId: string | null): LocalSend[] {
	const route = getCurrentRoute();
	const draftId =
		sessionId === null && route.page === "chat" ? route.draftId : undefined;
	return [...localSends.values()].filter(
		(send) => send.sessionId === sessionId && send.draftId === draftId,
	);
}

/** The placed send, or its tray row, takes over from the local copy. */
export function retirePlacedSends(
	sessionId: string,
	placed: (inputId: string) => boolean,
): void {
	for (const [inputId, send] of localSends)
		if (send.sessionId === sessionId && placed(localId(inputId)))
			localSends.delete(inputId);
}

/** A draft's promotion carries its in-flight sends to the session, which the
 *  sender follows before the create replies. */
export function moveDraftSends(key: InputDraftKey, sessionId: string): void {
	if (!("draft" in key)) return;
	for (const [inputId, send] of [...localSends])
		if (send.sessionId === null && send.draftId === key.draft)
			localSends.set(inputId, { ...send, sessionId, draftId: undefined });
}

function sendIdentity(input: SendInput) {
	const rawId = input.inputId ?? crypto.randomUUID();
	const address =
		"draft" in input
			? input.draft.projectSlug
			: "sideThread" in input
				? input.sideThread.sessionId
				: input.sessionId;
	const owner = sessionRef(address);
	const inputId = owner ? scopedId(owner, rawId) : rawId;
	return { rawId, inputId, now: ownerOf(address)?.clock.now ?? serverNow() };
}
export async function send(input: SendInput): Promise<SendOutcome> {
	const from = input.from === undefined ? selection.scope : input.from;
	const { rawId, inputId, now } = sendIdentity(input);
	let sessionId: string | undefined;
	let creating = false;
	const worktreeLaunch =
		"draft" in input && input.draft.newWorktree === true
			? { accountId: input.draft.instanceId }
			: undefined;
	try {
		const message = userMessage(rawId, input.text, input.attachments, now);
		if ("sideThread" in input) {
			const created = await rpc("StartSideThread", {
				sessionId: input.sideThread.sessionId,
				title: input.sideThread.title,
				inputId: rawId,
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
				// The CreateSession that makes the session admits its first message in the same commit.
				const created = await rpc("CreateSession", {
					...input.draft,
					firstMessage: {
						inputId: rawId,
						text: input.text,
						...(input.draftText !== undefined && {
							draftText: input.draftText,
						}),
						...(input.attachmentIds && { attachmentIds: input.attachmentIds }),
					},
				});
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
			return launched(input.draft);
		}
		return await submitted(input, inputId, sessionId, from);
	} catch (error) {
		localSends.delete(inputId);
		if (Schema.is(DraftAttachmentMissing)(error))
			return { kind: "failed", draftAttachmentMissing: error.message };
		// The draft shows a failure CreateSession saved there on every client, so a
		// sender still on the draft sees it there alone.
		const onDraft = Schema.is(DraftLaunchFailed)(error);
		const shown = selection.scope;
		if (
			onDraft &&
			shown?.sessionId === null &&
			shown.project === from?.project &&
			shown.draftId === from?.draftId
		)
			return { kind: "failed" };
		toastFailure(
			"sideThread" in input
				? "Failed to start Side Thread"
				: creating
					? onDraft ||
						Schema.is(WorktreeCreationError)(error) ||
						Schema.is(WorkspaceMoveError)(error)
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
