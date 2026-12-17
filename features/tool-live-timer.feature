Feature: A running step shows how long it has run, and how long it has printed nothing

Scenario Outline: A running step's time ticks from the server's start and freezes when it ends
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the <harness> harness
  And the page's clock is paused
  And the live turn's "pnpm test:all" step started <started> seconds ago and last printed <printed> seconds ago
  When I open the turn's steps
  Then the running "pnpm test:all" step reads "<elapsed>" and <quiet>
  And the messages region visually matches tool-live-timer-<baseline> at 98 percent
  When 1 second passes
  Then the running "pnpm test:all" step reads "<next>" and <quiet>
  When the "pnpm test:all" step ends
  And 5 seconds pass
  Then the ended "pnpm test:all" step reads "<next>" and shows no quiet time

Examples:
  | viewport | harness  | started | printed | elapsed | next    | quiet                         | baseline        |
  | desktop  | OpenCode | 47      | 3       | 47s     | 48s     | shows no quiet time           | busy            |
  | desktop  | OpenCode | 252     | 252     | 4m 12s  | 4m 13s  | reads quiet "quiet 4m"        | quiet           |
  | desktop  | OpenCode | 4000    | 3700    | 66m 40s | 66m 41s | reads amber quiet "quiet 61m" | long-quiet      |
  | desktop  | Claude   | 252     | 252     | 4m 12s  | 4m 13s  | shows no quiet time           | silent-provider |
  | phone    | OpenCode | 252     | 252     | 4m 12s  | 4m 13s  | reads quiet "quiet 4m"        | quiet           |
