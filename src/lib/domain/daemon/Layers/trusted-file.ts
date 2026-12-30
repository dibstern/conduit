import { constants } from "node:fs";
import { open } from "node:fs/promises";

const MAX_BYTES = 1024 * 1024;

/** The message is shown to the user, so it names the file by its role and never quotes it. */
export class UntrustedFile extends Error {}

/** Another account must not be able to write what Conduit is about to trust. */
const trustedOwner = (stat: { uid: number; mode: number }) =>
	(stat.uid === 0 || stat.uid === process.getuid?.()) &&
	(stat.mode & 0o022) === 0;

/** Reads a small file that only root or Conduit's own account can change. */
export async function readTrusted(path: string, name: string) {
	// Without O_NONBLOCK, opening a FIFO waits for a writer that may never come.
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NONBLOCK,
	).catch(() => {
		throw new UntrustedFile(`Conduit can't open the ${name}.`);
	});
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > MAX_BYTES)
			throw new UntrustedFile(`The ${name} isn't a regular file under 1 MB.`);
		if (!trustedOwner(stat))
			throw new UntrustedFile(
				`The ${name} must be owned by root or Conduit's account, and only its owner may write to it.`,
			);
		return await file.readFile("utf8");
	} finally {
		await file.close();
	}
}
