// Handles sound/browser notifications when the
// tab is hidden and a notable event arrives, plus push-active tracking.

import { notificationContent } from "../../notification-content.js";
import type { Approval } from "../../shared-types.js";
import type { BrowserMessage } from "../types.js";
import { NOTIFICATION_DISMISS_MS } from "../ui-constants.js";
import { getNotifSettings } from "../utils/notif-settings.js";
import {
	type NotificationTarget,
	notificationTarget,
} from "../utils/notification-target.js";
import { emitDoneSound, readyDoneSound } from "../utils/sound.js";
import {
	localId,
	machineFor,
	scopedId,
	sessionRef,
} from "./environment-session.svelte.js";
import { selection } from "./selection.svelte.js";
import { dismissToast, showToast } from "./ui.svelte.js";

// When push notifications are active, browser alerts and the in-page ding are
// suppressed: the alert travels through the service worker instead, which
// offers it back to a focused tab. Set by NotifSettings/SettingsPanel on
// toggle, and reconciled against the real subscription on startup.

let _pushActive = false;
let _pushStateKnown = true;

/** Mark push notifications as active/inactive. Called by NotifSettings. */
export function setPushActive(active: boolean): void {
	_pushActive = active;
	_pushStateKnown = true;
}

/**
 * Ask the browser whether a push subscription actually exists, and believe it.
 *
 * A subscription outlives the tab that created it, so after a reload the user
 * is still subscribed while this module has forgotten — and every alert then
 * arrives twice, once from the socket and once from push. Guessing in either
 * direction is wrong (assume active and a lapsed subscription means silence;
 * assume inactive and every reload double-dings), so ask. Called by ChatLayout
 * alongside the SW message listener (ni8.23, P2-9).
 */
export async function reconcilePushActive(): Promise<boolean> {
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
		_pushActive = false;
		_pushStateKnown = true;
		return false;
	}
	try {
		const registration = await navigator.serviceWorker.getRegistration();
		const subscription = await registration?.pushManager.getSubscription();
		_pushActive = subscription != null;
		_pushStateKnown = true;
	} catch (error) {
		// An unknown subscription cannot grant the WS channel ownership.
		_pushStateKnown = false;
		console.warn("Could not determine notification ownership", error);
	}
	return _pushActive;
}

/** Check if push notifications are currently active. */
export function isPushActive(): boolean {
	return _pushActive;
}

// Two messages come back from the SW: `navigate_to_session` when a push
// notification is clicked, and `prepare_in_app_alert` when a push arrived while this
// tab was focused and the SW would rather the page dinged than the OS.

let _swListenerRegistered = false;

/** Prepare audio, request ownership, then acknowledge actual playback. */
async function handleInAppAlert(port: MessagePort | undefined): Promise<void> {
	if (!port) return;
	try {
		if (!getNotifSettings().sound) {
			port.postMessage({ handled: false });
			return;
		}
		await readyDoneSound();
		port.onmessage = (event: MessageEvent) => {
			if (event.data?.granted !== true) return;
			port.onmessage = null;
			try {
				emitDoneSound();
				port.postMessage({ handled: true });
			} catch {
				port.postMessage({ handled: false });
			}
			port.close();
		};
		port.postMessage({ ready: true });
	} catch {
		port.postMessage({ handled: false });
	}
}

function openAlert(data: NotificationTarget) {
	const id = data.sessionId;
	if (
		!id ||
		!notificationTarget(data, globalThis.location?.origin ?? "http://localhost")
	)
		return;
	if (!data.environmentId) {
		selection.open(id);
		return;
	}
	return openPairedSession(data, id);
}
function openPairedSession(data: NotificationTarget, id: string) {
	if (!data.environmentId || !data.grantId) return;
	const machine = machineFor({
		environmentId: data.environmentId,
		grantId: data.grantId,
	});
	if (machine?.phase !== "Online") return;
	const sessionId = scopedId(machine.profile, id);
	if (machine.onlineRow(id)) {
		selection.open(sessionId);
		return;
	}
	return resolveClick(sessionId, machine.signal);
}
// Look up rows outside the live shell on the connection that issued the alert.
async function resolveClick(sessionId: string, signal: AbortSignal) {
	const { rpc } = await import("../transport/ws-rpc-client.js");
	if (signal.aborted) return;
	return rpc("ResolveSession", { sessionId })
		.then(({ projectSlug }) => {
			if (projectSlug && !signal.aborted) selection.open(sessionId);
		})
		.catch(() => undefined);
}

export function initSWMessageListener(): void {
	if (
		_swListenerRegistered ||
		typeof navigator === "undefined" ||
		!("serviceWorker" in navigator)
	)
		return;

	_swListenerRegistered = true;
	navigator.serviceWorker.addEventListener("message", (event) => {
		if (event.data?.type === "prepare_in_app_alert") {
			void handleInAppAlert(event.ports?.[0]);
			return;
		}
		if (event.data?.type === "navigate_to_session" && event.data.sessionId) {
			openAlert(event.data);
		}
	});
}

// Deliver through one channel when a notable event arrives.

// The same ids the server's push ledger uses, so one receipt covers both.
// Session ids are daemon-wide and every tab hears every project's alerts, so
// the key names no project: tabs on different projects share it (82tn.12).
function alertIdentity(msg: BrowserMessage | Approval): string {
	if ("_tag" in msg)
		return msg._tag === "permission"
			? `${localId(msg.sessionId)}:permission:${msg.requestId}`
			: `${localId(msg.sessionId)}:question:${msg.toolId}`;
	const session = "sessionId" in msg ? msg.sessionId : "";
	if ("alertId" in msg && msg.alertId) return msg.alertId;
	return `${session}:${msg.type}`;
}

