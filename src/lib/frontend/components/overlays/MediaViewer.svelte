<!--
  MediaViewer — the app-wide modal for an expanded image, diagram or page.
  Driven by getMediaViewer() from the ui store.
  Closes on Escape, backdrop, the close button, or a session change.
  Fullscreen on compact screens, centred otherwise.
-->
<script lang="ts">
  import { sessionState } from "../../stores/session.svelte.js";
  import { sessionViewState } from "../../stores/session-view.svelte.js";
  import { closeMediaViewer, getMediaViewer, getMediaViewerOpener } from "../../stores/ui.svelte.js";
  import Diagram from "../chat/Diagram.svelte";
  import Button from "../ui/Button.svelte";
  import Dialog from "../ui/Dialog.svelte";
  import AttachmentImage from "../chat/AttachmentImage.svelte";
  import { ownerOf } from "../../stores/environment-session.svelte.js";
  import PageViewer from "./PageViewer.svelte";
  import ZoomableImage from "./ZoomableImage.svelte";

  const item = $derived(getMediaViewer());
  $effect(() => {
    if (!item || item.kind === "diagram" || !item.resource) return;
    try {
      const signal = ownerOf(item.resource.project)?.signal;
      signal?.addEventListener("abort", closeMediaViewer, { once: true });
      return () => signal?.removeEventListener("abort", closeMediaViewer);
    } catch { closeMediaViewer(); return; }
  });
  // The shown content's zoom; Escape resets it before it can close the viewer.
  let content = $state<{ resetZoom(): boolean }>();

  // The only session-close call site: another session's content must never stay on screen.
  $effect(() => {
    void sessionState.currentId;
    return closeMediaViewer;
  });
</script>

<Dialog
  open={item !== null}
  onclose={closeMediaViewer}
  backdrop="dark"
  placement={sessionViewState.compact ? "fullscreen" : "center"}
  ariaLabel={item?.kind === "page" ? item.title : item?.kind === "diagram" ? "Expanded diagram" : "Expanded image"}
  returnFocus={getMediaViewerOpener}
  onescape={() => content?.resetZoom() ?? false}
>
  {#if item?.kind === "page"}
    {#key item}<PageViewer resource={item.resource} bind:this={content} src={item.src} title={item.title} sessionId={item.sessionId} />{/key}
  {:else}
    <!-- Empty colour axes keep the fixed white scrim colours without a theme hover wash. -->
    <!-- design-token-waiver: Close button sits on the media viewer's fixed dark backdrop, which does not follow the runtime theme; --overlay-rgb flips to black in light themes and would invert this hover tint to near-invisible against a black backdrop. -->
    <Button
      variant="ghost"
      size="content"
      tone="inherit"
      hoverFill="none"
      class="fixed top-4 right-4 bg-white/15 text-white rounded-full text-xl z-[var(--z-raised)] hover:bg-white/25 {sessionViewState.compact ? 'w-[44px] h-[44px]' : 'w-9 h-9'}"
      onclick={closeMediaViewer}
      ariaLabel="Close media viewer"
    >
      &times;
    </Button>
    <!-- Taps on the empty space around the content fall through to the dialog, which treats them as backdrop taps.
         The close button is fixed to the dialog's top-right corner, so a 60px strip above the content keeps it off the content's buttons. -->
    <div class="flex h-full items-center justify-center pt-[60px] pointer-events-none *:pointer-events-auto">
      {#if item?.kind === "diagram"}
        <div class="h-[min(85dvh,calc(100dvh-8rem))] w-[min(90vw,1200px)]">
          <Diagram bind:this={content} source={item.source} variant="viewer" />
        </div>
      {:else if item}
        <AttachmentImage src={item.src} resource={item.resource}>{#snippet children(src)}<ZoomableImage bind:this={content} {src} />{/snippet}</AttachmentImage>
      {/if}
    </div>
  {/if}
</Dialog>
