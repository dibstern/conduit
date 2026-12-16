Feature: Running timers count on the server's clock, not the page's

Scenario Outline: A running task's time counts from the server's clock
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  And the server's clock is <ahead> seconds ahead of the page's
  When I open the turn's steps
  Then the "Run the dev server" launching row is running and reads "<time>"

Examples:
  | ahead | time   |
  | 300   | 6m 35s |
  | 0     | 1m 35s |
  | -60   | 35s    |

Scenario: A daemon that does not know the server's time leaves the page's clock
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's live background tasks are the dev server, the flaky-test agent and that agent's nested shell
  And the transcript has a turn that launched a task in every state
  And the daemon does not know the server's time
  When I open the turn's steps
  Then the "Run the dev server" launching row is running and reads "1m 35s"
