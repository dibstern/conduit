<script lang="ts">
	let { label, accent = "var(--color-project-1)", size = "sm", dot = false }: { label: string; accent?: string | undefined; size?: "sm" | "lg" | "xl"; dot?: boolean } = $props();
	const initials = $derived(label.match(/\p{L}/gu)?.slice(0, 2).join("").toUpperCase() ?? "");
</script>

<!-- `dot` is the bare colour mark draft rows use, so a draft never reads as a session row. -->
{#if dot}
<span class="project-square size-[7px] shrink-0 rounded-[2px]" style:background-color={accent} aria-hidden="true"></span>
{:else}
<span class="project-square inline-grid {{ sm: 'size-[16px] rounded-[4.5px] text-[8px]', lg: 'size-[44px] rounded-[12px] text-[16px]', xl: 'size-[72px] rounded-[20px] text-[25px]' }[size]} shrink-0 place-items-center font-bold leading-none text-on-fill not-italic" style:background-color={accent} aria-hidden="true">{initials}</span>
{/if}
