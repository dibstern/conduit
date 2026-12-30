Feature: Live background tasks show in the session header

Scenario: Phone goal and task controls own separate touch areas
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And goal details are available for a working goal
  And the session has 4 live background tasks with their commands
  Then the phone header controls own separate touch areas of at least 24 pixels, using 44 where space permits

Scenario: Stop uses the Claude session routing while the model selection names OpenCode
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the session has 1 live background task
  And the composer picker has the OpenCode catalog
  When I stop the composer turn
  Then the turn-stopped toast says Turn stopped. 1 task still running
  And the composer shows no task dots

Scenario: A Claude model selection does not change OpenCode cancellation
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the OpenCode harness
  And the session has 1 live background task
  And the composer picker has the Claude catalog
  When I stop the composer turn
  Then the turn-stopped toast is gone

Scenario Outline: Composer Stop offers to stop the tasks it kept alive
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has <count> live background tasks
  When I stop the composer turn
  Then the turn-stopped toast says Turn stopped. <text> still running
  And the composer shows no task dots
  And the layout region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | count | text    | baseline                             | threshold |
  | phone    | 1     | 1 task  | composer-stop-tasks-toast-1-phone     | 98        |
  | phone    | 4     | 4 tasks | composer-stop-tasks-toast-4-phone     | 98        |
  | desktop  | 1     | 1 task  | composer-stop-tasks-toast-1-desktop   | 98        |
  | desktop  | 4     | 4 tasks | composer-stop-tasks-toast-4-desktop   | 98        |

Scenario: The toast count and stop action follow the live tasks
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the session has 2 live background tasks
  When I stop the composer turn
  Then the turn-stopped toast says Turn stopped. 2 tasks still running
  When the SDK reports the vitest task stopped
  Then the turn-stopped toast says Turn stopped. 1 task still running
  When I press Stop them in the turn-stopped toast
  Then the toast asks to stop all without another session cancellation
  And the composer shows no task dots
  When the session's last background task ends
  Then the composer shows no task dots
  And the turn-stopped toast is gone

Scenario: A task finishing before the toast is used removes the offer
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the session has 1 live background task
  When I stop the composer turn
  Then the turn-stopped toast says Turn stopped. 1 task still running
  When the session's last background task ends
  Then the turn-stopped toast is gone

Scenario Outline: Stop without live Claude tasks shows no task offer
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the <provider> harness
  When I stop the composer turn
  Then the turn-stopped toast is gone

Examples:
  | provider |
  | Claude   |
  | OpenCode |

Scenario: OpenCode Stop shows no Claude task offer with live tasks
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the OpenCode harness
  And the session has 2 live background tasks
  When I stop the composer turn
  Then the turn-stopped toast is gone

Scenario Outline: Tasks sit in the header as pills named for what they do, newest first
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a working goal
  And the session has <count> live background tasks with their commands
  Then the background tasks row shows <chips> and <more>
  And the background tasks row <elbow>
  And the composer shows no task dots
  And the old background work banner is gone
  And the layout region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | count | chips                                                                                                      | more                | baseline                           | threshold | elbow        |
  | phone    | 1     | Start the Vite dev server                                                                                  | no more pill        | session-background-tasks-1-phone   | 98        | has no elbow |
  | phone    | 4     | Review the router refactor, Explore route guard usage, Run vitest in watch mode, Start the Vite dev server | no more pill        | session-background-tasks-4-phone   | 98        | has no elbow |
  | desktop  | 4     | Review the router refactor, Explore route guard usage, Run vitest in watch mode, Start the Vite dev server | responsive overflow | session-background-tasks-4-desktop | 98        | has no elbow |

Scenario Outline: Without a goal the row sits under the title with no elbow
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has 2 live background tasks with their commands
  Then the background tasks row shows <chips> and <more>
  And the background tasks row has no elbow
  And the composer shows no task dots
  And the layout region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | chips                                               | more                | baseline                                | threshold |
  | phone    | Run vitest in watch mode, Start the Vite dev server | no more pill        | session-background-tasks-nogoal-phone   | 98        |
  | desktop  | Run vitest in watch mode, Start the Vite dev server | responsive overflow | session-background-tasks-nogoal-desktop | 98        |

Scenario Outline: The pull-down lists every task with its kind, command or agent, and age
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a working goal
  And the session has 4 live background tasks
  And the background task launcher details are available
  When I click the background tasks row
  Then the background tasks pull-down lists the 4 tasks with kinds and ages
  And the background tasks pull-down shows each command or agent under its description
  And the background tasks pull-down offers a named stop control for each task
  And the layout region visually matches <baseline> at <threshold> percent
  When I press Escape in the background tasks pull-down
  Then the background tasks pull-down is closed

