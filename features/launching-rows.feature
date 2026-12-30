Feature: Launching rows show each background task's real state, time and usage

Scenario Outline: A turn's launching rows show each task's state, time and usage
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  Then 2 launching steps breathe on the activity strip
  When I open the turn's steps
  Then the Tasks badge reads "3 running"
  When I select the turn Usage tab
  Then the Tasks badge reads "3 running"
  When I select the turn Log tab
  And the "Map the session store" launching row is completed and reads "done · 500ms"
  And the "Run the dev server" launching row is running and reads "1m 35s"
  And the "Fix the flaky test" launching row is running and reads "42s · 12k tokens · 3 tools"
  And the "Fix the flaky test" launching row is doing "Running pnpm test" with +1 task
  And the "Fix the flaky test" launching row announces "running, Running pnpm test, 42s, 1 nested task running"
  And the "Review the router" launching row is completed and reads "done · 18s · 24k tokens · 6 tools"
  And the "Review the router" launching row shows no step and no nested tasks
  And the "Run the e2e suite" launching row is failed and reads "failed · 4m 12s"
  And the "Profile the build" launching row is interrupted and reads "interrupted · 1m 1s · 8.2k tokens · 2 tools"
  And the "Watch the logs" launching row is interrupted and reads "interrupted: off list"
  And the "Watch the logs" launching row announces "interrupted: off list"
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
  Then the Tasks badge reads "3 running"
  When the session's live background tasks all finish
  Then the Tasks badge is gone
  And no launching steps breathe on the activity strip
  And the "Run the dev server" launching row is completed and reads "done"
  And the "Fix the flaky test" launching row is completed and reads "done · 12k tokens · 3 tools"

Scenario: A run the server lost reads interrupted with its reason, whatever its tool call and the live list still say
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the server ends "Run the dev server" as lost because "off list"
  Then the Tasks badge reads "2 running"
  And 1 launching step breathes on the activity strip
  And the "Run the dev server" launching row is interrupted and reads "interrupted: off list"
  And the "Run the dev server" launching row announces "interrupted: off list"

Scenario: A lost agent's open shell takes a row of its own
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the server ends "Fix the flaky test" as lost because "process ended"
  Then the Tasks badge reads "2 running"
  And the "Fix the flaky test" launching row is interrupted and reads "interrupted: process ended · 12k tokens · 3 tools"
  And the "Fix the flaky test" launching row announces "interrupted: process ended"
  When I select the turn Tasks tab
  Then the Tasks tab groups read "Shells 2 running"
  And the "pnpm test --watch" task is running and reads "shell" at "20s"

Scenario: A run the server finds again runs on
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the server ends "Run the dev server" as completed
  Then the "Run the dev server" launching row is completed and reads "done"
  And the Tasks badge reads "2 running"
  When the server finds "Run the dev server" still running
  Then the "Run the dev server" launching row is running and reads "1m 35s"
  And the Tasks badge reads "3 running"
  And 2 launching steps breathe on the activity strip

Scenario: A paused run reads paused, holds its clock and is not counted
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the server pauses "Fix the flaky test" for the last 12 seconds
  Then the "Fix the flaky test" launching row is paused and reads "paused · 30s · 12k tokens · 3 tools"
  And the Tasks badge reads "2 running"
  And the turn's head chips read "2 shells · 5 done"
  And 1 launching step breathes on the activity strip

Scenario: A resumed agent runs on the call that resumed it; its first run stays done
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the finished "Review the router" agent is resumed by a message
  Then the "resumed Review the router" launching row is running and reads "30s"
  And the "Review the router" launching row is completed and reads "done · 18s · 24k tokens · 6 tools"
  And the Tasks badge reads "4 running"
  And 3 launching steps breathe on the activity strip

Scenario: A main session sent to the background has a launching row though no call launched it
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And the main session is sent to the background
  Then the "Tidy the changelog" launching row is running and reads "15s"
  And the Tasks badge reads "4 running"

Scenario Outline: A turn that only replied shows its panel once its main session goes to the background
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the transcript has a turn that only replied
  When the main session is sent to the background
  And I open the turn's steps
  Then the "Tidy the changelog" launching row is running and reads "15s"
  And the Tasks badge reads "1 running"
  And the messages region visually matches launching-rows-reply-only-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: A live turn that has said nothing yet has one head once its main session goes to the background
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the transcript has a live turn that has said nothing yet
  When the main session is sent to the background
  And I open the turn's steps
  Then the "Tidy the changelog" launching row is running and reads "15s"
  And the panel's head replaces the turn's opening line
