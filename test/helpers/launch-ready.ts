import { vi } from "vitest";
import { sendRpcRequest } from "../../src/lib/daemon/daemon-rpc-client.js";

/**
 * CreateSession returns after the launch's first commit; a workspace launch
 * prepares its folder afterwards. Resolves with the session's row once its
 * launch is ready. A launch that fails deletes its row, so this then times out.
 */
export const launchReady = (
	socket: string,
	projectSlug: string,
	sessionId: string,
) =>
	// test-waits-allow polling: this socket has no session feed, so the ready commit is read back.
	vi.waitFor(
		async () => {
			const row = (
				await sendRpcRequest(socket, {
					_tag: "ListDaemonSessions",
					scope: projectSlug,
				})
			).sessions.find(({ id }) => id === sessionId);
			if (row?.launch?.phase !== "ready")
				throw new Error(
					`Launch of ${sessionId} is ${row?.launch?.phase ?? "gone"}`,
				);
			return row;
		},
		{ timeout: 60_000, interval: 100 },
	);
