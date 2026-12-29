// The route owns the open session; replies only place the id they answered.

import { untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import type { InputDraftKey } from "../../contracts/ws-rpc.js";
import { getIsConnected } from "../transport/connection-status.svelte.js";
import { toastFailure } from "../transport/rpc-errors.js";
import { WsRpcError } from "../transport/ws-rpc.js";
import { rpc } from "../transport/ws-rpc-client.js";
import { getBrowserClientId } from "./client-identity.js";
import {
	clearOwned,
	localId,
	machineFor,
	machines,
	scopedId,
	sessionRef,
} from "./environment-session.svelte.js";
import {
	applyGetFileTreeResponse,
	clearFileTreeState,
	fileTreeState,
	requestFileTree,
} from "./file-tree.svelte.js";
import { viewInputDraft } from "./input-draft.js";
import { clearMachineAnswers } from "./permissions.svelte.js";
import { composerProjects, getDraftProject } from "./project-state.svelte.js";
import { viewRootTasks } from "./root-tasks.svelte.js";
import {
	DRAFT_PROJECT_PARAM,
	getCurrentRoute,
	getCurrentSearchParams,
	getCurrentSessionId,
	getDraftHref,
	getNewDraftId,
	getSessionHref,
	navigate,
	normalizeRoute,
	replaceRoute,
	routeMachine,
	routerState,
	unavailableEnvironment,
} from "./router.svelte.js";
import { openSavedTranscript } from "./saved-transcripts.js";
import {
	clearMachineSessions,
	findSession,
	followShownSession,
	getFilteredSessions,
	sessionState,
} from "./session.svelte.js";
import { viewFamily } from "./session-family-feed.js";
import { closeFileViewer } from "./session-view.svelte.js";
import { viewTodos } from "./todo.svelte.js";
import {
	drawSavedTranscript,
	leaveSavedDraw,
	placeSavedDraw,
	savedDraw,
	viewTranscript,
} from "./transcript.svelte.js";
import { clearMachineTurns } from "./turn.svelte.js";

export type Shown =
	| { readonly kind: "none" }
	| {
			readonly kind: "draft";
			readonly project: string | null;
			readonly draftId?: string | undefined;
	  }
	| { readonly kind: "drawn"; readonly sessionId: string }
	| { readonly kind: "placing"; readonly sessionId: string }
	| {
			readonly kind: "placed";
			readonly sessionId: string;
			readonly project: string;
	  }
	| { readonly kind: "missing"; readonly sessionId: string }
	| { readonly kind: "deleted"; readonly sessionId: string };

const placement = new SvelteMap<
	string,
	{ project: string } | "missing" | "deleted"
>();
/** Only the live row's project: the row changes on every status tick, and
 *  reading it in `shown` would rebuild `scope` and rerun all its readers. */
const liveProject = $derived.by(() => {
	const route = getCurrentRoute();
	if (route.page !== "chat" || route.draft || !route.sessionId)
		return undefined;
	const sessionId = route.sessionId;
	const machine = routeMachine();
	if (machine?.rows.has(localId(sessionId))) {
		const slug = machine.rows.get(localId(sessionId))?.projectSlug;
		if (slug) return scopedId(machine.profile, slug);
	}
	return (
		sessionState.liveSessions.get(sessionId) ??
		sessionState.familySessions.find((row) => row.id === sessionId)
	)?.projectSlug;
});
const shown: Shown = $derived.by(() => {
	const route = getCurrentRoute();
	if (route.page !== "chat") return { kind: "none" };
	if (route.draft)
		return {
			kind: "draft",
			project: getDraftProject(),
			draftId: route.draftId,
		};
	if (!route.sessionId) return { kind: "none" };
	const sessionId = route.sessionId;
	const placed = placement.get(sessionId);
	if (placed === "deleted" || placed === "missing")
		return { kind: placed, sessionId };
	const project = liveProject ?? placed?.project;
	if (project) return { kind: "placed", sessionId, project };
	return {
		kind: savedDraw.sessionId === sessionId ? "drawn" : "placing",
		sessionId,
	};
});
/** With nothing shown, the project a new session would take. */
const homeProject = $derived(
	!unavailableEnvironment() &&
		shown.kind === "none" &&
		getCurrentRoute().page === "chat"
		? getDraftProject()
		: null,
);
const scope = $derived<{
	readonly project: string;
	readonly sessionId: string | null;
	/** Which draft, so work started in one draft never follows into another. */
	readonly draftId?: string | undefined;
} | null>(
	shown.kind === "placed"
		? { project: shown.project, sessionId: shown.sessionId }
		: shown.kind === "draft" && shown.project
			? {
					project: shown.project,
					sessionId: null,
					draftId: shown.draftId,
				}
			: homeProject
				? { project: homeProject, sessionId: null }
				: null,
);

export const selection = {
	open(sessionId: string): void {
		const ref = sessionRef(sessionId);
		if (ref && machineFor(ref)?.phase !== "Online") return;
		if (getCurrentSessionId() !== sessionId)
			navigate(getSessionHref(sessionId));
	},
	openDraft(project: string | null): void {
		const route = getCurrentRoute();
		const draftId = getNewDraftId();
		const params = getCurrentSearchParams();
		const ref = project ? sessionRef(project) : undefined;
		if (ref) params.set("env", ref.environmentId);
		else params.delete("env");
		if (project) params.set(DRAFT_PROJECT_PARAM, localId(project));
		else params.delete(DRAFT_PROJECT_PARAM);
		const path = `/draft/${draftId}${params.size ? `?${params}` : "?"}`;
		// New from a Draft replaces its history entry: Back returns to where the
		// Draft was started, and a nonempty Draft stays reachable in the sidebar.
		if (route.page === "chat" && route.draftId) replaceRoute(path);
		else navigate(path);
	},
	moveDraft(project: string | null): void {
		const route = getCurrentRoute();
		if (route.page !== "chat" || !route.draftId) {
			selection.openDraft(project);
			return;
		}
		const params = getCurrentSearchParams();
		const ref = project ? sessionRef(project) : undefined;
		if (ref) params.set("env", ref.environmentId);
		else params.delete("env");
		if (project) params.set(DRAFT_PROJECT_PARAM, localId(project));
		else params.delete(DRAFT_PROJECT_PARAM);
		replaceRoute(
			`/draft/${localId(route.draftId)}${params.size ? `?${params}` : "?"}`,
		);
	},
	/** Records a session's project before its row arrives, without moving any view or reviving a deleted one. */
	place(sessionId: string, project: string): void {
		if (placement.get(sessionId) !== "deleted")
			placement.set(sessionId, { project });
	},
	follow(
		from: typeof scope,
		sessionId: string,
		history: "push" | "replace",
		project?: string,
	): void {
		if (!from) return;
		selection.place(sessionId, project ?? from.project);
		if (
			scope?.project !== from.project ||
			scope.sessionId !== from.sessionId ||
			scope.draftId !== from.draftId
		)
			return;
		if (history === "replace") replaceRoute(getSessionHref(sessionId));
		else navigate(getSessionHref(sessionId));
	},
	get shown(): Shown {
		return shown;
	},
	get scope() {
		return scope;
	},
};

/** A deleted session's draft, when a failed launch handed its first message back there. */
const returnedTo = new Map<string, { draftId: string; project: string }>();

/** The draft a failed launch handed back, else the next session in the list, else home. */
function routeAfterDeletion(sessionId: string): string {
	const returned = returnedTo.get(sessionId);
	if (returned) return getDraftHref(returned.draftId, returned.project);
	const next = getFilteredSessions().find((row) => row.id !== sessionId);
	return next ? `/s/${next.id}` : "/";
}

/** Called only for a confirmed deletion, including a deletion in another tab. */
export function markSessionDeleted(
	sessionId: string,
	returned?: { readonly draftId: string; readonly project: string },
): void {
	if (returned) returnedTo.set(sessionId, returned);
	placement.set(sessionId, "deleted");
}

const inputDraftScope = $derived.by<{
	project: string;
	key: InputDraftKey;
} | null>(() => {
	const route = getCurrentRoute();
	if (!canInteract) return null;
	if (route.page === "chat" && route.draftId)
		return {
			project: getDraftProject() ?? "",
			key: { draft: route.draftId },
		};
	return shown.kind === "placed"
		? { project: shown.project, key: { session: shown.sessionId } }
		: null;
});
const onlineMachines = $derived(
	Array.from(machines.values()).filter((machine) => machine.phase === "Online"),
);
function watchMachineRemoval(resolving: Set<string>) {
	$effect(() => {
		const watch = new AbortController();
		for (const machine of onlineMachines) {
			const prefix = scopedId(machine.profile, "");
			machine.signal.addEventListener(
				"abort",
				() => {
					clearMachineSessions(prefix);
					clearMachineAnswers(prefix);
					clearMachineTurns(prefix);
					clearOwned(placement, prefix);
					clearOwned(returnedTo, prefix);
					clearOwned(resolving, prefix);
				},
				{ once: true, signal: watch.signal },
			);
		}
		return () => watch.abort();
	});
}
/** A live row continues to place its id after that row leaves the current feed. */
function watchLiveRows() {
	$effect(() => {
		const rows = [
			...sessionState.liveSessions.values(),
			...sessionState.familySessions,
		];
		untrack(() => {
			for (const row of rows) {
				const held = placement.get(row.id);
				if (
					held !== "deleted" &&
					(typeof held !== "object" || held.project !== row.projectSlug)
				)
					placement.set(row.id, { project: row.projectSlug });
			}
		});
	});
}
const canInteract = $derived(
	routeMachine()?.rights?.interactive ?? !routeMachine(),
);
/** The shell owns this lifecycle, as it does catalog and subscription lifetimes. */
export function watchSelection(): () => void {
	return $effect.root(() => {
		// Standalone shells and component fixtures do not mount App's route normalizer.
		$effect.pre(() => {
			const route = getCurrentRoute();
			if (route.page === "chat" && route.draft && !route.draftId)
				untrack(normalizeRoute);
		});
		let alive = true;
		const resolving = new Set<string>();
		watchMachineRemoval(resolving);
		const loadSessionId = getCurrentSessionId();
		if (loadSessionId)
			void openSavedTranscript(loadSessionId).then((record) => {
				if (
					alive &&
					record &&
					getCurrentSessionId() === loadSessionId &&
					shown.kind === "placing"
				)
					drawSavedTranscript(record);
			});
		$effect(() => () => {
			alive = false;
		});

		watchLiveRows();
		$effect(() => {
			const current = shown;
			untrack(() => {
				if (current.kind === "missing") {
					placeSavedDraw(current.sessionId, null);
					routerState.sessionNotFound = true;
					replaceRoute("/");
				} else if (current.kind === "deleted") {
					placeSavedDraw(current.sessionId, null);
					replaceRoute(routeAfterDeletion(current.sessionId));
				}
			});
		});
		$effect(() => {
			const current = shown;
			const routeId = getCurrentSessionId();
			untrack(() => {
				leaveSavedDraw(routeId ?? undefined);
				if (
					current.kind === "placed" &&
					placeSavedDraw(current.sessionId, current.project)
				)
					followShownSession(current.sessionId, null);
				else if (current.kind === "missing" || current.kind === "deleted")
					placeSavedDraw(current.sessionId, null);
			});
		});
		let previousId: string | null = null;
		const currentId = $derived(
			shown.kind === "placed" ||
				shown.kind === "placing" ||
				shown.kind === "drawn"
				? shown.sessionId
				: null,
		);
		$effect(() => {
			const id = currentId;
			untrack(() => followShownSession(id, previousId));
			previousId = id;
		});

		$effect(() => {
			const current = shown;
			const connected = getIsConnected(routeMachine());
			untrack(() => {
				if (!connected) return;
				const sessionId =
					current.kind === "placing" || current.kind === "drawn"
						? current.sessionId
						: null;
				if (!sessionId || resolving.has(sessionId)) return;
				resolving.add(sessionId);
				void rpc("ResolveSession", { sessionId })
					.then(({ projectSlug }) => {
						if (alive && placement.get(sessionId) !== "deleted")
							placement.set(
								sessionId,
								projectSlug ? { project: projectSlug } : "missing",
							);
					})
					.catch((error: unknown) => {
						if (!alive) return;
						if (
							error instanceof WsRpcError &&
							error.code === "unknown-session"
						) {
							if (placement.get(sessionId) !== "deleted")
								placement.set(sessionId, "missing");
						} else {
							resolving.delete(sessionId);
							if (getCurrentSessionId() === sessionId)
								toastFailure("Failed to open session")(error);
						}
					});
			});
		});
		const placedKey = $derived(
			shown.kind === "placed"
				? JSON.stringify([shown.sessionId, shown.project])
				: null,
		);
		$effect(() => {
			const key = placedKey;
			untrack(() => {
				if (!key || shown.kind !== "placed" || !canInteract) return;
				const current = shown;
				void rpc("ViewSession", {
					sessionId: current.sessionId,
					originId: getBrowserClientId(),
				}).catch(toastFailure("Failed to open session"));
			});
		});
		let feedKey: string | null | undefined;
		$effect(() => {
			const key = placedKey;
			if (key === feedKey) return;
			feedKey = key;
			untrack(() => {
				const current = shown;
				const project = key && current.kind === "placed" ? current.project : "";
				const id = key && current.kind === "placed" ? current.sessionId : null;
				viewTranscript(project, id);
				viewTodos(project, id);
				viewFamily(project, id);
				viewRootTasks(project, id);
			});
		});

		let followedDraft: string | undefined;
		$effect(() => {
			const current = inputDraftScope;
			const key = JSON.stringify(current);
			if (key === followedDraft) return;
			followedDraft = key;
			untrack(() =>
				viewInputDraft(current?.project ?? "", current?.key ?? null),
			);
		});
		$effect(() => () => {
			viewTranscript("", null);
			viewTodos("", null);
			viewInputDraft("", null);
			viewFamily("", null);
			viewRootTasks("", null);
		});

		const fileScope = $derived.by(() => {
			if (!scope) return null;
			const session = scope.sessionId
				? findSession(scope.sessionId)
				: undefined;
			const folders =
				composerProjects().find((project) => project.slug === scope.project)
					?.folders ?? [];
			return {
				...scope,
				key: JSON.stringify([
					scope.project,
					scope.sessionId,
					folders,
					session?.workspace,
				]),
			};
		});
		const fileMachine = $derived(routeMachine());
		const fileKey = $derived(
			(!fileMachine || fileMachine.rights?.files) && fileScope?.key,
		);
		$effect(() => {
			const key = fileKey;
			void fileTreeState.revision;
			const machine = fileMachine;
			const connected = getIsConnected(machine);
			let currentNavigation = true;
			untrack(() => {
				const current = fileScope;
				if (!key || !current) {
					clearFileTreeState();
					return;
				}
				if (!connected) return;
				if (fileTreeState.scope !== current.key) {
					clearFileTreeState();
					fileTreeState.scope = current.key;
					closeFileViewer();
				}
				requestFileTree();
				void rpc(
					"GetFileTree",
					current.sessionId
						? { sessionId: current.sessionId }
						: { projectSlug: current.project },
				)
					.then((response) => {
						if (currentNavigation)
							applyGetFileTreeResponse(response, current.key);
					})
					.catch((error: unknown) => {
						if (currentNavigation && fileTreeState.scope === current.key) {
							fileTreeState.loading = false;
							toastFailure("Failed to load file tree")(error);
						}
					});
			});
			return () => {
				currentNavigation = false;
			};
		});
	});
}
