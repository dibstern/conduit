// Print the model catalog and bundled Claude Code version a Claude Agent SDK
// build advertises, using the caller's real login.
// Usage: node claude-catalog.mjs <path to that SDK's sdk.mjs>
const { query } = await import(process.argv[2]);
const q = query({
	prompt: (async function* () {})(),
	options: { cwd: "/tmp" },
});
const init = await q.initializationResult();
console.log(
	JSON.stringify({
		claudeCodeVersion: init.claude_code_version ?? null,
		// An alias such as "opus" can resolve to a model no entry names outright
		// (Claude Code 2.1.354 offers Opus 5.6 only as "opus"), so list both.
		models: [
			...new Set(
				init.models.flatMap((model) =>
					model.resolvedModel
						? [model.value, model.resolvedModel]
						: [model.value],
				),
			),
		],
	}),
);
process.exit(0);
