// Where Chrome for Testing publishes chrome-headless-shell and how its
// archives are laid out.

export const CHROME_FOR_TESTING_DOWNLOADS =
	"https://storage.googleapis.com/chrome-for-testing-public";

const PLATFORMS: Readonly<Record<string, string>> = {
	"darwin-arm64": "mac-arm64",
	"darwin-x64": "mac-x64",
	"linux-arm64": "linux-arm64",
	"linux-x64": "linux64",
	"win32-ia32": "win32",
	// Windows on Arm runs the x64 build under emulation.
	"win32-arm64": "win64",
	"win32-x64": "win64",
};

/** The Chrome for Testing platform for this host, or undefined when it publishes none. */
export const chromeForTestingPlatform = (
	platform: NodeJS.Platform,
	arch: NodeJS.Architecture,
): string | undefined => PLATFORMS[`${platform}-${arch}`];

export const archiveUrl = (base: string, version: string, platform: string) =>
	`${base}/${version}/${platform}/chrome-headless-shell-${platform}.zip`;

/** Path of the executable inside an extracted archive, "/"-separated. */
export const executableInArchive = (platform: string) =>
	`chrome-headless-shell-${platform}/chrome-headless-shell${platform.startsWith("win") ? ".exe" : ""}`;
