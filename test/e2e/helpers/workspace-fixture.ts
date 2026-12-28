import { writeFileSync } from "node:fs";
import { test as base, type Page } from "@playwright/test";
import { createReplayHarness, type ReplayHarness } from "./e2e-harness.js";
import { checkouts, serveCheckout, serveFiles } from "./environment-content.js";
import {
	environmentOptions,
	environmentTest,
	targetedInvite,
} from "./environment-harness.js";
import { attachedPhone } from "./physical-safari.js";
import { liveServe, privateServe } from "./private-serve.js";
import { startPeer } from "./tailnet-controller.js";
import { workspacePeer } from "./workspace-peer.js";

type Workspace = {
	a: ReplayHarness;
	udid?: string;
	host: Page;
	local: { origin: string; pin?: string };
	remote: { origin: string; pin?: string };
	sessionId: string;
	codex: string;
	command: ReturnType<typeof workspacePeer>;
	invite: () => Promise<string>;
};

const localTest = environmentTest.extend<{ workspace: Workspace }>({
	workspace: async ({ hosts, isMobile }, use, info) => {
		const { a, b } = hosts;
		const sessionId = decodeURIComponent(a.projectUrl.slice(3));
		if (!isMobile) serveFiles(info, a, b);
		await use({
			...hosts,
			sessionId,
			codex: info.outputPath("B", "codex"),
			command: workspacePeer(b, sessionId, info.outputDir, isMobile),
		});
	},
});
const serveTest = base.extend<{ workspace: Workspace }>({
	workspace: async ({ browser, isMobile }, use, info) => {
		const phone = process.env["CONDUIT_TEST_IPHONE"];
		const udid = phone ? attachedPhone(phone) : undefined;
		process.env["CONDUIT_TAILSCALE_BIN"] = "tailscale";
		checkouts(info, ["A"]);
		const a = await createReplayHarness(
			isMobile ? "chat-simple" : "advanced-diff",
			{ projectDir: info.outputPath("A", "project") },
		);
		const cleanup = new AsyncDisposableStack();
		cleanup.defer(() => a.stop());
		try {
			serveCheckout(info, "A", a);
			const local = await privateServe(a);
			cleanup.defer(local.stop);
			const remote = await startPeer(isMobile, local.origin);
			cleanup.defer(remote.stop);
			const host = await browser.newPage({
				viewport: { width: 1440, height: 900 },
				isMobile: false,
				hasTouch: false,
			});
			cleanup.defer(() => host.close());
			await use({
				...(udid && { udid }),
				a,
				local,
				remote,
				host,
				sessionId: remote.sessionId,
				codex: remote.codex,
				command: remote.command,
				invite: () => targetedInvite(host, local.origin),
			});
		} finally {
			await cleanup.disposeAsync();
		}
		writeFileSync(
			info.outputPath("proof.json"),
			JSON.stringify(
				{
					serve: true,
					distinctNodes: Boolean(process.env["CONDUIT_TEST_SSH"]),
					client: info.project.name,
					physicalSafari: Boolean(udid),
					offLan: "unverified",
					passed: info.status === "passed",
					cleanup: true,
				},
				null,
				2,
			),
		);
	},
});
export const workspaceTest = liveServe ? serveTest : localTest;
if (!liveServe) {
	localTest.use({
		...environmentOptions,
		projectFolders: true,
		workspaceJourney: true,
	});
	localTest.beforeEach(({ projectFolders }, info) => {
		if (projectFolders) checkouts(info);
	});
}
