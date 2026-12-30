Feature: The chat and composer read what the session is doing, and tell its own Run from its background tasks

Background:
  Given the conduit app is served with the connected mockup

Scenario Outline: Claude's wake turn shows Stop and lets a queued message steer
  Given the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  When Claude's wake turn runs
  Then the stop button is visible
  When the mock daemon queues <text>
  Then pending-input row 1 offers an enabled Steer

Examples:
  | viewport | text                    |
  | phone    | Check the logs as well  |
  | desktop  | Check the logs as well  |

Scenario Outline: Only background tasks running shows Send, not Stop
  Given the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  When the session's own Run ends while a background task still runs
  Then the stop button is not visible
  And the send button reads Send

Examples:
  | viewport |
  | phone    |
  | desktop  |
