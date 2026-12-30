<!-- Session list and chat: Sidebar + SessionBar + Messages + Input. -->
<!-- Wires all feature/overlay components into the layout hierarchy. -->
<!-- Preserves element IDs and class names for E2E test compatibility. -->

<script lang="ts">
	import { loadMessageSurfacing } from "../../stores/message-surfacing.svelte.js";
	import { onDestroy, onMount, untrack } from "svelte";
	import { Effect } from "effect";
	import { disposeRuntime, runTransportEffect } from "../../transport/runtime.js";
	import { WsRpcClients } from "../../transport/shared-client.js";
	import { rpc } from "../../transport/ws-rpc-client.js";
	import { toastFailure } from "../../transport/rpc-errors.js";
	import SessionBar from "./SessionBar.svelte";
	import ViewsRail from "./ViewsRail.svelte";
	import RightPane from "./RightPane.svelte";
	import { taskDrawer } from "../session/background-tasks.svelte.js";
	import { activeSessionView, matchSessionViewShortcut } from "./session-views.js";
	import Sidebar from "./Sidebar.svelte";
	import InputArea from "../input/InputArea.svelte";
	import ProjectSquare from "../session/ProjectSquare.svelte";
	import FirstRunProjects from "../project/FirstRunProjects.svelte";
	import { projectAccent, projectDisplayName } from "../session/session-list-project.js";
	import MessageList from "../chat/MessageList.svelte";
	import BrowserPlayer from "../browser/BrowserPlayer.svelte";
	import ConnectOverlay from "../overlays/ConnectOverlay.svelte";
	import Banners from "../overlays/Banners.svelte";
	import NotificationStack from "../overlays/NotificationStack.svelte";
	import MediaViewer from "../overlays/MediaViewer.svelte";
	import type { SettingsOpenDetail, SettingsSection } from "./chrome-actions.js";
	import HeadLogDialog from "../overlays/HeadLogDialog.svelte";
	import Button from "../ui/Button.svelte";
	import Dialog from "../ui/Dialog.svelte";
	import {
		machines,
		watchMachines,
		pairing,
		acceptInvitation,
		discardInvitation,
	} from "../../transport/environments.svelte.js";
	import { watchWorkerPool } from "../../transport/worker-pool.svelte.js";
	import { clickOnLift } from "../../actions/click-on-lift.js";
	import {
		uiState,
		showToast,
		setSidebarWidth,
		SIDEBAR_MIN_WIDTH,
		SIDEBAR_MAX_WIDTH,
	} from "../../stores/ui.svelte.js";
	import {
		initSWMessageListener,
		reconcilePushActive,
	} from "../../stores/ws-notifications.js";
	import { getIsConnected, viewProjectStatus } from "../../transport/connection-status.svelte.js";
	import { avatarState, loadAvatar } from "../../stores/avatar.svelte.js";
	import AvatarFirstRun from "../overlays/AvatarFirstRun.svelte";
	import {
		getCurrentRoute,
		getCurrentSearchParams,
		routerState,
		unavailableEnvironment,
		routeMachine,
	} from "../../stores/router.svelte.js";
	import { localSendsIn } from "../../stores/turn.svelte.js";
	import { terminalState, viewPtys } from "../../stores/terminal.svelte.js";
	import { findSession, sessionState } from "../../stores/session.svelte.js";
	import { drawSavedShell, followSessionList, sessionList, stopFollowingSessionList } from "../../stores/session-list.svelte.js";
	import { followApprovals } from "../../stores/approvals.js";
	import { selection, watchSelection } from "../../stores/selection.svelte.js";
	import { openSavedShell } from "../../stores/saved-shell.js";
	import { watchCatalogs } from "../../stores/discovery.svelte.js";
	import { todoState } from "../../stores/todo.svelte.js";
	import { viewProjectSettings } from "../../stores/project-settings.js";
	import { followAlerts } from "../../stores/alerts.js";
	import { fileTreeState } from "../../stores/file-tree.svelte.js";
	import { followDaemonLists, getDraftProject, projectState } from "../../stores/project.svelte.js";
	import { isBarCollapsed, sessionViewState, watchKeyboard, watchViewportPose } from "../../stores/session-view.svelte.js";
	import { isDuo } from "../../utils/duo-pose.js";
	import { featureFlags, initFeatureFlags, toggleFeature } from "../../stores/feature-flags.svelte.js";
	import { wsDebugState } from "../../stores/ws-debug.svelte.js";
	import { fetchCurrentVersion } from "../../stores/version.svelte.js";
	import {
		observeOpenSession,
		trackSeen,
	} from "../../utils/attention.js";

	let qrVisible = $state(false);
	let qrEverOpened = $state(false);
	let settingsVisible = $state(false);
	let settingsEverOpened = $state(false);
	let settingsInitialTab = $state<SettingsSection | undefined>();
	let settingsInitialAnchor = $state<SettingsOpenDetail["anchor"]>();
	let firstRun = $state<boolean | undefined>();
	$effect(() => {
		if (firstRun === undefined && sessionList.settled) {
			// A shell that never delivered a project list is not evidence of zero projects.
			firstRun = untrack(() => projectState.projectsLoaded && projectState.projects.length === 0);
		}
	});

	const TERMINAL_MIN_HEIGHT = 100;
	const TERMINAL_MAX_RATIO = 0.7; // 70% of parent height
	const TERMINAL_DEFAULT_HEIGHT = 300;
	const TERMINAL_STORAGE_KEY = "terminal-panel-height";

	let terminalHeight = $state(
		Number(
			typeof localStorage !== "undefined" &&
				localStorage.getItem(TERMINAL_STORAGE_KEY),
		) || TERMINAL_DEFAULT_HEIGHT,
	);
	let isResizing = $state(false);
	/** Visual viewport height — tracks keyboard show/hide on mobile. */
	let vvHeight = $state<number | null>(null);
	let appEl: HTMLDivElement | undefined = $state(undefined);
	let chromeHeight = $state(0);
	let visibleChromeHeight = $state(0);
	let sessionListScrollTop = 0;
	let wasPhoneListScreen = false;

	// A phone shows one view. It is derived rather than stored, so crossing the
	// breakpoint never discards the desktop's open panes or file preview.
	const phoneView = $derived(sessionViewState.compact ? activeSessionView() : undefined);
	// On a phone the terminal is a whole view, never a split under the transcript.
	const mobileMaximized = $derived(phoneView === "terminal");

	const draftSlug = $derived(getDraftProject());
	onMount(watchCatalogs);
	onMount(watchSelection);
	// Navigation can arrive while disconnected; it must wake the socket before
	// the placement effect's connected guard, without tracking connection state.
	$effect(() => {
		getCurrentRoute();
		getCurrentSearchParams();
		untrack(() => {
			void runTransportEffect(Effect.flatMap(WsRpcClients, (clients) => clients.wake));
		});
	});

	const phoneListScreen = $derived.by(() => {
		const shown = selection.shown;
		return (
			sessionViewState.compact &&
			shown.kind === "none" &&
			!mobileMaximized
		);
	});
	const topClearance = $derived(sessionViewState.compact && !phoneListScreen ? chromeHeight : 0);

	// The transcript keeps clearance for the open bar while the bar is
	// collapsed. The island floats over the transcript either way, so the only
	// cost is a little extra room above the first message, and the bar
	// toggling mid-swipe never changes the transcript's geometry: at the top,
	// a shrinking padding can only be absorbed by moving the content under the
	// finger, as scrollTop cannot go negative.
	function measureChrome(chrome: HTMLElement) {
		const observer = new ResizeObserver(() => {
			visibleChromeHeight = chrome.getBoundingClientRect().height;
			const collapsed = chrome.querySelector('#session-bar[data-collapsed="true"]') !== null;
			chromeHeight = collapsed ? Math.max(chromeHeight, chrome.offsetHeight) : chrome.offsetHeight;
		});
		observer.observe(chrome);
		return () => observer.disconnect();
	}

	const layoutClass = $derived.by(() => {
		let cls = "flex h-dvh";
		if (uiState.sidebarCollapsed) cls += " sidebar-collapsed";
		if (sessionViewState.compact) cls += " layout-compact";
		if (phoneListScreen) cls += " phone-list-screen";
		return cls;
	});

	// Some browsers zero a scroller when an ancestor becomes display:none. Save
	// before the route class hides the sidebar, then restore after it is shown.
	$effect.pre(() => {
		const active = phoneListScreen;
		if (wasPhoneListScreen && !active) {
			const scroller = document.getElementById("session-list-scroller");
			if (scroller) sessionListScrollTop = scroller.scrollTop;
		}
	});

	$effect(() => {
		const active = phoneListScreen;
		if (active && !wasPhoneListScreen) {
			const scroller = document.getElementById("session-list-scroller");
			if (scroller) scroller.scrollTop = sessionListScrollTop;
		}
		wasPhoneListScreen = active;
	});

	let isSidebarResizing = $state(false);

	function dragPoint(e: MouseEvent | TouchEvent) {
		const point = "touches" in e ? e.touches[0] : e;
		return { x: point?.clientX ?? 0, y: point?.clientY ?? 0 };
	}

	/** Follows a mouse or touch drag on the document until it is released. */
	function trackDrag(
		onMove: (point: { x: number; y: number }) => void,
		onEnd: () => void,
	) {
		const move = (ev: MouseEvent | TouchEvent) => onMove(dragPoint(ev));
		const end = () => {
			document.removeEventListener("mousemove", move);
			document.removeEventListener("mouseup", end);
			document.removeEventListener("touchmove", move);
			document.removeEventListener("touchend", end);
			onEnd();
		};
		document.addEventListener("mousemove", move);
		document.addEventListener("mouseup", end);
		document.addEventListener("touchmove", move, { passive: false });
		document.addEventListener("touchend", end);
	}

	function handleSidebarResizeStart(e: MouseEvent | TouchEvent) {
		if (uiState.sidebarCollapsed) return;
		e.preventDefault();
		isSidebarResizing = true;
		const startX = dragPoint(e).x;
		const startW = uiState.sidebarWidth;
		trackDrag(
			({ x }) => setSidebarWidth(Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, startW + x - startX))),
			() => { isSidebarResizing = false; },
		);
	}

	function handleResizeStart(e: MouseEvent | TouchEvent) {
		e.preventDefault();
		isResizing = true;
		const startY = dragPoint(e).y;
		const startH = terminalHeight;
		const maxH = (appEl?.clientHeight ?? window.innerHeight) * TERMINAL_MAX_RATIO;
		trackDrag(
			// Dragging up grows the terminal.
			({ y }) => { terminalHeight = Math.max(TERMINAL_MIN_HEIGHT, Math.min(maxH, startH + startY - y)); },
			() => {
				isResizing = false;
				try {
					localStorage.setItem(TERMINAL_STORAGE_KEY, String(Math.round(terminalHeight)));
				} catch {
					/* ignore */
				}
			},
		);
	}

	/**
	 * Touch-drag handler for the terminal tab bar (bottom-sheet pattern).
	 * Uses a movement threshold so taps on tabs/buttons still fire normally.
	 * Drags resize the terminal pixel-by-pixel. A full-screen phone terminal has
	 * no height to drag; the Views sheet is how you leave it.
	 */
	function handleTabBarTouchStart(e: TouchEvent) {
		if (mobileMaximized) return;
		const startY = e.touches[0]?.clientY ?? 0;
		const startH = terminalHeight;
		const threshold = 8; // px before treating as a drag
		let isDragging = false;
		const maxH = appEl
			? appEl.clientHeight * TERMINAL_MAX_RATIO
			: window.innerHeight * TERMINAL_MAX_RATIO;

		function onMove(ev: TouchEvent) {
			const clientY = ev.touches[0]?.clientY ?? 0;
			const delta = startY - clientY;

			if (!isDragging && Math.abs(delta) < threshold) return;

			if (!isDragging) {
				isDragging = true;
				isResizing = true;
			}

			ev.preventDefault(); // prevent scroll once dragging

			terminalHeight = Math.max(
				TERMINAL_MIN_HEIGHT,
				Math.min(maxH, startH + delta),
			);
		}

		function onEnd() {
			document.removeEventListener("touchmove", onMove);
			document.removeEventListener("touchend", onEnd);
			if (isDragging) {
				isResizing = false;
				try {
					localStorage.setItem(
						TERMINAL_STORAGE_KEY,
						String(Math.round(terminalHeight)),
					);
				} catch {
					/* ignore */
				}
			}
		}

		document.addEventListener("touchmove", onMove, { passive: false });
		document.addEventListener("touchend", onEnd);
	}

	// Todo items (the viewed session's todo subscription)

	const todoItems = $derived(todoState.items);
	let todoEverOpened = $state(false);
	let deepSearchEverOpened = $state(false);
	$effect(() => {
		if (todoItems.length > 0) todoEverOpened = true;
	});

	function handleDeepSearchShortcut(event: KeyboardEvent): void {
		if (deepSearchEverOpened || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
		event.preventDefault();
		deepSearchEverOpened = true;
	}

	function handleQrClose() {
		qrVisible = false;
	}

	onMount(() => {
		let mounted = true;
		const loadPath = routerState.path;
		const loadSearch = routerState.search;
		// A page load draws the device's saved sidebar, if any, before any reply.
		void openSavedShell().then((record) => {
			if (record && mounted && routerState.path === loadPath && routerState.search === loadSearch)
				drawSavedShell(record);
		});
		// One daemon-wide sidebar feed for the page's life, whatever is shown.
		followSessionList();
		// Asks and alerts are every project's, so one feed each serves the page.
		const stopApprovals = followApprovals();
		const stopAlerts = followAlerts();
		initSWMessageListener();
		return () => {
			mounted = false;
			stopFollowingSessionList();
			stopApprovals();
			stopAlerts();
		};
	});

	const connected = $derived(getIsConnected());
	let signedIn = $state(false);
	$effect(() => {
		if (connected) signedIn = true;
	});
	$effect(() => (signedIn ? untrack(watchMachines) : undefined));
	$effect(() => (signedIn ? untrack(watchWorkerPool) : undefined));
	// The task drawer belongs to the session it was opened from.
	$effect(() => {
		void sessionState.currentId;
		return () => {
			taskDrawer.task = null;
		};
	});
	$effect(() => {
		if (sessionViewState.compact) taskDrawer.task = null;
	});
	// Terminals, project settings and project readiness follow the shown session's (or draft's) project.
	const shownProject = $derived(selection.scope?.project ?? null);
	const localProject = $derived(routeMachine() || unavailableEnvironment() ? null : shownProject);
	const drainingMachine = $derived(routeMachine());
	const adminMachine = $derived(routeMachine()?.rights?.administrative || routeMachine()?.rights?.diagnostics ? routeMachine() : undefined);
	const settingsProject = $derived(routeMachine()?.rights?.administrative || routeMachine()?.rights?.interactive ? shownProject : localProject);
	$effect(() => {
		const machine = adminMachine;
		if (!machine || machine.phase !== "Online") return;
		return untrack(() => machine.settings.acquire(machine));
	});
	$effect(() => {
		const project = settingsProject;
		untrack(() => viewProjectSettings(project));
		return () => viewProjectSettings(null);
	});
	const ptyProject = $derived(routeMachine()?.rights?.terminalRead ? shownProject : localProject);
	$effect(() => {
		const project = localProject;
		const terminalProject = ptyProject;
		untrack(() => {
			viewPtys(terminalProject);
			viewProjectStatus(project);
		});
		return () => {
			viewPtys(null);
			viewProjectStatus(null);
		};
	});
	$effect(() => {
		followDaemonLists(true);
		return () => followDaemonLists(false);
	});
	// The version is daemon-wide, so it follows the connection, not the project:
	// a reconnect after a restart can be a new build.
	$effect(() => {
		if (connected) { void fetchCurrentVersion(); void loadMessageSurfacing(); }
	});
	$effect(() => {
		if (connected) untrack(() => { void loadAvatar(); });
	});

	// iOS fires pagehide every time a standalone PWA is backgrounded, not only
	// on unload, and `persisted` is how the two are told apart. Disposing on a
	// background would leave the app with no RPC sockets or subscriptions on return.
	if (typeof window !== "undefined") {
		window.addEventListener("pagehide", (event) => {
			if (!event.persisted) void disposeRuntime();
		});
	}

	// One listener for the whole app decides the pose, and from it whether the
	// session's own bar replaces the global header. Kept here rather than in each
	// consumer so the chrome cannot disagree with itself about the pose.
	$effect(() => watchViewportPose());
	$effect(() => watchKeyboard());

	// Visual viewport tracking (keyboard avoidance when terminal is open)
	// CSS dvh does NOT account for the virtual keyboard. We listen to the
	// visualViewport API and constrain #app height so the terminal stays above
	// the keyboard and xterm.js refits via its ResizeObserver.
	// Active whenever the phone terminal is showing.
	$effect(() => {
		if (!mobileMaximized) {
			vvHeight = null;
			return;
		}
		const vv = window.visualViewport;
		if (!vv) return;

		const onViewportResize = () => {
			vvHeight = Math.round(vv.height);
		};
		onViewportResize(); // capture initial height
		vv.addEventListener("resize", onViewportResize);
		return () => vv.removeEventListener("resize", onViewportResize);
	});

	// QR modal event bridge (SessionBar dispatches "qr:show")

	$effect(() => {
		function onQrShow() {
			qrEverOpened = true;
			qrVisible = true;
		}
		window.addEventListener("qr:show", onQrShow);
		return () => window.removeEventListener("qr:show", onQrShow);
	});

	// Settings panel event bridge (SessionBar dispatches "settings:open")

	$effect(() => {
		function onSettingsOpen(e: WindowEventMap["settings:open"]) {
			const detail = e.detail;
			// A generic open leaves this undefined: phone then starts on the section list.
			settingsInitialTab = detail?.section;
			settingsInitialAnchor = detail?.anchor;
			settingsEverOpened = true;
			settingsVisible = true;
		}
		window.addEventListener("settings:open", onSettingsOpen);
		return () => window.removeEventListener("settings:open", onSettingsOpen);
	});

	$effect(() => {
		initFeatureFlags();
	});

	// Debug keyboard shortcut (Ctrl/Cmd+Shift+D)
	$effect(() => {
		function handleDebugShortcut(e: KeyboardEvent) {
			if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "D") {
				e.preventDefault();
				toggleFeature("debug");
			}
		}
		window.addEventListener("keydown", handleDebugShortcut);
		return () => window.removeEventListener("keydown", handleDebugShortcut);
	});

	$effect(() => {
		function handleNewSessionShortcut(event: KeyboardEvent) {
			if (event.defaultPrevented || event.repeat || event.altKey || !event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "n") return;
			event.preventDefault();
			const shown = selection.shown;
			selection.openDraft(getDraftProject(shown.kind === "placed" ? shown.project : null));
		}
		window.addEventListener("keydown", handleNewSessionShortcut);
		return () => window.removeEventListener("keydown", handleNewSessionShortcut);
	});

	$effect(() => {
		function handleViewShortcut(event: KeyboardEvent) {
			const view = matchSessionViewShortcut(event);
			if (!view || event.defaultPrevented) return;
			event.preventDefault();
			if (sessionState.currentId && !view.disabled?.()) view.select();
		}
		window.addEventListener("keydown", handleViewShortcut);
		return () => window.removeEventListener("keydown", handleViewShortcut);
	});

	// A dot marked unread holds against touches until the user switches away
	// (utils/attention.ts, conduit-test-hk9m.5).
	$effect(() => {
		observeOpenSession(sessionState.currentId ? findSession(sessionState.currentId) : undefined);
	});

	$effect(() => {
		if (featureFlags.debug) {
			wsDebugState.panelOpen = true;
		}
	});
