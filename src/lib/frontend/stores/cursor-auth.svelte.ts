import type { CursorAuthState } from "../../contracts/ws-rpc.js";
import { openSettings } from "../components/layout/chrome-actions.js";
import { rpc } from "../transport/ws-rpc-client.js";

export interface CursorAccountAuthState {
	accountId: string | undefined;
	current: CursorAuthState | undefined;
	busy: boolean;
	error: string | undefined;
}

import type { Machine } from "../transport/environments.svelte.js";
import { routeMachine } from "./router.svelte.js";

interface Login {
	state: CursorAccountAuthState;
	generation: number;
	refreshing: Promise<void> | undefined;
}
type Command = "StartCursorLogin" | "CancelCursorLogin" | "LogoutCursor";
function refresh(account: Login, call: typeof rpc): Promise<void> {
	const { accountId } = account.state;
	const state = account.state;
	if (state.busy) return Promise.resolve();
	if (account.refreshing) return account.refreshing;
	const request = account.generation;
	account.refreshing = (async () => {
		try {
			const snapshot = await call(
				"GetCursorAuth",
				accountId === undefined ? {} : { accountId },
			);
			if (request !== account.generation) return;
			state.current = snapshot;
			state.error = undefined;
		} catch {
			if (request === account.generation)
				state.error = "Could not check login status. Try again.";
		} finally {
			account.refreshing = undefined;
		}
	})();
	return account.refreshing;
}

async function change(
	account: Login,
	call: typeof rpc,
	command: Command,
): Promise<void> {
	const { accountId } = account.state;
	const state = account.state;
	if (state.busy) return;
	// Mutations are exclusive. Invalidate reads started before this one.
	++account.generation;
	state.busy = true;
	state.error = undefined;
	try {
		const input = accountId === undefined ? {} : { accountId };
		state.current = await call(command, input);
	} catch {
		state.error = "Could not update login. Try again.";
	} finally {
		state.busy = false;
	}
}

export function cursorControls(call: typeof rpc) {
	const accounts = new Map<string | undefined, Login>();

	function accountAuth(accountId: string | undefined) {
		let account = accounts.get(accountId);
		if (!account) {
			const state = $state<CursorAccountAuthState>({
				accountId,
				current: undefined,
				busy: false,
				error: undefined,
			});
			account = {
				state,
				generation: 0,
				refreshing: undefined,
			};
			accounts.set(accountId, account);
		}
		return account;
	}

	const cursorAuthFor = (accountId: string | undefined) =>
		accountAuth(accountId).state;
	const cursorAuth = cursorAuthFor(undefined);

	const refreshCursorAuth = (accountId: string | undefined) =>
		refresh(accountAuth(accountId), call);
	const changeCursorAuth = (command: Command, accountId: string | undefined) =>
		change(accountAuth(accountId), call, command);
	return { cursorAuthFor, cursorAuth, refreshCursorAuth, changeCursorAuth };
}
export const localCursor = cursorControls(rpc);
export const {
	cursorAuthFor,
	cursorAuth,
	refreshCursorAuth,
	changeCursorAuth,
} = localCursor;
const remoteAuth = new WeakMap<AbortSignal, typeof localCursor>();
export function pairedCursor(machine: Machine) {
	const epoch = machine.signal;
	let auth = remoteAuth.get(epoch);
	if (!auth) {
		auth = cursorControls(async (tag, payload) => {
			epoch.throwIfAborted();
			return rpc(tag, payload, machine);
		});
		remoteAuth.set(epoch, auth);
	}
	return auth;
}
export function viewedCursor() {
	const machine = routeMachine();
	if (!machine) return localCursor;
	if (machine.phase === "Online" && machine.rights?.administrative)
		return pairedCursor(machine);
	return;
}

function canLogin(auth: CursorAuthState | undefined) {
	return (
		auth && auth.source !== "environment" && auth.login.state !== "pending"
	);
}
export function openCursorLogin(accountId: string | undefined): void {
	openSettings("server", "instances");
	const auth = viewedCursor();
	void auth?.refreshCursorAuth(accountId).then(() => {
		const { current } = auth.cursorAuthFor(accountId);
		if (auth === viewedCursor() && canLogin(current))
			void auth.changeCursorAuth("StartCursorLogin", accountId);
	});
}
