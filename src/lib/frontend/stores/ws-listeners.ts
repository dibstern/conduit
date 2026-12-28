/**
 * Account configuration changed; rebase rows whose effective account can change.
 * `firstList` marks the first instance list, which the open feeds were already
 * resolved against on the server.
 */
export const accountSnapshotChangedListeners = new Set<
	(change: { readonly firstList: boolean }) => void
>();
