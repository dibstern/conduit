// Runs entirely in Chromium, against two production daemons. No test
// hooks are added to the frontend build or to the server's access check.
import { Deferred, Effect, Stream } from "effect";
import { BrowserTabId } from "../../../src/lib/contracts/browser.js";
import {
	loadAttachment,
	navigatePage,
	openViewer,
} from "../../../src/lib/frontend/transport/environment-resources.js";
import {
	acceptInvitation,
	machines,
	pairing,
	proposeInvitation,
} from "../../../src/lib/frontend/transport/environments.svelte.js";
import { runTransportEffect } from "../../../src/lib/frontend/transport/runtime.js";

const projectSlug = "e2e-replay";
const originId = "transport-probe";
const host = () => {
	const machine = Array.from(machines.values())[0];
	if (!machine) throw new Error("No remote machine");
	return machine;
};
const proof = {
	async pair(url: string) {
		proposeInvitation(url);
		await acceptInvitation();
		if (pairing.error) throw new Error(pairing.error);
	},
	phase() {
		return host().phase;
	},
	async terminal() {
		const sockets = await host().forProject(projectSlug);
		return runTransportEffect(
			Effect.gen(function* () {
				yield* sockets.control("CreatePty", { projectSlug, originId });
				const list = yield* sockets.control("ListPtys", {
					projectSlug,
					originId,
				});
				const ptyId = list.ptys[0]?.id;
				if (!ptyId) return false;
				const seen = yield* Deferred.make<void>();
				let buffer = "";
				const output = Stream.runForEach(
					sockets.subscriptions.ptys(),
					(event) =>
						Effect.gen(function* () {
							if (event._tag === "output" && event.ptyId === ptyId)
								buffer += event.data;
							if (event._tag === "snapshot")
								buffer =
									event.rows.find((row) => row.pty.id === ptyId)?.scrollback ??
									"";
							if (buffer.includes("workstation"))
								yield* Deferred.succeed(seen, undefined);
						}),
				);
				return yield* Effect.scoped(
					Effect.gen(function* () {
						yield* output.pipe(Effect.forkScoped({ startImmediately: true }));
						yield* sockets.control("PtyInput", {
							projectSlug,
							ptyId,
							data: "printf 'work%s\\n' station\r",
						});
						yield* Deferred.await(seen).pipe(Effect.timeout("10 seconds"));
						return true;
					}),
				).pipe(
					Effect.ensuring(
						sockets
							.control("ClosePty", { projectSlug, ptyId })
							.pipe(Effect.ignore),
					),
				);
			}),
		);
	},
	async viewer(id: string) {
		const socket = await openViewer(host(), BrowserTabId.make(id), "full");
		socket.addEventListener("close", () => {
			viewerClosed = true;
		});
		return new Promise<boolean>((resolve) => {
			socket.addEventListener("message", () => resolve(true), { once: true });
			socket.addEventListener("close", () => resolve(false), { once: true });
		});
	},
	closed() {
		return viewerClosed;
	},
	async attachment(hash: string) {
		const blob = await loadAttachment(host(), projectSlug, hash);
		return blob.text();
	},
	async page(hash: string) {
		const frame = document.createElement("iframe");
		frame.sandbox.add("allow-scripts", "allow-forms");
		document.body.append(frame);
		window.addEventListener("message", (event) => {
			if (
				event.source === frame.contentWindow &&
				event.data === "paired-render" &&
				event.origin === "null"
			)
				frame.dataset["ready"] = "true";
		});
		await navigatePage(host(), frame, projectSlug, hash);
	},
};
let viewerClosed = false;
declare global {
	interface Window {
		transportProof: typeof proof;
	}
}
window.transportProof = proof;
