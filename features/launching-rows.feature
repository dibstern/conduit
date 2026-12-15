Feature: Launching rows show each background task's real state, time and usage

Scenario Outline: A turn's launching rows show each task's state, time and usage
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  Then 2 launching steps breathe on the activity strip
  When I open the turn's steps
  Then the Tasks badge reads "2 running"
  When I select the turn Usage tab
  Then the Tasks badge reads "2 running"
  When I select the turn Log tab
  And the "Map the session store" step is an ordinary foreground step
  And the "Run the dev server" launching row is running and reads "1m 35s"
  And the "Fix the flaky test" launching row is running and reads "42s · 12k tokens · 3 tools"
  And the "Fix the flaky test" launching row is doing "Running pnpm test" with +1 task
  And the "Fix the flaky test" launching row announces "running, Running pnpm test, 42s, 1 nested task running"
  And the "Review the router" launching row is done and reads "done · 18s · 24k tokens · 6 tools"
  And the "Review the router" launching row shows no step and no nested tasks
  And the "Run the e2e suite" launching row is failed and reads "failed · 4m 12s"
  And the "Profile the build" launching row is stopped and reads "stopped · 1m 1s · 8.2k tokens · 2 tools"
  And the "Watch the logs" launching row is no longer listed and reads "no longer listed"
  And the "Watch the logs" launching row announces "no longer listed"
  And the messages region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | baseline              | threshold |
  | desktop  | launching-rows-desktop | 98        |
  | phone    | launching-rows-phone   | 98        |

Scenario: The Tasks badge stops counting once the server ends its tasks
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  Then the Tasks badge reads "2 running"
  When the session's live background tasks all finish
  Then the Tasks badge is gone
  And no launching steps breathe on the activity strip
  And the "Run the dev server" launching row is done and reads "done"
  And the "Fix the flaky test" launching row is done and reads "done · 12k tokens · 3 tools"

Scenario: A card the server stops listing is no longer running, though the live list still names it
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the server ends "Run the dev server" as no longer listed
  Then the Tasks badge reads "1 running"
  And 1 launching step breathes on the activity strip
  And the "Run the dev server" launching row is no longer listed and reads "no longer listed"
  And the "Run the dev server" launching row announces "no longer listed"

Scenario: A card the server lost reads lost
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the server ends "Fix the flaky test" as lost
  Then the Tasks badge reads "1 running"
  And the "Fix the flaky test" launching row is lost and reads "lost · 12k tokens · 3 tools"
  And the "Fix the flaky test" launching row announces "lost, 1 nested task running"

Scenario: A card the server resumes runs again
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the server ends "Run the dev server" as done
  Then the "Run the dev server" launching row is done and reads "done"
  And the Tasks badge reads "1 running"
  When the server resumes "Run the dev server"
  Then the "Run the dev server" launching row is running and reads "1m 35s"
  And the Tasks badge reads "2 running"
  And 2 launching steps breathe on the activity strip
