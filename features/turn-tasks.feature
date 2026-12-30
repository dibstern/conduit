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
  Then the Tasks badge reads "3 running"
  And the Tasks tab groups read "Subagents 1 running | Shells 2 running"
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

Scenario: A re-check of the session's tasks leaves its rows running, and Finished opens with each outcome
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the live "Run the dev server" task runs "pnpm dev"
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And I select the turn Tasks tab
  And the server re-checks the session's tasks
  Then the Tasks badge reads "3 running"
  And the turn's head chips read "1 subagent · 2 shells · 5 done"
  And the Tasks tab groups read "Subagents 1 running | Shells 2 running"
  And the "Fix the flaky test" task is running and reads "general-purpose agent · Running pnpm test" at "42s"
  When I open Finished
  Then Finished is open with 5 tasks
  And the finished "Map the session store" task reads "done"
  And the finished "Review the router" task reads "done · 18s"
  And the finished "Run the e2e suite" task reads "failed · 4m 12s"
  And the finished "Profile the build" task reads "interrupted · 1m 1s"
  And the finished "Watch the logs" task reads "interrupted: off list"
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

Scenario Outline: Tapping a row opens it in place with its usage, prompt, what it is doing now and the tasks it started
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the live "Run the dev server" task runs "pnpm dev"
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And I select the turn Tasks tab
  And I open the "Fix the flaky test" task
  Then the "Fix the flaky test" task is the open row, listing nested "pnpm test --watch"
  And the open task's usage reads "time 42s | tool calls 3 | tokens 12k"
  And the open task offers "Open session | Stop"
  And the prompt is folded to two lines
  And the open task's body is in <columns> columns
  And the messages region visually matches turn-tasks-open-<viewport> at 98 percent

Examples:
  | viewport | columns |
  | desktop  | two     |
  | phone    | one     |

Scenario: The prompt tints on hover, expands to scroll between edge fades, copies, and folds from the keyboard
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And I select the turn Tasks tab
  And I open the "Fix the flaky test" task
  Then the prompt's rule is not the agent's colour
  When I hover the prompt
  Then the prompt's rule is the agent's colour
  And the messages region visually matches turn-tasks-prompt-hover-desktop at 98 percent
  When I expand the prompt
  Then the prompt is expanded in 4 paragraphs and Show less has focus
  And the prompt's fades read top 0px and bottom 24px
  When I scroll the prompt 10px down
  Then the prompt's fades read top 10px and bottom 24px
  When I scroll the prompt halfway
  Then the prompt's fades read top 24px and bottom 24px
  And the messages region visually matches turn-tasks-prompt-expanded-desktop at 98 percent
  When I scroll the prompt to 10px from the end
  Then the prompt's fades read top 24px and bottom 10px
  When I scroll the prompt to the end
  Then the prompt's fades read top 24px and bottom 0px
  When I copy the prompt from the keyboard
  Then Copy reads "Copied" and the clipboard holds the flaky-test agent's prompt
  When I fold the prompt with Show less from the keyboard
  Then the prompt is folded to two lines and has focus
  When I expand the prompt from the keyboard
  Then the prompt is expanded in 4 paragraphs and Show less has focus

Scenario: One row opens at a time, stays open across tabs, and stays in view when its task finishes
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the live "Run the dev server" task runs "pnpm dev"
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And I select the turn Tasks tab
  And I open the "Fix the flaky test" task
  And I open the "Run the dev server" task from the keyboard
  Then the "Run the dev server" task is the open row
  And the open task offers "Stop"
  And the open task shows no prompt
  When I select the turn Usage tab
  And I select the turn Tasks tab
  Then the "Run the dev server" task is the open row
  When the session's live background tasks all finish
  Then Finished is open with 7 tasks
  And the "Run the dev server" task is the open row
  When I close the "Run the dev server" task
  Then no task is open
  And Finished is open with 7 tasks

Scenario Outline: Head chips count what still runs by kind and what finished, and jump to it
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the live "Run the dev server" task runs "pnpm dev"
  And the transcript has a turn that launched a task in every state
  Then the turn's head chips read "1 subagent · 2 shells · 5 done"
  And the messages region visually matches turn-tasks-chips-<viewport> at 98 percent
  When I tap the "shell" head chip
  Then the Shells group is in view
  And Finished is collapsed with 5 tasks
  When I tap the "finished" head chip
  Then Finished is open with 5 tasks
  When the session's live background tasks all finish
  Then the turn has no head chips

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario Outline: A paused task stays listed as paused, uncounted, and a resumed one lists each of its runs
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the live "Run the dev server" task runs "pnpm dev"
  And the transcript has a turn that launched a task in every state
  When I open the turn's steps
  And I select the turn Tasks tab
  And the server pauses "Fix the flaky test" for the last 12 seconds
  And the finished "Review the router" agent is resumed by a message
  Then the Tasks badge reads "3 running"
  And the Tasks tab groups read "Subagents 1 running · 1 paused | Shells 2 running"
  And the "Fix the flaky test" task is paused and reads "general-purpose agent · paused" at "30s"
  And the "Review the router" task is running and reads "general-purpose agent" at "30s"
  And Finished is collapsed with 5 tasks
  And the messages region visually matches turn-tasks-paused-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |
