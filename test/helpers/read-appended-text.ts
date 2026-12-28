import { readFileSync } from "node:fs";

/**
 * The whole lines of a file another process may be appending to. On Linux a read can land inside
 * an append and return part of its last line.
 */
export const readAppendedText = (path: string): string => {
	const text = readFileSync(path, "utf8");
	return text.slice(0, text.lastIndexOf("\n") + 1);
};
