// Manages the list of registered projects.

import { Effect, Fiber, Schedule, Stream } from "effect";
import type { ShellEnvelope } from "../../contracts/ws-rpc.js";
import * as Failure from "../../effect/failure-classification.js";
import { getRuntime, runTransportEffect } from "../transport/runtime.js";
import { WsRpcClients } from "../transport/shared-client.js";
import { supervise } from "../transport/supervise.js";
import type {
	ProjectMutationResponse,
	WsRpcError,
} from "../transport/ws-rpc.js";
import { rpc, rpcEffect } from "../transport/ws-rpc-client.js";
import type { ProjectInfo } from "../types.js";
import { browserTabs } from "./browser-tabs.svelte.js";
import { getBrowserClientId } from "./client-identity.js";
import { daemonSettings } from "./daemon-settings.svelte.js";
import { draftList } from "./draft-list.svelte.js";
import { applyInstanceListResponse } from "./instance.svelte.js";
import { pageTools } from "./page-tools.svelte.js";
import { getDraftProject, projectState } from "./project-state.svelte.js";
import { replaceRoute } from "./router.svelte.js";
import { selection } from "./selection.svelte.js";
import { applyServerStatus, serverStatusFeed } from "./server-status.svelte.js";
import { confirm } from "./ui.svelte.js";
import { applyUsageLimitsSetting, applyUsageReadings } from "./usage.svelte.js";

export { getDraftProject, projectState } from "./project-state.svelte.js";

/** The shell feed owns the registered project list. */
export function applyShellProjects(
	frame: Extract<ShellEnvelope, { readonly _tag: "projects" }>,
): void {
	const projects = toProjectInfoList(frame.projects);
	const listed = (list: readonly ProjectInfo[], slug: string | undefined) =>
		list.some((project) => project.slug === slug);
	// A removal of the shown session's or draft's project returns to the session list.
	const shown = selection.scope?.project;
	const removed =
		listed(projectState.projects, shown) && !listed(projects, shown);
	projectState.projects = projects;
	projectState.projectsLoaded = true;
	projectState.newSessionProject = frame.newSessionProject ?? null;
	projectState.projectOrder = frame.projectOrder ?? [];

	if (removed) replaceRoute("/?");
}

/** Asks once for all of them, then removes; resolves whether the user confirmed. */
export async function confirmRemoveProjects(
	slugs: readonly string[],
	returnFocus?: () => HTMLElement | null,
): Promise<boolean> {
	const [first] = slugs;
	if (first === undefined) return false;
	const title =
		projectState.projects.find((project) => project.slug === first)?.title ||
		first;
	const confirmed = await confirm(
		slugs.length === 1
			? `Remove project '${title}' from conduit?`
			: `Remove ${slugs.length} projects from conduit?`,
		"Remove",
		returnFocus,
	);
	if (!confirmed) return false;
	// Each RPC routes through a project, so prefer one that survives;
	// only when every project goes does a removal route through itself.
	const router = [
		selection.scope?.project,
		...projectState.projects.map((project) => project.slug),
	].find((slug) => slug != null && !slugs.includes(slug));
	// Remove one at a time so a later request cannot route through a project
	// whose removal is still in flight.
	void (async () => {
		for (const slug of slugs) {
			await rpc("RemoveProject", { projectSlug: router ?? slug, slug });
		}
	})().catch(() => undefined);
	return true;
}

const toProjectInfoList = (
	projects: ProjectMutationResponse["projects"],
): ProjectInfo[] =>
	projects.map((project) => ({
		slug: project.slug,
		title: project.title,
		folders: project.folders,
		...(project.addedAt !== undefined ? { addedAt: project.addedAt } : {}),
		...(project.setupScript !== undefined
			? { setupScript: project.setupScript }
			: {}),
		...(project.sessionMode !== undefined
			? { sessionMode: project.sessionMode }
			: {}),
		...(project.color !== undefined ? { color: project.color } : {}),
		...(project.repositoryIdentities != null
			? { repositoryIdentities: project.repositoryIdentities }
			: {}),
		...(project.git != null ? { git: project.git } : {}),
		...(project.missing !== undefined ? { missing: project.missing } : {}),
		...(project.unavailableReason !== undefined
			? { unavailableReason: project.unavailableReason }
			: {}),
		...(project.clientCount != null
			? { clientCount: project.clientCount }
			: {}),
	}));

