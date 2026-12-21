<!-- Dev only (/formal-charts.html): every TLA+ model's state chart, fed and redrawn by scripts/formal-charts.ts. -->
<script lang="ts">
	import Diagram from "../components/chat/Diagram.svelte";
	import MediaViewer from "../components/overlays/MediaViewer.svelte";

	type Chart = {
		spec: string;
		config: string;
		state: "queued" | "drawing" | "ready" | "failed";
		mermaid: string | null;
		report: string | null;
		error: string | null;
		note: string | null;
	};
	type Skill = { skill: string; sync: string | null; drift: string[] | null; charts: Chart[] };

	let data = $state<{ tool: string | null; skills: Skill[] }>();
	let loadError = $state<string>();
	// Updates arrive in bursts; only the newest response may land.
	let latest = 0;

	async function load() {
		const request = ++latest;
		try {
			const response = await fetch("/__formal-charts");
			const text = await response.text();
			if (request !== latest) return;
			if (!response.ok) loadError = text;
			else {
				data = JSON.parse(text);
				loadError = undefined;
			}
		} catch (error) {
			if (request === latest) loadError = error instanceof Error ? error.message : String(error);
		}
	}

	$effect(() => {
		void load();
		import.meta.hot?.on("formal-charts:update", load);
		return () => import.meta.hot?.off("formal-charts:update", load);
	});

	const stateTone = { queued: "text-text-muted", drawing: "text-warning", ready: "text-success", failed: "text-error" };
</script>

<main class="h-dvh overflow-y-auto">
	<div class="mx-auto flex max-w-5xl flex-col gap-8 p-6">
		<header class="flex flex-col gap-1">
			<h1 class="text-xl font-semibold">Formal models</h1>
			<p class="text-sm text-text-muted">
				Every TLA+ model in .agents/skills, drawn by pstack's statechart. A skill's charts redraw when its files
				change. Drift lists covered code changed since the model was last checked against it.
			</p>
		</header>

		{#if loadError}
			<p class="text-error">{loadError}</p>
		{:else if !data}
			<p class="text-text-muted">Loading…</p>
		{:else}
			{#if !data.tool}
				<p class="text-error">statechart not found: install the pstack plugin or set STATECHART.</p>
			{/if}
			{#each data.skills as skill (skill.skill)}
				<section class="flex flex-col gap-3">
					<div class="flex flex-wrap items-baseline gap-3">
						<h2 class="text-lg font-semibold">{skill.skill}</h2>
						<span class="text-xs text-text-muted">sync {skill.sync ?? "missing"}</span>
						{#if skill.drift === null}
							<span class="text-xs text-warning">drift unknown</span>
						{:else if skill.drift.length === 0}
							<span class="text-xs text-success">in sync</span>
						{:else}
							<span class="text-xs text-warning">drift: {skill.drift.length} covered files changed</span>
						{/if}
					</div>
					{#if skill.drift?.length}
						<div class="text-xs text-text-secondary">
							<p>Re-confirm the model against these, then move its sync commit (the skill's SKILL.md says how):</p>
							<ul class="font-mono">
								{#each skill.drift as file (file)}<li>{file}</li>{/each}
							</ul>
						</div>
					{/if}
					{#each skill.charts as chart (`${chart.spec}:${chart.config}`)}
						<article class="flex flex-col gap-2 rounded-lg border border-border bg-bg-alt p-3">
							<div class="flex items-baseline gap-2">
								<h3 class="font-mono text-sm">{chart.spec} · {chart.config}</h3>
								<span class="text-xs {stateTone[chart.state]}">{chart.state}</span>
							</div>
							{#if chart.note}
								<pre class="whitespace-pre-wrap text-xs text-warning">{chart.note}</pre>
							{/if}
							{#if chart.error}
								<pre class="whitespace-pre-wrap text-xs text-error">{chart.error}</pre>
							{/if}
							{#if chart.mermaid}
								<Diagram source={chart.mermaid} variant="inline" />
							{:else if chart.report}
								<p class="text-xs text-text-muted">No chart drawn; the report says why.</p>
							{/if}
							{#if chart.report}
								<details>
									<summary class="cursor-pointer text-xs text-text-muted">Report</summary>
									<pre class="whitespace-pre-wrap text-xs">{chart.report}</pre>
								</details>
							{/if}
						</article>
					{/each}
				</section>
			{/each}
		{/if}
	</div>
</main>
<MediaViewer />
