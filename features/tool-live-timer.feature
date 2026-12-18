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

Scenario Outline: A running subagent shows its child's latest step, and reads quiet from its family's progress, writing included
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the <harness> harness
  And the page's clock is paused
  And the live turn's "Audit the routes" subagent started <started> seconds ago, its child began searching "routeGuard" <stepped> seconds ago, and the child last wrote <wrote> seconds ago
  When I open the turn's steps
  Then the running "Audit the routes" step reads "<elapsed>" and <quiet>
  And the "Audit the routes" subagent's latest step reads "<step>"
  And the messages region visually matches tool-live-timer-subagent-<baseline> at 98 percent
  When 1 second passes
  Then the "Audit the routes" subagent's latest step reads "<next_step>"

Examples:
  | viewport | harness  | started | stepped | wrote | elapsed | quiet                  | step                              | next_step                         | baseline       |
  | desktop  | Claude   | 47      | 3       | 3     | 47s     | shows no quiet time    | Searching routeGuard · 3s ago     | Searching routeGuard · 4s ago     | busy           |
  | desktop  | Claude   | 252     | 130     | 130   | 4m 12s  | reads quiet "quiet 2m" | Searching routeGuard · 2m 10s ago | Searching routeGuard · 2m 11s ago | quiet          |
  | phone    | Claude   | 252     | 130     | 130   | 4m 12s  | reads quiet "quiet 2m" | Searching routeGuard · 2m 10s ago | Searching routeGuard · 2m 11s ago | quiet          |
  | desktop  | OpenCode | 252     | 130     | 130   | 4m 12s  | reads quiet "quiet 2m" | Searching routeGuard · 2m 10s ago | Searching routeGuard · 2m 11s ago | opencode-quiet |
  | desktop  | OpenCode | 252     | 130     | 20    | 4m 12s  | shows no quiet time    | Searching routeGuard · 2m 10s ago | Searching routeGuard · 2m 11s ago | writing        |

Scenario Outline: A running step held on a permission ask reads waiting, not quiet, until the ask is answered
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the <harness> harness
  And the page's clock is paused
  And the live turn's "pnpm test:all" step started 252 seconds ago and last printed 252 seconds ago
  And the "pnpm test:all" step is waiting on a permission ask
  When I open the turn's steps
  Then the running "pnpm test:all" step reads "4m 12s" and reads waiting
  And the messages region visually matches tool-live-timer-<baseline> at 98 percent
  When the "pnpm test:all" step's permission ask is answered
  Then the running "pnpm test:all" step reads "4m 12s" and <after>

Examples:
  | viewport | harness  | after                  | baseline                |
  | desktop  | OpenCode | reads quiet "quiet 4m" | waiting                 |
  | desktop  | Claude   | shows no quiet time    | waiting-silent-provider |
  | phone    | OpenCode | reads quiet "quiet 4m" | waiting                 |

Scenario Outline: A running subagent whose family is held on a permission ask reads waiting, not quiet, until the ask is answered
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And a session already exists on the <harness> harness
  And the page's clock is paused
  And the live turn's "Audit the routes" subagent started 252 seconds ago, its child began searching "routeGuard" 130 seconds ago, and the child last wrote 130 seconds ago
  And the "Audit the routes" subagent's <holder> is waiting on a permission ask
  When I open the turn's steps
  Then the running "Audit the routes" step reads "4m 12s" and reads waiting
  When the "Audit the routes" step's permission ask is answered
  Then the running "Audit the routes" step reads "4m 12s" and reads quiet "quiet 2m"

Examples:
  | harness  | holder     |
  | Claude   | child      |
  | Claude   | grandchild |
  | OpenCode | child      |
