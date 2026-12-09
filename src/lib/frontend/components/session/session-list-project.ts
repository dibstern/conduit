import {
	PROJECT_PALETTE,
	type ProjectColor,
} from "../../../contracts/project-color.js";
import {
	SCRATCH_PROJECT_SLUG,
	SCRATCH_PROJECT_TITLE,
} from "../../../contracts/scratch-project.js";
import { projectState } from "../../stores/project.svelte.js";
import type { SessionInfo } from "../../types.js";

export function projectDisplayName(slug: string): string {
	if (slug === SCRATCH_PROJECT_SLUG) return SCRATCH_PROJECT_TITLE;
	return (
		projectState.projects.find((project) => project.slug === slug)?.title ||
		slug
	);
}

export function getProjectLabel(session: SessionInfo): string | undefined {
	const slug = session.projectSlug;
	if (!slug) return undefined;
	return projectDisplayName(slug);
}

/** A custom hue is drawn at the palette's lightness so initials stay readable on it. */
export function projectColor(color: ProjectColor | undefined): string {
	return typeof color === "number"
		? `oklch(0.78 0.14 ${color})`
		: `var(--color-project-${PROJECT_PALETTE.indexOf(color ?? "violet") + 1})`;
}

export function projectAccent(slug: string | null): string {
	return projectColor(
		projectState.projects.find((project) => project.slug === slug)?.color,
	);
}

export function getProjectAccent(session: SessionInfo): string {
	return projectAccent(session.projectSlug);
}
