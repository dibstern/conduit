function normalize(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "..") parts.pop();
		else if (part && part !== ".") parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/** An absolute path query as typed, or "~" queries resolved against home. */
function expandHome(text: string, home: string): string | undefined {
	if (!text.startsWith("~")) return text;
	if (!home || (text !== "~" && !text.startsWith("~/"))) return undefined;
	return home + text.slice(1);
}

/** Crumbs from "~" when the folder is under home, otherwise from "/". */
function folderCrumbs(
	folder: string,
	home: string,
): { label: string; query: string }[] {
	const homePath = home ? normalize(home) : "";
	const underHome =
		homePath && (folder === homePath || folder.startsWith(`${homePath}/`));
	const root = underHome
		? { label: "~", query: "~/", path: folder.slice(homePath.length) }
		: { label: "/", query: "/", path: folder };
	const crumbs = [{ label: root.label, query: root.query }];
	let crumbQuery = root.query;
	for (const label of root.path.split("/").filter(Boolean)) {
		crumbQuery = `${crumbQuery}${label}/`;
		crumbs.push({ label, query: crumbQuery });
	}
	return crumbs;
}

export function parseFolderQuery(
	query: string,
	home: string,
): {
	isPath: boolean;
	folder: string | undefined;
	crumbs: { label: string; query: string }[];
	upQuery: string | undefined;
} {
	const text = query.trim();
	const isPath = /^[/~]/.test(text);
	const expanded = isPath ? expandHome(text, home) : undefined;
	if (expanded === undefined) {
		return { isPath, folder: undefined, crumbs: [], upQuery: undefined };
	}
	const path = normalize(expanded);
	const folder =
		text.endsWith("/") || text === "~"
			? path
			: path.slice(0, path.lastIndexOf("/")) || "/";
	const crumbs = folderCrumbs(folder, home);
	return { isPath, folder, crumbs, upQuery: crumbs.at(-2)?.query };
}

export function ghost(
	query: string,
	entries: readonly { path: string }[],
	home: string,
): string {
	const text = query.trim();
	const { folder } = parseFolderQuery(text, home);
	if (!folder || text === "~" || text.endsWith("/")) return "";
	const prefix = text.slice(text.lastIndexOf("/") + 1);
	const parent = folder === "/" ? "/" : `${folder}/`;
	const matches = entries
		.map(({ path }) => normalize(path))
		.filter((path) => {
			if (!path.startsWith(parent)) return false;
			const name = path.slice(parent.length);
			return (
				!name.includes("/") &&
				name.toLowerCase().startsWith(prefix.toLowerCase())
			);
		});
	return matches.length === 1
		? `${matches[0]?.slice(parent.length + prefix.length)}/`
		: "";
}