</script>

<AvatarFirstRun open={firstRun === false && connected && avatarState.loaded && avatarState.current.choice === null} />

{#if signedIn&&pairing.pending}
	<Dialog open ariaLabel="Pair machine" onclose={discardInvitation}>
		<div class="mx-4 flex max-w-sm flex-col gap-4 rounded-xl bg-bg-raised p-5 text-text shadow-lg">
			<h2 class="text-lg font-semibold">Pair this browser?</h2>
			<p class="break-all">{pairing.pending.origin}</p>
			<p>Only continue if you recognise this machine. Its sessions will be visible in this browser.</p>
			{#if pairing.error}<p role="alert">{pairing.error}</p>{/if}
			<div class="flex flex-wrap gap-2">
				<Button variant="settings" onclick={discardInvitation}>Discard invitation</Button>
				<Button disabled={pairing.busy} onclick={acceptInvitation}>Pair machine</Button>
			</div>
		</div>
	</Dialog>
{/if}

{#if firstRun}
	<FirstRunProjects oncomplete={() => { firstRun = false; }} />
{:else}
<div id="layout" class={layoutClass} data-pose={sessionViewState.pose} data-duo={isDuo(sessionViewState.pose) ? "" : undefined} data-keyboard={sessionViewState.keyboardOpen ? "open" : undefined}>
	<!--
		iOS 26 paints a progressive blur under the status bar unless WebKit finds an
		opaque fixed or sticky box at the top edge (hit-tested at x = width/2, y = 4).
		Both phone top bars are static, so this strip stands in for them. It shares
		--color-bg with the session bar and theme-color; compact-only, styled in style.css.
		It must paint over #app: WebKit skips boxes with no fixed or sticky element
		in or around them, so #app is harmless until it holds one (the sticky
		scroll-to-bottom button), and then it hides the strip. Guarded by
		test/e2e/specs/phone-top-edge.spec.ts and test/e2e/ios/top-scroll-pocket.test.ts.
	-->
	<div id="compact-top-edge" class="top-edge-strip" aria-hidden="true"></div>

	<!-- The folded Duo's side rail: the strip right of the page, beside the status
	     column. The controls in it stay in their own components; style.css only
	     moves their boxes here (conduit-test-tw49i.4). -->
	<div id="duo-rail" aria-hidden="true"></div>

	<!-- Fixed and full-viewport, so it lives outside #app: the phone list screen
	     hides #app but still needs to show the connection state. -->
	{#if connected || ![...machines.values()].some((machine) => machine.phase === "Online")}
		<ConnectOverlay />
	{:else}
		<div role="status" class="fixed top-1 left-1/2 z-50 -translate-x-1/2 rounded bg-bg px-2 py-1 text-xs text-text pointer-events-none">Reconnecting to this machine…</div>
	{/if}

	<!-- Sidebar stays mounted so list state survives route changes. -->
	<Sidebar listScreen={phoneListScreen} />

	<!-- Sidebar resize handle (desktop only) -->
	{#if !uiState.sidebarCollapsed}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="sidebar-resize-handle w-1 shrink-0 cursor-col-resize hidden md:flex items-center justify-center group hover:bg-accent/10 transition-colors relative"
			onmousedown={handleSidebarResizeStart}
			ontouchstart={handleSidebarResizeStart}
		>
			<div class="absolute inset-y-0 -left-0.5 -right-0.5"></div>
		</div>
	{/if}

	<!-- Main app area -->
	<div
		bind:this={appEl}
		id="app"
		class="flex-1 flex flex-col min-w-0 relative pt-[env(safe-area-inset-top,0px)]"
		class:h-full={!vvHeight}
		class:phone-session={sessionViewState.compact && !phoneListScreen}
		class:select-none={isResizing || isSidebarResizing}
		style={vvHeight ? `height: ${vvHeight}px;` : ""}
	>
		<div id="session-chrome" {@attach measureChrome} {@attach clickOnLift}>
			{#if !phoneListScreen && !sessionViewState.compact}<Banners presentation="session-header" />{/if}
			<!-- The list screen has its own bar in Sidebar; keep one session bar
			     mounted across breakpoint changes so its state follows the viewport. -->
			{#if !phoneListScreen}<SessionBar />{/if}

			<!-- Banners (update available, skip permissions, etc.). The phone list
			     screen hides #app, so Sidebar shows them there instead. -->
			{#if !phoneListScreen && sessionViewState.compact}<Banners />{/if}

			<!-- Todo Sticky Overlay -->
			{#if todoEverOpened}
				{#await import("../todo/TodoOverlay.svelte") then { default: TodoOverlay }}
					<TodoOverlay items={todoItems} forceCollapsed={mobileMaximized} />
				{/await}
			{/if}

			<HeadLogDialog />
		</div>

		<!-- Keep the transcript mounted and sized beneath phone views so its scrollTop survives. -->
		<div class="relative flex flex-1 min-h-0 min-w-0" style={`--phone-chrome-clearance: ${topClearance}px; --phone-chrome-visible-height: ${visibleChromeHeight}px`}>
			<RightPane>
				{#if unavailableEnvironment()}
					<p role="status" class="m-auto p-6 text-text-muted">{unavailableEnvironment()}</p>
				{:else}
					<!-- Touches here clear the unread dot (conduit-test-hk9m.4). -->
					<div class="flex flex-col flex-1 min-h-0" class:invisible={mobileMaximized} inert={mobileMaximized} {@attach trackSeen(sessionState.currentId)}>
						<!-- The Browser player floats over the transcript, clear of the composer. -->
						<div class="relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
							<MessageList {topClearance} />
							<BrowserPlayer />
						</div>
						{#if !sessionState.currentId && localSendsIn(null).length === 0}
							<div class="pointer-events-none absolute inset-x-0 top-[28%] flex flex-col items-center gap-2.5 px-6 text-center font-sans" data-testid="draft-empty">
								{#if draftSlug}<ProjectSquare size="lg" label={projectDisplayName(draftSlug)} accent={projectAccent(draftSlug)} />{/if}
								<b class="text-[16px] font-semibold text-text">What should happen{draftSlug ? ` in ${projectDisplayName(draftSlug)}` : ""}?</b>
								<span class="text-[13px] text-text-dimmer">Nothing is created until you send.</span>
							</div>
						{/if}
						{#if drainingMachine?.drain}
							{@const { id } = drainingMachine.drain}
							<div class="flex flex-wrap items-center gap-2 p-3 text-sm text-text-muted" role="status">
								<span>{drainingMachine.profile.name} is getting ready to stop, so it takes no new work. Work already running can finish.</span>
								{#if drainingMachine.rights?.maintenance}
									<Button variant="settings" size="sm" onclick={() => void rpc("CancelDrain", { drainId: id }, drainingMachine).catch(toastFailure("Failed to take work again"))}>Take work again</Button>
								{/if}
							</div>
						{/if}
						{#if routeMachine() && !routeMachine()?.rights?.interactive}
							<p class="p-3 text-sm text-text-muted">Read only · Ask the host for interactive access.</p>
						{:else}
							<InputArea />
						{/if}
					</div>

					<!-- Terminal Panel (resizable bottom panel) -->
					{#if terminalState.panelOpen && terminalState.view}
						<!-- Resize handle (a full-screen phone terminal has no height to resize) -->
						{#if !mobileMaximized}
							<!-- svelte-ignore a11y_no_static_element_interactions -->
							<div
								class="terminal-resize-handle h-1.5 shrink-0 cursor-ns-resize flex items-center justify-center group hover:bg-accent/10 transition-colors"
								onmousedown={handleResizeStart}
								ontouchstart={handleResizeStart}
							>
								<div class="w-8 h-0.5 rounded-full bg-border group-hover:bg-accent/50 transition-colors"></div>
							</div>
						{/if}
						<div class={mobileMaximized ? "absolute inset-0 z-20 flex min-h-0 flex-col bg-bg-surface" : "shrink-0 min-h-0"} style={mobileMaximized ? "padding-top: var(--phone-chrome-clearance);" : `height: ${terminalHeight}px;`}>
							{#await import("../terminal/TerminalPanel.svelte") then { default: TerminalPanel }}
								{#key terminalState.view}
									<TerminalPanel folders={routeMachine() ? [] : fileTreeState.roots} onTabBarTouchStart={handleTabBarTouchStart} />
								{/key}
							{/await}
						</div>
					{/if}
				{/if}
			</RightPane>
				{#if !sessionViewState.compact && taskDrawer.task}
					{#await import("../session/TaskDrawer.svelte") then { default: TaskDrawer }}
						<TaskDrawer task={taskDrawer.task} />
					{/await}
				{/if}
			<ViewsRail />
		</div>

		<!-- Info Panels (absolute positioned floating panels) -->
		{#if uiState.openPanels.size > 0}
			{#await import("../overlays/InfoPanels.svelte") then { default: InfoPanels }}
				<InfoPanels />
			{/await}
		{/if}
	</div>
	<!-- /#app -->

</div>
<!-- /#layout -->
{/if}

<!-- Global overlays + notification stack (outside layout for proper z-index stacking) -->
<MediaViewer />
<NotificationStack />
<svelte:window onkeydown={handleDeepSearchShortcut} />
{#if deepSearchEverOpened}
	{#await import("../session/DeepSearch.svelte") then { default: DeepSearch }}
		<DeepSearch initiallyOpen />
	{/await}
{/if}
{#if qrEverOpened}
	{#await import("../overlays/QrModal.svelte") then { default: QrModal }}
		<QrModal visible={qrVisible} onClose={handleQrClose} />
	{/await}
{/if}
{#if settingsEverOpened}
	{#await import("../overlays/SettingsPanel.svelte") then { default: SettingsPanel }}
		<SettingsPanel visible={settingsVisible} initialTab={settingsInitialTab} initialAnchor={settingsInitialAnchor} onClose={() => (settingsVisible = false)} />
	{/await}
{/if}
{#if featureFlags.debug}
	{#await import("../debug/DebugPanel.svelte") then { default: DebugPanel }}
		<DebugPanel visible={wsDebugState.panelOpen} onClose={() => (wsDebugState.panelOpen = false)} />
	{/await}
{/if}
