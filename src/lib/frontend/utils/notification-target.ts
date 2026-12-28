// Both the worker and a live tab reconstruct a route from ids. A payload
// cannot choose a destination origin, credentials, query parameters or fragment.
export interface NotificationTarget {
	url?: string;
	slug?: string;
	sessionId?: string;
	environmentId?: string;
	grantId?: string;
}
const segment = (value: unknown): value is string =>
	typeof value === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value);
const uuid = (value: unknown) =>
	typeof value === "string" &&
	/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value);

function pairedRoute({
	environmentId,
	grantId,
	sessionId,
	slug,
}: NotificationTarget) {
	if (!sessionId || slug || !uuid(environmentId) || !uuid(grantId)) return;
	return `/s/${sessionId}?env=${environmentId}`;
}
function route(data: NotificationTarget) {
	const { sessionId, slug, environmentId, grantId } = data;
	if (slug !== undefined && !segment(slug)) return;
	if (sessionId !== undefined && !segment(sessionId)) return;
	if (environmentId === undefined && grantId === undefined) {
		const prefix = slug ? `/p/${slug}/` : "/";
		return sessionId ? `${prefix}s/${sessionId}` : prefix;
	}
	return pairedRoute(data);
}

export function notificationTarget(data: NotificationTarget, base: string) {
	const path = route(data);
	if (!path) return;
	const url = new URL(path, base);
	if (data.url !== undefined && data.url !== path && data.url !== url.href) {
		// Older local push links included presentation options. Discard
		// those, but never downgrade a machine-qualified link to local.
		if (data.environmentId || !URL.canParse(data.url, base)) return;
		const legacy = new URL(data.url, base);
		if (legacy.searchParams.has("env")) return;
		legacy.search = "";
		if (legacy.href !== url.href) return;
	}
	return url.href;
}
