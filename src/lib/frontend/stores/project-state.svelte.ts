// The project list and draft-project lookup, kept free of other stores so
// low-level stores (discovery) can read them without an import cycle.

import {
	SCRATCH_PROJECT_SLUG,
	SCRATCH_PROJECT_TITLE,
} from "../../contracts/scratch-project.js";
import { DEFAULT_TERMINAL_KEYS } from "../../contracts/terminal-keys.js";
import type { ProjectMutationResponse } from "../transport/ws-rpc.js";
import type { ProjectInfo } from "../types.js";
import {
	localId,
	machineFor,
	presentFields,
	scopedId,
	sessionRef,
} from "./environment-session.svelte.js";
import {
	DRAFT_PROJECT_PARAM,
	getCurrentSearchParams,
	routeMachine,
	SCOPE_PARAM,
	unavailableEnvironment,
} from "./router.svelte.js";

// The shell feed owns projects and the new-session preference.

/** A project on this server, or on the paired computer a scoped slug names. */
export function findProject(slug: string): ProjectInfo | undefined {
	const ref = sessionRef(slug);
	if (!ref) return projectState.projects.find((p) => p.slug === slug);
	const project = machineFor(ref)?.projects.find((p) => p.slug === ref.id);
	return project && presentFields(project);
}

export function projectDisplayName(slug: string): string {
	const local = localId(slug);
	if (local === SCRATCH_PROJECT_SLUG) return SCRATCH_PROJECT_TITLE;
	return findProject(slug)?.title || local;
}

export const projectState = $state({
	projects: [] as ProjectInfo[],
	/** True once the shell feed has delivered a project list. */
	projectsLoaded: false,
	terminalKeys: DEFAULT_TERMINAL_KEYS,
	terminalKeysRevision: 0,
	/** The project the daemon says a new session prefills, on every client. */
	newSessionProject: null as string | null,
	/** The user's manual project order, synced through daemon config. */
	projectOrder: [] as readonly string[],
});

export const toProjectInfoList = (
	projects: ProjectMutationResponse["projects"],
): ProjectInfo[] => projects.map(presentFields);

const selectedProjects = $derived.by(() => {
	const machine = routeMachine();
	if (!machine) return projectState.projects;
	return toProjectInfoList(machine.projects).map((p) => ({
		...p,
		slug: scopedId(machine.profile, p.slug),
	}));
});
export function composerProjects() {
	return selectedProjects;
}

/** The project a draft will be created in (ADR-0011): its own pick, then the
 *  open session's project, then the sidebar's project scope, then the
 *  remembered project, then the first available. */
const isAvailable = (p: ProjectInfo) => !p.missing && !p.unavailableReason;
function draftSlug(value: string | null) {
	const machine = routeMachine();
	return machine && value ? scopedId(machine.profile, value) : value;
}
export function getDraftProject(
	openSessionProject: string | null = null,
): string | null {
	const params = getCurrentSearchParams();
	if (unavailableEnvironment()) return null;
	const picked = draftSlug(params.get(DRAFT_PROJECT_PARAM));
	const projects = composerProjects();

	// An unknown pick may be a project list that has not loaded yet.
	const pickedProject = projects.find((p) => p.slug === picked);
	if (picked && (!pickedProject || isAvailable(pickedProject))) return picked;
	const available = projects.filter(isAvailable);
	const find = (slug: string | null) =>
		available.find((p) => p.slug === slug)?.slug;
	return (
		find(openSessionProject) ??
		find(draftSlug(params.get(SCOPE_PARAM))) ??
		find(projectState.newSessionProject) ??
		available[0]?.slug ??
		null
	);
}
