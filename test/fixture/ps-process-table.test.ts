/**
 * The ps adapter's scans, run over stand-in ps and lsof that are all PATH holds. The ways a scan can
 * go wrong, each checked below:
 * 1. A ps line that does not read as pid, ppid, pgid, stat and start would drop a process.
 * 2. Stderr, or an exit status the scan does not allow, would pass off part of a table as all of it.
 * 3. A command that cannot start (no lsof installed) would read as nothing listening.
 * 4. lsof exits 1 when nothing listens: that is an empty map, not a failure.
 * 5. An exit 1 with output is a failure, not a listing.
 * 6. A wildcard listener must read as the loopback of its family, and an IPv6 host without brackets.
 * 7. An lsof line other than p, f, t or n, an n before any p, or an n with no port must fail.
 * 8. A pid gone before details (ps and lsof exit 1) is left out, not a failure.
 * 9. The environment is what ps -E appends after the command; a repeated name keeps its first value.
 * 10. cwd and stdout are lsof's paths for cwd and fd 1; a pipe names neither.
 * 11. A group listing that fails is unknown membership (undefined), never an empty group.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { makePsProcessAdapter } from "../../src/lib/provider/runner/process-table.js";

type Reply = {
	readonly stdout?: string;
	readonly stderr?: string;
	readonly code?: number;
};

const dirs: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

/** Makes PATH hold only these commands; each answers the first `case` pattern its arguments match. */
function onPath(
	commands: Record<string, readonly (readonly [pattern: string, Reply])[]>,
) {
	const dir = mkdtempSync(join(tmpdir(), "conduit-ps-"));
	dirs.push(dir);
	const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
	for (const [name, cases] of Object.entries(commands))
		writeFileSync(
			join(dir, name),
			[
				"#!/bin/sh",
				'case "$*" in',
				...cases.map(
					([pattern, { stdout = "", stderr = "", code = 0 }]) =>
						`${pattern}) printf %s ${quote(stdout)}; printf %s ${quote(stderr)} >&2; exit ${code} ;;`,
				),
				"esac",
				"exit 2",
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
	vi.stubEnv("PATH", dir);
}

const failure = <A>(scan: Effect.Effect<A, { readonly reason: string }>) =>
	Effect.runPromise(Effect.flip(scan)).then(({ reason }) => reason);

it("ps lists every process, and a line it cannot read or any stderr fails the listing", async () => {
	const adapter = makePsProcessAdapter();
	onPath({
		ps: [
			[
				"*lstart=*",
				{
					stdout: [
						"   10     1    10 Ss   Mon Jan  1 00:00:00 2024",
						"   11    10    10 Z+   Mon Jan  1 00:00:01 2024",
						"   12     1    12 S    Mon Jan  1 00:00:02 2024",
						"",
					].join("\n"),
				},
			],
		],
	});
	const listed = await Effect.runPromise(adapter.list());
	expect(listed).toEqual(
		new Map([
			[
				10,
				{
					state: "running",
					ppid: 1,
					pgid: 10,
					startTime: "Mon Jan  1 00:00:00 2024",
				},
			],
			[
				11,
				{
					state: "zombie",
					ppid: 10,
					pgid: 10,
					startTime: "Mon Jan  1 00:00:01 2024",
				},
			],
			[
				12,
				{
					state: "running",
					ppid: 1,
					pgid: 12,
					startTime: "Mon Jan  1 00:00:02 2024",
				},
			],
		]),
	);
	expect([...((await Effect.runPromise(adapter.group(10))) ?? [])]).toEqual(
		[...listed].filter(([pid]) => pid !== 12),
	);

	onPath({ ps: [["*lstart=*", { stdout: "   10     1    10 Ss\n" }]] });
	expect(await failure(adapter.list())).toBe("ps line    10     1    10 Ss");
	expect(await Effect.runPromise(adapter.group(10))).toBeUndefined();

	onPath({
		ps: [
			[
				"*lstart=*",
				{
					stdout: "   10     1    10 Ss   Mon Jan  1 00:00:00 2024\n",
					stderr: "ps: some rows skipped",
				},
			],
		],
	});
	expect(await failure(adapter.list())).toBe(
		"ps failed: ps: some rows skipped",
	);
});

it("lsof listening sockets: none is empty, a wildcard is loopback, and anything unreadable fails", async () => {
	const adapter = makePsProcessAdapter();
	onPath({ lsof: [["*LISTEN*", { code: 1 }]] });
	expect(await Effect.runPromise(adapter.listening())).toEqual(new Map());

	onPath({
		lsof: [
			[
				"*LISTEN*",
				{
					stdout: [
						"p10",
						"f5",
						"tIPv4",
						"n*:8080",
						"f6",
						"tIPv6",
						"n*:8081",
						"f7",
						"tIPv6",
						"n[::1]:8082",
						"p11",
						"f3",
						"tIPv4",
						"n127.0.0.1:8083",
						"",
					].join("\n"),
				},
			],
		],
	});
	expect(await Effect.runPromise(adapter.listening())).toEqual(
		new Map([
			[
				10,
				[
					{ port: 8080, host: "127.0.0.1" },
					{ port: 8081, host: "::1" },
					{ port: 8082, host: "::1" },
				],
			],
			[11, [{ port: 8083, host: "127.0.0.1" }]],
		]),
	);

	for (const [reply, reason] of [
		[{ stdout: "p10\n", code: 1 }, "lsof failed: Command failed"],
		[{ stdout: "p10\nx1\n" }, "lsof line x1"],
		[{ stdout: "n*:8080\n" }, "lsof line n*:8080"],
		[{ stdout: "p10\nn*:http\n" }, "lsof line n*:http"],
		[{ stdout: "p10\nnlocalhost\n" }, "lsof line nlocalhost"],
	] as const) {
		onPath({ lsof: [["*LISTEN*", reply]] });
		expect(await failure(adapter.listening())).toMatch(reason);
	}

	onPath({});
	expect(await failure(adapter.listening())).toMatch(/^lsof failed: .*ENOENT/);
});

it("ps and lsof details: the environment after the command, paths from lsof, gone pids left out", async () => {
	const adapter = makePsProcessAdapter();
	const lsof = [
		[
			"*cwd,1*",
			{
				stdout: [
					"p10",
					"fcwd",
					"n/work",
					"f1",
					"n/tmp/out.log",
					"p12",
					"fcwd",
					"n/",
					"f1",
					"npipe",
					"",
				].join("\n"),
				code: 1,
			},
		],
	] as const;
	onPath({
		ps: [
			[
				`*"E -o"*|*" e -o"*`,
				{
					stdout: "   10 node server.js A=1 CONDUIT_SESSION_ID=s1 A=2 =bad\n",
					code: 1,
				},
			],
			["*command=*", { stdout: "   10 node server.js\n   12 sh\n", code: 1 }],
		],
		lsof,
	});
	expect(await Effect.runPromise(adapter.details([10, 11, 12]))).toEqual(
		new Map([
			[
				10,
				{
					command: "node server.js",
					environment: new Map([
						["A", "1"],
						["CONDUIT_SESSION_ID", "s1"],
					]),
					cwd: "/work",
					stdout: "/tmp/out.log",
				},
			],
			[12, { command: "sh", environment: new Map(), cwd: "/" }],
		]),
	);

	onPath({ ps: [["*command=*", { code: 2 }]], lsof });
	expect(await failure(adapter.details([10]))).toMatch(/^ps failed: /);
});
