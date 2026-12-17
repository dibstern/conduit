<script lang="ts">
	import Badge from "../ui/Badge.svelte";
	import Icon from "../ui/Icon.svelte";
	import ToggleGroup from "../ui/ToggleGroup.svelte";
	import { sessionViews, viewShortcutHint } from "./session-views.js";

	// Chat is always visible on desktop, so the rail only toggles side views.
	const railViews = $derived(sessionViews.filter((view) => view.id !== "chat" && !view.hidden?.()));
	const options = $derived(railViews.map((view) => ({
		value: view.id,
		label: view.title?.() ?? view.label,
		shortcut: viewShortcutHint(view),
		disabled: view.disabled?.() === true,
		testId: `views-rail-${view.id}`,
	})));
	const pressed = $derived(railViews.filter((view) => view.isOn()).map((view) => view.id));
</script>

<div data-testid="views-rail" class="hidden md:flex w-[44px] shrink-0 justify-center border-l border-border-subtle bg-sidebar-bg">
	<ToggleGroup
		value={pressed}
		{options}
		variant="rail"
		orientation="vertical"
		label="Views"
		onToggle={(id) => railViews.find((view) => view.id === id)?.select()}
	>
		{#snippet optionContent(option)}
			{@const view = railViews.find((entry) => entry.id === option.value)}
			{@const badge = view?.badge?.()}
			{#if view}<Icon name={view.icon} size={16} />{/if}
			{#if badge}
				<Badge variant="accent-solid" size="rail-count" shape="pill" class="absolute -top-[3px] -right-[4px]">{badge}</Badge>
			{/if}
		{/snippet}
	</ToggleGroup>
</div>
