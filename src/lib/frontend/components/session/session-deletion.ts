import { confirm, uiState } from "../../stores/ui.svelte.js";
import { rpc } from "../../transport/ws-rpc-client.js";

type DeleteTarget = Omit<Parameters<typeof rpc<"DeleteSession">>[1], "_tag">;
type Inspected = {
	target: DeleteTarget;
	inspection: Awaited<ReturnType<typeof rpc<"InspectSessionWorktrees">>>;
};

let pending = false;

/** The target as deleted: a worktree choice applies only where it has worktrees. */
function withWorktreeChoice(
	{ target, inspection }: Inspected,
	removeWorktrees: boolean,
): DeleteTarget {
	if (inspection.worktrees.length === 0) return { ...target };
	return {
		...target,
		removeWorktrees: inspection.onDelete === "ask" && removeWorktrees,
	};
}

async function askToDelete(
	targets: readonly DeleteTarget[],
	text: string,
	returnFocus: (() => HTMLElement | null) | undefined,
): Promise<readonly DeleteTarget[] | null> {
	const inspected: Inspected[] = await Promise.all(
		targets.map(async (target) => ({
			target,
			inspection: await rpc("InspectSessionWorktrees", {
				sessionId: target.sessionId,
			}),
		})),
	);
	const askInspections = inspected
		.map(({ inspection }) => inspection)
		.filter((inspection) => inspection.onDelete === "ask");
	const worktrees = askInspections.flatMap(
		(inspection) => inspection.worktrees,
	);
	// Another action may have opened a dialog while inspection was in flight.
	if (uiState.confirmDialog) return null;
	// Removal still keeps worktrees in use or with uncommitted changes.
	let removeWorktrees = askInspections
		.filter((inspection) => inspection.worktrees.length > 0)
		.every((inspection) => inspection.removeWorktrees);
	const confirmed = await confirm(
		text,
		"Delete",
		returnFocus,
		worktrees.length > 0
			? {
					worktrees,
					removeWorktrees,
					onchange: (remove) => {
						removeWorktrees = remove;
					},
				}
			: undefined,
	);
	if (!confirmed) return null;
	return inspected.map((entry) => withWorktreeChoice(entry, removeWorktrees));
}

/** Single and bulk deletion use the same inspection and worktree choice. */
export async function confirmSessionDeletion(
	targets: readonly DeleteTarget[],
	text: string,
	returnFocus?: () => HTMLElement | null,
): Promise<readonly DeleteTarget[] | null> {
	if (pending) return null;
	pending = true;
	try {
		return await askToDelete(targets, text, returnFocus);
	} finally {
		pending = false;
	}
}
