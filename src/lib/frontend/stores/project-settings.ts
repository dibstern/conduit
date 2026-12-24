// The attached project's settings and live facts (browser count, OpenCode
// upstream state), fed by its SubscribeProjectSettings stream.
// Each fact lands in the store that already owns it, so a change made in
// another tab, or by the CLI, shows here with no refetch.

import { Effect, Fiber, Stream } from "effect";
import { getRuntime, runTransportEffect } from "../transport/runtime.js";
import { WsRpcClients } from "../transport/shared-client.js";
import { supervise } from "../transport/supervise.js";
import type { ProjectSetting } from "../transport/ws-rpc.js";
import { handleClaudeSettingsInfo } from "./claude-settings.svelte.js";
import {
	applyDefaultPermissionMode,
	applyDefaultSessionMode,
	applyTitleGeneration,
	handleDefaultModelInfo,
	handleHarnessDefaults,
	handleModelList,
	handleVisibilityInfo,
} from "./discovery.svelte.js";
import { ownerOf, projectSockets } from "./environment-session.svelte.js";
import { projectState } from "./project-state.svelte.js";
import { selection } from "./selection.svelte.js";
import { setClientCount, uiState } from "./ui.svelte.js";

function applyTerminalKeys(
	project: string,
	setting: Extract<ProjectSetting, { _tag: "terminalKeys" }>,
) {
	const terminal = ownerOf(project)?.settings ?? projectState;
	terminal.terminalKeys = setting.terminalKeys;
	terminal.terminalKeysRevision++;
}
export const applyProjectSetting = (
	setting: ProjectSetting,
	project = selection.scope?.project ?? "",
): void => {
	switch (setting._tag) {
		case "defaultModel":
			handleDefaultModelInfo(setting);
			break;
		case "harnessDefaults":
			handleHarnessDefaults(setting);
			break;
		case "titleGeneration":
			applyTitleGeneration(setting);
			break;
		case "visibility":
			handleVisibilityInfo(setting);
			break;
		case "defaultPermissionMode":
			applyDefaultPermissionMode(setting.mode);
			break;
		case "defaultSessionMode":
			applyDefaultSessionMode(setting.mode);
			break;
		case "terminalKeys":
			applyTerminalKeys(project, setting);
			break;
		case "claudeSettings":
			handleClaudeSettingsInfo(setting);
			break;
		case "clientCount":
			setClientCount(setting.count);
			break;
		case "opencodeConnection":
			uiState.opencodeConnections[setting.instanceId] = setting.status;
			break;
		case "providerModels":
			handleModelList(setting, project);
			break;
	}
};

let viewed: string | null = null;
let generation = 0;
let fiber: Fiber.Fiber<void, never> | null = null;

/** Follow `project`'s settings until the attached project moves; `null` stops. */
export function viewProjectSettings(project: string | null): void {
	if (viewed === project) return;
	viewed = project;
	const currentGeneration = ++generation;
	const old = fiber;
	fiber = null;
	void (old ? runTransportEffect(Fiber.interrupt(old)) : Promise.resolve())
		.catch(() => undefined)
		.then(async () => {
			if (currentGeneration !== generation || !project) return;
			const runtime = await getRuntime();
			if (currentGeneration !== generation) return;
			const next = runtime.runFork(
				Effect.flatMap(WsRpcClients, (clients) =>
					Effect.flatMap(
						projectSockets(clients, project),
						({ subscriptions }) =>
							Stream.runForEach(
								supervise(
									Stream.suspend(() => subscriptions.projectSettings()),
									() => undefined,
								),
								(envelope) =>
									Effect.sync(() => {
										if (currentGeneration !== generation) return;
										if (envelope._tag === "snapshot")
											envelope.rows.forEach((setting) => {
												applyProjectSetting(setting, project);
											});
										if (envelope._tag === "upsert")
											applyProjectSetting(envelope.item, project);
									}),
							),
					),
				),
			);
			if (currentGeneration === generation) fiber = next;
			else runtime.runFork(Fiber.interrupt(next));
		});
}
