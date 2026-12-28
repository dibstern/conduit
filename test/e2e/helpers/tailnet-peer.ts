// Invoked by the controller locally or over a host-key-verified SSH pipe.
// End of stdin is also the teardown signal if the controller goes away.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createReplayHarness } from "./e2e-harness.js";
import { checkouts, serveCheckout } from "./environment-content.js";
import { privateServe } from "./private-serve.js";
import { type Command, workspacePeer } from "./workspace-peer.js";

let stage = "startup";
const reply = (value: unknown) =>
	process.stdout.write("CONDUIT_FIXTURE " + JSON.stringify(value) + "\n");
async function run() {
	if (process.stdin.isTTY || process.stdout.isTTY)
		throw new Error("Requires a private control pipe");
	process.env["CONDUIT_TAILSCALE_BIN"] = "tailscale";
	process.env["CONDUIT_CODEX_BINARY"] = "/nonexistent/conduit-e2e/codex";
	process.env["NODE_ENV"] = "test";
	const input = createInterface({ input: process.stdin });
	const folder = mkdtempSync(join(tmpdir(), "conduit-serve-b-"));
	const paths = { outputPath: (...parts: string[]) => join(folder, ...parts) };
	const mobile = process.argv[2] === "phone";
	const timer = setTimeout(() => input.close(), 300_000);
	const lines = input[Symbol.asyncIterator]();
	try {
		stage = "build";
		const { sourceHash } = JSON.parse(
			readFileSync("dist/build-ready.json", "utf8"),
		);
		stage = "daemon";
		checkouts(paths, ["B"]);
		const b = await createReplayHarness(
			mobile ? "chat-simple" : "advanced-diff",
			{ projectDir: paths.outputPath("B", "project") },
		);
		try {
			const sessionId = decodeURIComponent(b.projectUrl.slice(3));
			serveCheckout(paths, "B", b);
			const command = workspacePeer(b, sessionId, folder, mobile);
			stage = "serve";
			const site = await privateServe(b);
			try {
				stage = "commands";
				reply({
					origin: site.origin,
					pin: site.pin,
					sessionId,
					sourceHash,
					codex: paths.outputPath("B", "codex"),
				});
				for await (const line of lines) {
					const { cmd, active } = JSON.parse(line) as {
						cmd: Command;
						active?: string;
					};
					reply(await command(cmd, active));
				}
			} finally {
				stage = "cleanup";
				site.stop();
			}
		} finally {
			await b.stop();
		}
	} finally {
		clearTimeout(timer);
		input.close();
		rmSync(folder, { recursive: true, force: true });
	}
}
run().then(
	() => process.exit(0),
	() => {
		reply({ failure: stage });
		process.exitCode = 1;
	},
);
