// Runs the real Keeper over the scripted fake daemon: keeper-fixture.ts <socket path>.
import { fileURLToPath } from "node:url";
import { runKeeper } from "../../src/lib/keeper/keeper.js";

const [socketPath] = process.argv.slice(2);
if (!socketPath) throw new Error("keeper-fixture needs the CLI socket path");
process.exit(
	await runKeeper({
		socketPath,
		daemon: {
			modulePath: fileURLToPath(
				new URL("./fake-daemon-process.mjs", import.meta.url),
			),
			args: [],
		},
		stderr: process.stderr,
	}),
);
