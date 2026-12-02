// What Daemon Settings say when Chromium cannot start. Each row is a launch
// error as playwright-core words it (browser lines are repeated, dimmed, in
// its call log); test/e2e/linux-page-browser/ produces the first three from a
// real browser in a Linux container.
import { describe, expect, it } from "vitest";
import { launchFailureReason } from "../../../src/lib/page-browser/launch-failure.js";

const dim = (line: string) => `\u001b[2m  - ${line}\u001b[22m`;
/** A playwright-core launch error whose browser wrote `err` before exiting. */
const launchError = (err: ReadonlyArray<string>, browserLogs?: string) =>
	[
		"browserType.launch: Target page, context or browser has been closed",
		"Browser logs:",
		...(browserLogs === undefined
			? ["", "<launched> pid=7", ...err.map((line) => `[pid=7][err] ${line}`)]
			: [browserLogs]),
		"Call log:",
		dim("<launched> pid=7"),
		...err.map((line) => dim(`[pid=7][err] ${line}`)),
		dim("[pid=7] <process did exit: exitCode=127, signal=null>"),
	].join("\n");
const SANDBOX_BANNER =
	"Chromium sandboxing failed!\n================================\nTo avoid the sandboxing issue, do either of the following:";
const exe =
	"/home/u/.config/conduit/page-browser/159.0.8154.6/chrome-headless-shell";

describe("launchFailureReason", () => {
	it.each([
		[
			"names a missing library and the package that provides it",
			launchError([
				`${exe}: error while loading shared libraries: libnss3.so: cannot open shared object file: No such file or directory`,
			]),
			"Chromium can’t start: libnss3.so is missing. Install it (apt install libnss3), then retry.",
		],
		[
			"names a missing library it knows no package for, without guessing one",
			launchError([
				`${exe}: error while loading shared libraries: libfuture.so.9: cannot open shared object file: No such file or directory`,
			]),
			"Chromium can’t start: libfuture.so.9 is missing. Install the package that provides it, then retry.",
		],
		[
			"explains blocked user namespaces when the sandbox cannot start",
			launchError(
				[
					"[1202/101010.123:FATAL:zygote_host_impl_linux.cc(127)] No usable sandbox! Update your kernel or see https://crbug.com/357670.",
				],
				SANDBOX_BANNER,
			),
			"Chromium can’t start: its sandbox needs unprivileged user namespaces, and this machine or container blocks them. Allow them, or run conduit outside a restricted container, then retry.",
		],
		[
			"tells a root user to run conduit as a regular user, since the sandbox refuses root",
			launchError(
				[
					"[1202/101010.123:ERROR:zygote_host_impl_linux.cc(101)] Running as root without --no-sandbox is not supported. See https://crbug.com/638180.",
				],
				SANDBOX_BANNER,
			),
			"Chromium can’t start: its sandbox won’t run as root. Run conduit as a regular user, then retry.",
		],
		[
			"names both package names where newer releases renamed it",
			launchError([
				`${exe}: error while loading shared libraries: libasound.so.2: cannot open shared object file: No such file or directory`,
			]),
			"Chromium can’t start: libasound.so.2 is missing. Install it (apt install libasound2, or libasound2t64 on newer releases), then retry.",
		],
		[
			"quotes the browser's last error line otherwise, without colour codes, process ids or the stack trace after it",
			launchError([
				"[1202/101010.100:ERROR:bus.cc(407)] Failed to connect to the bus",
				"[1202/101010.200:FATAL:platform_font.cc(52)] Check failed: InitFontConfig()",
				"#0 0x55d5c2a1b2a9 base::debug::CollectStackTrace()",
				"#1 0x55d5c2a0f1e3 base::debug::StackTrace::StackTrace()",
				"Crash keys:",
				'  "switch-1" = "--headless"',
				"[end of stack trace]",
			]),
			"Chromium can’t start: [1202/101010.200:FATAL:platform_font.cc(52)] Check failed: InitFontConfig()",
		],
		[
			"quotes playwright's own first line when the browser wrote nothing",
			"browserType.launch: Failed to launch chromium because executable doesn't exist at /opt/chrome\nCall log:\n" +
				dim("<launching> /opt/chrome"),
			"Chromium can’t start: Failed to launch chromium because executable doesn't exist at /opt/chrome",
		],
	])("%s", (_, error, reason) => {
		expect(launchFailureReason(error)).toBe(reason);
	});
});