/** Fallback: show a browser Notification API alert (no reliable tab switching). */
function showBrowserNotification(
	content: { title: string; body: string; tag: string },
	sessionId: string | undefined,
): boolean {
	try {
		const notification = new Notification(content.title, {
			body: content.body,
			tag: content.tag,
		});
		notification.onclick = () => {
			window.focus();
			if (sessionId) {
				openAlert({ sessionId });
			}
			notification.close();
		};
		setTimeout(() => notification.close(), NOTIFICATION_DISMISS_MS);
		return true;
	} catch {
		return false;
	}
}

const unpersistedReceipts = new Set<string>();
let receiptStorageWarningLogged = false;

// A remote alert never checks or borrows this origin's push subscription.
async function notifyHidden(
	title: string,
	options: NotificationOptions,
	signal: AbortSignal,
) {
	if (
		document.visibilityState === "hidden" &&
		getNotifSettings().browser &&
		globalThis.Notification?.permission === "granted"
	) {
		try {
			const registration = await navigator.serviceWorker?.getRegistration();
			if (signal.aborted) return false;
			if (registration) {
				await registration.showNotification(title, options);
				return true;
			}
		} catch {
			// A browser with no working notification API still gets the in-tab action.
		}
	}

	return false;
}
async function pairedAlert(
	msg: BrowserMessage | Approval,
	ref: NonNullable<ReturnType<typeof sessionRef>>,
) {
	const machine = machineFor(ref);
	if (machine?.phase !== "Online") return false;
	const row = machine.onlineRow(ref.id);
	const content = notificationContent(msg);
	if (!content) return false;
	const data = {
		environmentId: ref.environmentId,
		grantId: ref.grantId,
		sessionId: ref.id,
	};
	const title = `${machine.profile.name} · ${content.title}`;
	const body = row?.title || content.body;
	const signal = machine.signal;
	if (
		await notifyHidden(
			title,
			{ body, tag: `${ref.environmentId}:${content.tag}`, data },
			signal,
		)
	)
		return true;
	if (signal.aborted) return false;
	const toast = showToast({
		title,
		body,
		actions: [
			{ kind: "primary", label: "Open session", run: () => openAlert(data) },
		],
	});
	const dismiss = () => dismissToast(toast);
	signal.addEventListener("abort", dismiss, { once: true });
	setTimeout(() => signal.removeEventListener("abort", dismiss), 7000);
	return true;
}
export async function triggerNotifications(
	msg: BrowserMessage | Approval,
): Promise<void> {
	// Approvals (from the approvals subscription) always deserve an alert. Idle
	// hints update the UI; only an identified terminal event proves completion.
	if (!("_tag" in msg) && (msg.type !== "done" || !msg.alertId)) return;
	const ref =
		"sessionId" in msg && msg.sessionId ? sessionRef(msg.sessionId) : undefined;
	if (ref) {
		const key = `conduit-alert:${JSON.stringify([ref.environmentId, alertIdentity(msg)])}`;
		return deliverOnce(key, () => pairedAlert(msg, ref));
	}
	// Check actual coverage before the first local event after a reload.
	if (typeof navigator !== "undefined" && "serviceWorker" in navigator)
		await reconcilePushActive();
	if (_pushActive || !_pushStateKnown) return;
	const settings = getNotifSettings();
	const deliver = async (): Promise<boolean> => {
		if (settings.sound) {
			try {
				await readyDoneSound();
				emitDoneSound();
				return true;
			} catch {
				// Audio could not start. Try the browser channel instead.
			}
		}
		const content = notificationContent(msg);
		if (
			!settings.browser ||
			!content ||
			typeof Notification === "undefined" ||
			Notification.permission !== "granted"
		)
			return false;
		const sessionId = "sessionId" in msg ? msg.sessionId : undefined;
		if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
			const registration = await navigator.serviceWorker.getRegistration();
			if (registration) {
				await registration.showNotification(content.title, {
					body: content.body,
					tag: content.tag,
					data: { type: "_tag" in msg ? msg._tag : msg.type, sessionId },
				});
				return true;
			}
		}
		return showBrowserNotification(content, sessionId);
	};

	return deliverOnce(`conduit-alert:${alertIdentity(msg)}`, deliver);
}
async function deliverOnce(key: string, deliver: () => Promise<boolean>) {
	const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
	try {
		if (!locks) {
			console.warn("In-app notifications require Web Locks to coordinate tabs");
			return;
		}
		await locks.request(key, async () => {
			if (unpersistedReceipts.has(key) || localStorage.getItem(key)) return;
			// The lock serializes live attempts. Record only successful delivery:
			// a crash or full quota may duplicate an alert, but must not lose it.
			if (await deliver()) {
				try {
					localStorage.setItem(key, "1");
				} catch (error) {
					unpersistedReceipts.add(key);
					if (!receiptStorageWarningLogged) {
						receiptStorageWarningLogged = true;
						console.warn(
							"Could not save notification receipt; other tabs may repeat alerts",
							error,
						);
					}
				}
			}
		});
	} catch (error) {
		console.warn("Notification delivery failed", error);
	}
}
