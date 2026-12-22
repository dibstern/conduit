// Dev-only Vite plugin behind /formal-charts.html: draws every TLA+ model in .agents/skills with
// pstack's statechart tool, redraws a skill's charts when its files change, and reports each
// skill's drift (covered source changed since its SKILL.md sync commit, as verify-formal.sh does).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "vite";

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, "..");
const SKILLS = join(ROOT, ".agents/skills");
const CACHE = join(ROOT, "node_modules/.cache/formal-charts");

/** One drawing per model. `prepare` writes the spec and config into a new folder first. */
const MODELS: ReadonlyArray<{
	skill: string;
	spec: string;
	config: string;
	view: string;
	prepare?: string;
}> = [
	{
		skill: "verify-daemon-lifecycle",
		spec: "ForegroundShutdown.tla",
		config: "ForegroundShutdown.cfg",
		view: "ForegroundShutdownView.mjs",
	},
	{
		skill: "verify-daemon-lifecycle",
		spec: "KeeperLink.tla",
		config: "KeeperLink.cfg",
		view: "KeeperLinkView.mjs",
	},
	{
		skill: "verify-daemon-lifecycle",
		spec: "KeeperReplace.tla",
		config: "KeeperReplace.cfg",
		view: "KeeperReplaceView.mjs",
	},
	{
		skill: "verify-daemon-lifecycle",
		spec: "ProjectWakes.tla",
		config: "ProjectWakes.cfg",
		view: "ProjectWakesView.mjs",
	},
	{
		skill: "verify-event-delivery",
		spec: "FeedGrants.tla",
		config: "FeedGrants.cfg",
		view: "feed-grants.view.mjs",
	},
	{
		skill: "verify-event-delivery",
		spec: "HistoryPaging.tla",
		config: "HistoryPaging.cfg",
		view: "history-paging.view.mjs",
	},
	{
		skill: "verify-event-delivery",
		spec: "RunEndedBus.tla",
		config: "RunEndedBus.cfg",
		view: "run-ended-bus.view.mjs",
	},
	{
		skill: "verify-interactions",
		spec: "PermissionAnswer.tla",
		config: "PermissionAnswer.cfg",
		view: "view.mjs",
	},
	{
		skill: "verify-persistence-history",
		spec: "HeadMoveFiles.tla",
		config: "HeadMoveFiles.cfg",
		view: "view.mjs",
	},
	{
		skill: "verify-provider-ingestion",
		spec: "OpenCodeIngestion.tla",
		config: "Chart.cfg",
		view: "view.mjs",
	},
	{
		skill: "verify-run-execution",
		spec: "RunExecution.tla",
		config: "control.cfg",
		view: "view.mjs",
		prepare: "sync-guards.mjs",
	},
	{
		skill: "verify-session-status",
		spec: "SessionStatus.tla",
		config: "Chart.cfg",
		view: "view.mjs",
	},
	{
		skill: "verify-steer-placement",
		spec: "SteerPlacement.tla",
		config: "Chart.cfg",
		view: "view.mjs",
	},
	{
		skill: "verify-terminals-browser",
		spec: "ServerGate.tla",
		config: "ServerGateChart.cfg",
		view: "view.mjs",
	},
];

type Chart = (typeof MODELS)[number] & {
	state: "queued" | "drawing" | "ready" | "failed";
	mermaid: string | null;
	report: string | null;
	error: string | null;
	/** What `prepare` printed when it exited non-zero, e.g. a guard it no longer finds in the code. */
	note: string | null;
};

const children = (dir: string): string[] =>
	existsSync(dir) ? readdirSync(dir) : [];

/** The statechart skill's own lookup: $STATECHART, else the newest installed pstack. */
function findTool(): string | null {
	if (process.env["STATECHART"]) return process.env["STATECHART"];
	const instances = join(homedir(), ".ccs/instances");
	const configDirs = [
		process.env["CLAUDE_CONFIG_DIR"],
		join(homedir(), ".claude"),
		...children(instances).map((name) => join(instances, name)),
	].filter((dir): dir is string => Boolean(dir));
	const found = configDirs.flatMap((dir) => {
		const cache = join(dir, "plugins/cache");
		return children(cache).flatMap((market) =>
			children(join(cache, market, "pstack")).map((version) => ({
				version,
				path: join(
					cache,
					market,
					"pstack",
					version,
					"skills/statechart/scripts/statechart",
				),
			})),
		);
	});
	const newest = found
		.filter((tool) => existsSync(tool.path))
		.sort((a, b) =>
			b.version.localeCompare(a.version, undefined, { numeric: true }),
		);
	return newest[0]?.path ?? null;
}

