Feature: A turn's Tasks tab lists the tasks it launched, grouped by kind

Scenario Outline: The Tasks tab groups the running tasks and keeps the finished ones collapsed
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the live "Run the dev server" task runs "pnpm dev"
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And I select the turn Tasks tab
  Then the Tasks badge reads "2 running"
  And the Tasks tab groups read "Subagents 1 running | Shells 1 running"
  And the "Fix the flaky test" task is running and reads "general-purpose agent · Running pnpm test" at "42s"
  And the "Fix the flaky test" task offers an open arrow
  And the "Run the dev server" task is running and reads "shell pnpm dev" at "1m 35s"
  And the "Run the dev server" task has no open arrow
  And Finished is collapsed with 5 tasks
  And the messages region visually matches turn-tasks-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: Checking rows are greyed with no Stop or time, and Finished opens with each outcome
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the live "Run the dev server" task runs "pnpm dev"
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And I select the turn Tasks tab
  And the server re-checks the session's tasks
  Then the Tasks badge reads "2 running"
  And the Tasks tab groups read "Subagents 1 checking | Shells 1 checking"
  And the "Fix the flaky test" task is checking and reads "general-purpose agent · checking"
  And the "Run the dev server" task is checking and reads "shell · checking"
  When I open Finished
  Then Finished is open with 5 tasks
  And the finished "Map the session store" task reads "done"
  And the finished "Review the router" task reads "done · 18s"
  And the finished "Run the e2e suite" task reads "failed · 4m 12s"
  And the finished "Profile the build" task reads "stopped · 1m 1s"
  And the finished "Watch the logs" task reads "no longer running"
  And the messages region visually matches turn-tasks-checking-finished-desktop at 98 percent

Scenario: Tasks picked during a live turn stays picked after it settles, Finished still open
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a live turn that launched a task in every state
  When I open the turn's steps
  And I select the turn Tasks tab
  And I open Finished
  And the launching turn settles
  Then the turn shows its Tasks tab
  And Finished is open with 5 tasks
  When I select the turn Usage tab
  And I select the turn Tasks tab
  Then Finished is open with 5 tasks
