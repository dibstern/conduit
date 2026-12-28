import { createServer } from "node:net";

/**
 * A free port whose successor is free too, below the ephemeral ranges (32768
 * up on Linux, 49152 up on macOS), so a parallel test's port-0 bind takes
 * neither before the server binds them.
 */
export async function freePortPair(): Promise<number> {
	const free = (port: number) =>
		new Promise<boolean>((resolve) => {
			const probe = createServer();
			probe.once("error", () => resolve(false));
			probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
		});
	for (;;) {
		const port = 20_000 + Math.floor(Math.random() * 12_000);
		if ((await free(port)) && (await free(port + 1))) return port;
	}
}