Examples:
  | viewport | baseline                                 | threshold |
  | phone    | session-background-tasks-pulldown-phone   | 98        |
  | desktop  | session-background-tasks-pulldown-desktop | 98        |

Scenario: Stop all asks for every live task and waits for the SDK without cancelling the session
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has 2 live background tasks
  When I click the background tasks row
  And I press Stop all in the background tasks pull-down
  Then the background tasks pull-down asks to stop all without cancelling the session
  And the composer shows no task dots
  When the session's last background task ends
  Then the background tasks pull-down is closed
  And the composer shows no task dots

Scenario: Stop all shows why the server refused it
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has 2 live background tasks
  And the server refuses Stop tasks because No background tasks are running
  When I click the background tasks row
  And I press Stop all in the background tasks pull-down
  Then an error toast titled Failed to stop background tasks says No background tasks are running
  And the background tasks pull-down asks to stop all without cancelling the session

Scenario: Stopping one task leaves every other task until the SDK reports the change
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has 2 live background tasks
  When I click the background tasks row
  And I stop the background task Run vitest in watch mode
  Then the background tasks pull-down asks to stop b2 without cancelling the session
  And the composer shows no task dots
  When the SDK reports the vitest task stopped
  Then the composer shows no task dots
  And the background tasks row shows Start the Vite dev server and no more pill

Scenario: Stopping an agent asks for the agent alone, and the server adds its nested tasks
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session's live background tasks are an agent with 2 nested shells and a shell
  When I click the background tasks row
  And I stop the background task Fix the flaky router test
  Then the background tasks pull-down asks to stop a1 without cancelling the session
  And the composer shows no task dots

Scenario: A reattached session reads its tasks as being checked until its list arrives
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session's background tasks are being checked
  Then the background tasks row says Checking tasks…
  And the composer shows no task dots
  When the session's catch-up list arrives with no tasks
  Then the background tasks row is gone

Scenario: A reattached session's checking state gives way to the tasks its list names
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session's background tasks are being checked
  When the session has 1 live background task
  Then the background tasks row no longer says Checking tasks…

Scenario Outline: A session being checked shows its last known tasks greyed until its list arrives
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has 2 live background tasks
  When the session's background tasks are being checked after a last list of 2 tasks
  Then the background tasks row says Checking tasks… over 2 greyed tasks
  And the greyed tasks offer no pull-down and no stop control
  When the session has 1 live background task
  Then the background tasks row no longer says Checking tasks…

  Examples:
    | viewport |
    | desktop  |
    | phone    |

Scenario: A live background shell keeps the session reading as Working
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has a live background task of the known kind local_bash
  Then the sidebar row for the session reads Working
  When I click the background tasks row
  Then the background tasks pull-down lists 1 background task of kind shell

Scenario: A task of a kind conduit does not know shows under its raw name and counts as a task
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has a live background task of the unknown kind future_task
  When I click the background tasks row
  Then the background tasks pull-down lists 1 background task of kind future_task

Scenario: A monitor task reads as a monitor
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has a live background task of the known kind monitor
  When I click the background tasks row
  Then the background tasks pull-down lists 1 background task of kind monitor

Scenario Outline: A watcher the ledger counts as work shows under its raw name, not as a monitor
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has a live background task of the unknown kind <task_type>
  When I click the background tasks row
  Then the background tasks pull-down lists 1 background task of kind <task_type>

Examples:
  | task_type   |
  | monitor_mcp |
  | monitor_ws  |

Scenario: Unsupported providers show live tasks without stop controls
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the OpenCode harness
  And the session has 2 live background tasks
  When I click the background tasks row
  Then the background tasks pull-down has no stop controls
  And the background tasks pull-down shows only kinds for unjoinable tasks

Scenario: The row disappears when the last task ends
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session has 2 live background tasks
  When I click the background tasks row
  And the session's last background task ends
  Then the background tasks row is gone
  And the background tasks pull-down is closed
  And the composer shows no task dots

Scenario Outline: The pull-down nests an agent's tasks under it
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the session's live background tasks are an agent with 2 nested shells and a shell
  Then the composer shows no task dots
  When I click the background tasks row
  Then the background tasks pull-down lists the agent's 2 shells indented under it
  And the layout region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | baseline                                | threshold |
  | phone    | session-background-tasks-nested-phone   | 98        |
  | desktop  | session-background-tasks-nested-desktop | 98        |

Scenario: A turn's end leaves its background cards running
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a live turn that launched a task in every state
  When I open the turn's steps
  And the launching turn settles
  Then the Tasks badge reads "3 running"
  And 2 launching steps breathe on the activity strip
  And the "Run the dev server" launching row is running and reads "1m 35s"
  And the "Fix the flaky test" launching row is running and reads "42s · 12k tokens · 3 tools"