let following = false;
let generation = 0;
let fiber: Fiber.Fiber<void, never> | null = null;
let lastFocusRead = -Infinity;

function refreshUsageOnFocus(): void {
	if (document.visibilityState !== "visible") return;
	// The request is routed by project; the readings it refreshes are daemon-wide.
	const projectSlug = selection.scope?.project ?? getDraftProject();
	if (!projectSlug) return;
	const now = Date.now();
	if (now - lastFocusRead < 30_000) return;
	lastFocusRead = now;
	void runTransportEffect(
		rpcEffect("QuotaForAccounts", {
			projectSlug,
			originId: getBrowserClientId(),
		}).pipe(
			// A tab idle past the stale threshold closes its socket on this same
			// visibility change, so the first write can fail before the reconnect.
			Effect.retry({ times: 2, schedule: Schedule.spaced("1 second") }),
		),
	).catch(() => undefined);
}

/** A daemon that does not serve a feed yet answers with an unknown-tag defect;
 *  retrying it would never succeed, so the feed waits for the next daemon. */
const untilServed = <A, E>(feed: Stream.Stream<A, E>) =>
	feed.pipe(
		Stream.catchCause((cause) =>
			Failure.renderCause(cause).includes("Unknown request tag")
				? Stream.never
				: Stream.failCause(cause),
		),
	);

/**
 * Follow the daemon-global instance, usage, status, page tools and Browser Tab
 * feeds over the tab's one socket pair. None is project-scoped, so showing
 * another project's session must not re-follow: each new usage subscription
 * re-reads every account's limits.
 */
export function followDaemonLists(on: boolean): void {
	if (following === on) return;
	following = on;
	if (on) {
		document.addEventListener("visibilitychange", refreshUsageOnFocus);
		window.addEventListener("focus", refreshUsageOnFocus);
	} else {
		document.removeEventListener("visibilitychange", refreshUsageOnFocus);
		window.removeEventListener("focus", refreshUsageOnFocus);
	}
	const currentGeneration = ++generation;
	const old = fiber;
	fiber = null;
	const follow = <A extends object>(
		subscribe: () => Stream.Stream<A, WsRpcError>,
		apply: (list: A) => void,
	) =>
		Stream.runForEach(
			supervise(Stream.suspend(subscribe), () => undefined),
			(list) =>
				Effect.sync(() => {
					if (currentGeneration === generation) apply(list);
				}),
		);
	void (old ? runTransportEffect(Fiber.interrupt(old)) : Promise.resolve())
		.catch(() => undefined)
		.then(async () => {
			if (currentGeneration !== generation || !on) return;
			const runtime = await getRuntime();
			if (currentGeneration !== generation) return;
			const next = runtime.runFork(
				Effect.flatMap(WsRpcClients, (clients) =>
					Effect.flatMap(clients.forProject(""), ({ subscriptions, control }) =>
						Effect.all(
							[
								follow(subscriptions.instances, applyInstanceListResponse),
								follow(subscriptions.drafts, (rows) => {
									draftList.rows = rows;
								}),
								Stream.runForEach(
									supervise(
										Stream.suspend(subscriptions.usage),
										() => undefined,
									),
									({ readings }) =>
										Effect.gen(function* () {
											if (currentGeneration !== generation) return;
											applyUsageReadings(readings);
											// Reload the shared order after reconnect and each snapshot.
											yield* control("GetUsageLimitsSetting", {}).pipe(
												Effect.tap(({ usageLimits }) =>
													Effect.sync(() => {
														if (currentGeneration === generation)
															applyUsageLimitsSetting(usageLimits);
													}),
												),
												Effect.catch(() => Effect.void),
											);
										}),
								),
								follow(
									() => serverStatusFeed(subscriptions),
									applyServerStatus,
								),
								follow(subscriptions.daemonSettings, (settings) => {
									daemonSettings.settings = settings;
								}),
								follow(subscriptions.pageTools, (settings) => {
									pageTools.settings = settings;
								}),
								follow(
									() => untilServed(subscriptions.browserTabs()),
									({ tabs }) => {
										browserTabs.tabs = tabs;
									},
								),
							],
							{ concurrency: "unbounded", discard: true },
						),
					),
				),
			);
			if (currentGeneration === generation) fiber = next;
			else runtime.runFork(Fiber.interrupt(next));
		});
}
