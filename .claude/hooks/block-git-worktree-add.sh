#!/usr/bin/env bash
# Hand-made worktrees land beside the repo and branch from origin/main.
# EnterWorktree and Agent isolation put them in .claude/worktrees from local HEAD.
cmd=$(jq -r '.tool_input.command // empty')
if grep -Eq '(^|[;&|(])[[:space:]]*git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+worktree[[:space:]]+add' <<<"$cmd"; then
  echo 'Blocked: do not run git worktree add. Use EnterWorktree, or the Agent tool with isolation: "worktree" (see CLAUDE.md, Worktrees).' >&2
  exit 2
fi
