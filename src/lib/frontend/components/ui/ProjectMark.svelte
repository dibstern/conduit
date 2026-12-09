<script lang="ts">
	let { accent = "var(--color-project-1)", size = 7 }: { accent?: string | undefined; size?: 7 | 8 } = $props();
</script>

<span class="project-mark {size === 8 ? 'size-[8px]' : 'size-[7px]'} shrink-0 rounded-[2px]" style:background-color={accent} aria-hidden="true"></span>
