import type { FolderIssue } from "../../../project-folders.js";

type IssueOf<K extends FolderIssue["kind"]> = Extract<FolderIssue, { kind: K }>;

const ISSUE_TEXT: {
	readonly [K in FolderIssue["kind"]]: (issue: IssueOf<K>) => string;
} = {
	empty: () => "Add at least one folder.",
	duplicate: (issue) => `${issue.path} is already added.`,
	"main-taken": (issue) => `${issue.path} is already the main folder of`,
	nested: (issue) =>
		`${issue.path} is inside ${issue.parent}. Sessions can already edit it.`,
	missing: (issue) => `${issue.path} no longer exists.`,
	"permission-denied": (issue) =>
		`Permission denied: ${issue.path}. Check the folder permissions and try again.`,
	"not-a-folder": (issue) => `${issue.path} isn't a folder.`,
	"conduit-worktree": (issue) =>
		`${issue.path} belongs to a session worktree and cannot be added to a project.`,
	"create-exists": (issue) =>
		`${issue.path} already exists. Add it as an existing folder.`,
	"mkdir-failed": (issue) => `Couldn't create ${issue.path}: ${issue.message}`,
	"git-init-failed": (issue) =>
		`Couldn't initialise git in ${issue.path}: ${issue.message}`,
	"unknown-project": (issue) => `Project ${issue.slug} no longer exists.`,
	"sessions-running": (issue) =>
		`${issue.count} sessions are running. Save when they finish.`,
};

/** "main-taken" ends at "of": callers append the owning project. */
export function issueText(issue: FolderIssue): string {
	return (ISSUE_TEXT[issue.kind] as (issue: FolderIssue) => string)(issue);
}
