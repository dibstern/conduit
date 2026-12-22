#!/bin/sh
set -eu

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

. "$ROOT_DIR/scripts/acceptance-env.sh"

# A feature name argument (`pnpm acceptance:visual <feature>`) does the same as
# ACCEPTANCE_FEATURE, and keeps the command free of an env prefix so a sandboxed
# Codex can match it against its allow rules.
ACCEPTANCE_FEATURE="${1:-${ACCEPTANCE_FEATURE:-}}"
if [ "${VISUAL_ACCEPTANCE_MODE:-}" = "skip" ]; then
  echo "Screenshots skipped (VISUAL_ACCEPTANCE_MODE=skip); this is not the visual gate."
fi

# Builds and e2e runs in this checkout rewrite dist/frontend. One landing mid-run
# swaps the served chunks and a page never boots, so serve a private build.
frontend_dir="$ROOT_DIR/build/acceptance/frontend"
pnpm build:frontend --outDir "$frontend_dir" --emptyOutDir

rm -rf \
  build/acceptance/ir \
  build/acceptance/dry \
  acceptance/generated \
  acceptance/visual/artifacts

mkdir -p \
  build/acceptance/ir \
  build/acceptance/dry \
  acceptance/generated \
  acceptance/visual/artifacts

# Anything already listening on the preview port would answer the readiness
# probe below, and the suite would test another worktree's build (or hang on a
# non-HTTP listener). curl exits 7 only when nothing accepted the connection.
probe=0
curl --silent --output /dev/null --max-time 2 "$CONDUIT_BASE_URL" || probe=$?
if [ "$probe" -ne 7 ]; then
  echo "Something is already listening at $CONDUIT_BASE_URL; stop it and re-run." >&2
  exit 1
fi

preview_log="$ROOT_DIR/acceptance/visual/artifacts/vite-preview.log"
pnpm exec vite preview --outDir "$frontend_dir" --port "$ACCEPTANCE_PORT" --strictPort >"$preview_log" 2>&1 &
preview_pid=$!

stop_preview() {
  kill "$preview_pid" >/dev/null 2>&1 || true
  wait "$preview_pid" >/dev/null 2>&1 || true
}
trap stop_preview EXIT HUP INT TERM

attempt=0
until curl --fail --silent --output /dev/null --max-time 2 "$CONDUIT_BASE_URL"; do
  if ! kill -0 "$preview_pid" >/dev/null 2>&1; then
    tail -c 4000 "$preview_log" >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 100 ]; then
    echo "Timed out waiting for conduit preview at $CONDUIT_BASE_URL" >&2
    tail -c 4000 "$preview_log" >&2
    exit 1
  fi
  sleep 0.1
done

for feature in right-pane session-diff session-diff-selection session-diff-edits composer-send-button composer-phone-send-tap composer-approvals-dropdown session-visibility harness-selection agent-harness-filter composer-skill-highlight transcript-skill-highlight provider-instances-settings claude-settings model-drift phone-transcript-scrolling phone-session-bar desktop-session-bar transcript-feed-states composer-effort-meter session-goal composer-set-goal composer-field-width composer-live-status composer-picker session-goal-states session-goal-details composer-controls-words composer-context-warning composer-builtin-commands session-skills-chip session-background-tasks stuck-stop composer-final-design opencode-connection-banner pending-input-tray steer side-threads usage-limit-strip usage-footer-meter usage-footer-phone usage-settings usage-warning-strip composer-send-at-reset launching-rows task-drill-in turn-tasks session-row-branch session-mode-default settings-general opencode-auto-title terminal-account worktree-cleanup-settings cursor-unavailable cursor-available cursor-turn cursor-skills cursor-usage-errors cursor-tools cursor-model-parameters cursor-subagents cursor-question question-dock cursor-auth cursor-steer cursor-fork cursor-usage phone-toasts project-tree cross-project-asks fork-into-project composer-add-files composer-image-drop-and-view pending-input-run-now user-avatar surfacing-card surfacing-marks settings-surfacing session-auto-settle surfacing-recap surfacing-tuning surfacing-minimise session-sheet-snooze surfacing-switches surfacing-reply ask-context terminal-keys terminal-settings title-generation-settings codex-async-question theme-menu flow-theme header-sheets-phone draft-sidebar-attachments draft-sidebar-launch-error draft-attachment-failures add-project-dialog first-run-projects duo-pose header-tap-on-lift duo-unfolded-portrait duo-folded-portrait duo-alerts duo-folded-keyboard duo-folded-chips duo27-shared duo27-folded-portrait duo27-folded-landscape duo27-unfolded-portrait duo27-unfolded-landscape provider-settings turn-activity turn-reveal turn-opening assistant-diagrams review-comments tool-call-diff servers session-activity tool-rows-ended-by-run tool-live-timer server-clock why-busy head-move-send head-moves settle-confirm html-pages html-pages-settings edit-message launch-rail browser-view browser-visit-row browser-state-pages open-asks-where browser-player browser-stand-ins silence-notice-withdrawn answer-messages worktree-closure-divider; do
  if [ -n "${ACCEPTANCE_FEATURE:-}" ] && [ "$feature" != "$ACCEPTANCE_FEATURE" ]; then
    continue
  fi
  gherkin-parser \
    "features/$feature.feature" \
    "build/acceptance/ir/$feature.json"

  gherkin-ir-dry-checker \
    "build/acceptance/ir/$feature.json" \
    "build/acceptance/dry/$feature.json"

  pnpm exec tsx \
    acceptance/bin/acceptance-entrypoint-generator.ts \
    "build/acceptance/ir/$feature.json" \
    acceptance/generated

  pnpm exec tsx \
    "acceptance/generated/$feature.acceptance.ts" \
    "build/acceptance/ir/$feature.json"
done

echo "PASS acceptance visual pipeline"
