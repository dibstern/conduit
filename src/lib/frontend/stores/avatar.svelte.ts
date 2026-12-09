import { Option, Schema } from "effect";
import {
	type Avatar,
	type AvatarChoice,
	AvatarSchema,
} from "../../contracts/user-avatar.js";
import { rpc } from "../transport/ws-rpc-client.js";
import { daemonSettings } from "./daemon-settings.svelte.js";

const STORAGE_KEY = "conduit-avatar";

/** The daemon's last answer, so a reload draws the right face before it
 * answers again. */
const stored = (): Avatar | undefined => {
	try {
		return Option.getOrUndefined(
			Schema.decodeUnknownOption(Schema.fromJsonString(AvatarSchema))(
				localStorage.getItem(STORAGE_KEY),
			),
		);
	} catch {
		return undefined;
	}
};

const keep = (avatar: Avatar, loaded = true) => {
	// No macPicture means the daemon couldn't read it this time: keep ours.
	avatarState.current = {
		macPicture: avatarState.current.macPicture ?? null,
		...avatar,
		choice: daemonSettings.settings
			? daemonSettings.settings.avatar
			: avatar.choice,
	};
	if (loaded) avatarState.loaded = true;
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(avatarState.current));
	} catch {
		// Private browsing or a full quota: the next load waits for the daemon.
	}
};

export const avatarState = $state({
	current: stored() ?? ({ choice: null, name: "", macPicture: null } as Avatar),
	loaded: false,
	saving: false,
	error: "",
});

/** The feed owns the choice; only GetAvatar establishes first-run readiness. */
export function applyAvatarChoice(choice: AvatarChoice | null): void {
	keep({ ...avatarState.current, choice }, false);
}

let revision = 0;

export async function loadAvatar(): Promise<void> {
	if (avatarState.saving) return;
	avatarState.loaded = false;
	const request = ++revision;
	try {
		const avatar = await rpc("GetAvatar", {});
		if (request !== revision) return;
		keep(avatar);
	} catch {
		// Keep the initial, and do not ask first-run until the daemon answers.
	}
}

export async function saveAvatar(choice: AvatarChoice): Promise<boolean> {
	if (avatarState.saving) return false;
	++revision;
	avatarState.saving = true;
	avatarState.error = "";
	try {
		const avatar = await rpc("SetAvatar", { choice });
		++revision;
		keep(avatar);
		return true;
	} catch {
		avatarState.error = "Couldn't save your avatar. Try again.";
		return false;
	} finally {
		avatarState.saving = false;
	}
}
