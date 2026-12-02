// Why Chromium could not start, said as what to fix. Reads a playwright-core
// launch error, which quotes each line the browser wrote to stderr after a
// `[pid=N][err] ` prefix.

import { stripVTControlCharacters } from "node:util";
import { PAGE_BROWSER_LIBRARY_PACKAGES } from "../contracts/page-constants.js";

const MISSING_LIBRARY = /error while loading shared libraries: ([^:\s]+)/;
const AS_ROOT = /Running as root without --no-sandbox/;
// Chromium's "No usable sandbox!", or the banner playwright-core prints in its place.
const NO_SANDBOX =
	/No usable sandbox|Chromium sandboxing failed|crbug\.com\/357670/;
// A line Chromium logged at ERROR or FATAL, such as `[1202/101010.200:FATAL:
// platform_font.cc(52)] Check failed: …`, not the stack trace it prints after one.
const BROWSER_ERROR =
	/\[pid=\d+\]\[err\] (\[[^\]\n]*:(?:ERROR|FATAL):[^\]\n]*\] .*)/g;

export const launchFailureReason = (error: string): string => {
	const library = MISSING_LIBRARY.exec(error)?.[1];
	if (library !== undefined) {
		const pkg = PAGE_BROWSER_LIBRARY_PACKAGES[library];
		const install =
			pkg === undefined
				? "Install the package that provides it"
				: `Install it (apt install ${pkg})`;
		return `Chromium can’t start: ${library} is missing. ${install}, then retry.`;
	}
	if (AS_ROOT.test(error))
		return "Chromium can’t start: its sandbox won’t run as root. Run conduit as a regular user, then retry.";
	if (NO_SANDBOX.test(error))
		return "Chromium can’t start: its sandbox needs unprivileged user namespaces, and this machine or container blocks them. Allow them, or run conduit outside a restricted container, then retry.";
	const plain = stripVTControlCharacters(error);
	const lastBrowserError = [...plain.matchAll(BROWSER_ERROR)].at(-1)?.[1];
	const detail =
		lastBrowserError ??
		(plain.split("\n", 1)[0] ?? "").replace(/^browserType\.launch: /, "");
	return `Chromium can’t start: ${detail}`;
};