function coverage(skill: string): { sync: string | null; covered: string[] } {
	const doc = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
	return {
		sync: /Sync commit: [*`]*([0-9a-f]{7,40})/.exec(doc)?.[1] ?? null,
		covered: [
			...new Set(doc.match(/src\/[A-Za-z0-9_./-]+\.(?:ts|svelte|mjs)/g)),
		],
	};
}

/** Covered files changed since the sync commit, uncommitted edits included; null when unknown. */
async function drift(skill: string): Promise<string[] | null> {
	const { sync, covered } = coverage(skill);
	if (!sync || covered.length === 0) return null;
	return run("git", ["diff", "--name-only", sync, "--", ...covered], {
		cwd: ROOT,
	}).then(
		({ stdout }) => stdout.split("\n").filter(Boolean),
		() => null,
	);
}

/** Draws one chart, reusing an earlier drawing of the same inputs from CACHE. */
async function draw(
	chart: Chart,
	tool: string,
): Promise<Pick<Chart, "mermaid" | "report" | "note">> {
	const skillDir = join(SKILLS, chart.skill);
	const scratch = mkdtempSync(join(tmpdir(), "formal-charts-"));
	try {
		const cwd = join(scratch, "in");
		// Exiting non-zero can still leave a model worth drawing; only a missing config stops the draw.
		const note = chart.prepare
			? await run(process.execPath, [join(skillDir, chart.prepare), cwd], {
					cwd: ROOT,
				}).then(
					() => null,
					(error: { stdout?: string; message: string }) =>
						error.stdout || error.message,
				)
			: null;
		// Draw from a copy, so an edit mid-draw can't land in the cache under the old inputs' key.
		// force: false keeps what prepare wrote; it needs an empty folder, so it runs first.
		cpSync(skillDir, cwd, { recursive: true, force: false });
		if (!existsSync(join(cwd, chart.config)))
			throw new Error(note ?? `${chart.config} is missing`);
		const view = join(cwd, chart.view);
		const key = createHash("sha256")
			.update(tool)
			.update(readFileSync(view))
			.update(readFileSync(join(cwd, chart.config)));
		for (const file of children(cwd)
			.filter((name) => name.endsWith(".tla"))
			.sort())
			key.update(file).update(readFileSync(join(cwd, file)));
		const cached = join(CACHE, key.digest("hex").slice(0, 24));
		if (!existsSync(join(cached, "report.md"))) {
			const out = join(scratch, "out");
			// A model that breaks a rule or outgrows the chart still writes report.md; keep that.
			const failure = await run(
				tool,
				[chart.spec, "--config", chart.config, "--view", view, "--out", out],
				{
					cwd,
					timeout: 600_000,
				},
			).then(
				() => null,
				(error: { stderr?: string; message: string }) =>
					error.stderr || error.message,
			);
			if (!existsSync(join(out, "report.md")))
				throw new Error(failure ?? "statechart wrote no report.md");
			mkdirSync(cached, { recursive: true });
			cpSync(out, cached, { recursive: true });
		}
		const read = (name: string) =>
			existsSync(join(cached, name))
				? readFileSync(join(cached, name), "utf8")
				: null;
		return { mermaid: read("chart.mmd"), report: read("report.md"), note };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export function formalCharts(): Plugin {
	return {
		name: "formal-charts",
		apply: "serve",
		configureServer(server) {
			const tool = findTool();
			const charts: Chart[] = MODELS.map((model) => ({
				...model,
				state: "queued",
				mermaid: null,
				report: null,
				error: null,
				note: null,
			}));
			// Nothing draws until the page first asks, so dev:all pays nothing when it stays closed.
			let started = false;
			let draining = false;
			const publish = () =>
				server.ws.send({ type: "custom", event: "formal-charts:update" });

			const drain = async () => {
				if (!tool || draining) return;
				draining = true;
				for (
					let chart = charts.find((c) => c.state === "queued");
					chart;
					chart = charts.find((c) => c.state === "queued")
				) {
					const current = chart;
					current.state = "drawing";
					publish();
					const result = await draw(current, tool).then(
						(drawn) => ({ ...drawn, error: null }),
						(error: Error) => ({ error: error.message }),
					);
					Object.assign(current, result);
					// A change during the draw queued it again: leave it queued so the loop redraws it.
					if (current.state === "drawing")
						current.state = result.error ? "failed" : "ready";
					publish();
				}
				draining = false;
			};
			const requeue = (skills: Set<string>, onlyPrepared = false) => {
				for (const chart of charts)
					if (skills.has(chart.skill) && (!onlyPrepared || chart.prepare))
						chart.state = "queued";
				if (started) void drain();
				publish();
			};

			const skills = [...new Set(MODELS.map((model) => model.skill))];
			const watchCovered = () =>
				server.watcher.add(
					skills.flatMap((skill) =>
						coverage(skill).covered.map((path) => join(ROOT, path)),
					),
				);
			server.watcher.add(SKILLS);
			watchCovered();
			server.watcher.on("all", (_event, file) => {
				const inSkills = relative(SKILLS, file);
				if (!inSkills.startsWith("..")) {
					const skill = inSkills.split(sep)[0] ?? "";
					if (!skills.includes(skill)) return;
					watchCovered();
					return requeue(new Set([skill]));
				}
				const path = relative(ROOT, file);
				const touched = skills.filter((skill) =>
					coverage(skill).covered.includes(path),
				);
				// Drift is read per request; only a chart drawn from the source itself redraws.
				if (touched.length > 0) requeue(new Set(touched), true);
			});

			server.middlewares.use("/__formal-charts", (_req, res) => {
				if (!started) {
					started = true;
					void drain();
				}
				Promise.all(
					skills.map(async (skill) => ({
						skill,
						sync: coverage(skill).sync,
						drift: await drift(skill),
						charts: charts.filter((chart) => chart.skill === skill),
					})),
				).then(
					(body) => {
						res.setHeader("content-type", "application/json");
						res.end(JSON.stringify({ tool, skills: body }));
					},
					(error: Error) => {
						res.statusCode = 500;
						res.end(error.message);
					},
				);
			});
		},
	};
}
