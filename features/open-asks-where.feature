Feature: Every way into a dev server asks where to open it: conduit's browser or a new tab

Background:
  Given the conduit app is served with the connected mockup

Scenario: On desktop, Servers' Open asks where, and conduit's browser opens one tab on the server's port and shows it
  Given the viewport is a desktop
  And a session already exists on the Claude harness
  And the session has 2 detected servers
  And the daemon opens each tab it is asked to open
  When I press ⌥5
  And I choose Open on the server on port 5173
  Then the open menu offers Open in conduit browser, Open in new tab
  And its new tab opens http://localhost:5173
  And the screen region visually matches open-asks-where-v16 at 98 percent
  When I choose Open in conduit browser
  Then the daemon is asked once to open a tab on the server on port 5173
  And the Browser view shows localhost:5173

Scenario: On the phone, Servers' Open asks in an action sheet, and conduit's browser shows the tab in the full view
  Given the viewport is a phone
  And a session already exists on the Claude harness
  And the session has 2 detected servers
  And the daemon opens each tab it is asked to open
  When I open the overflow session sheet
  And I choose the Servers view card
  And I choose Open on the server on port 5173
  Then the open sheet offers Open in conduit browser, Open in new tab, Copy link
  And its new tab opens http://localhost:5173
  And the screen region visually matches open-asks-where-v17 at 98 percent
  When I choose Open in conduit browser
  Then the daemon is asked once to open a tab on the server on port 5173
  And the Browser view shows localhost:5173

Scenario Outline: New tab opens the Preview Gate's link while the gate serves the port, and the localhost link otherwise
  Given the viewport is a desktop
  And a session already exists on the Claude harness
  And the session has 2 detected servers
  And the Preview Gate serves port <gated> at <gate>
  When I press ⌥5
  And I choose Open on the server on port <gated>
  Then its new tab opens <gate>
  When I dismiss the open menu
  And I choose Open on the server on port <plain>
  Then its new tab opens http://localhost:<plain>

  Examples:
    | gated | gate                                | plain |
    | 5173  | https://devbox.tail1234.ts.net:5173 | 3000  |

Scenario Outline: A live chip in chat asks the same, opening the link as written in conduit's browser and through the Preview Gate in a new tab
  Given the viewport is a desktop
  And a session already exists on the Claude harness
  And the session has 2 detected servers
  And the Preview Gate serves port <gated> at <gate>
  And the daemon opens each tab it is asked to open
  When the agent posts links to http://localhost:<gated>/docs, http://localhost:<plain>/ and http://localhost:<other>/
  And I click the live chip to http://localhost:<gated>/docs
  Then the open menu offers Open in conduit browser, Open in new tab
  And its new tab opens <gate>/docs
  When I choose Open in conduit browser
  Then the daemon is asked once to open a tab on http://localhost:<gated>/docs
  And the Browser view shows localhost:<gated>/docs

  Examples:
    | gated | gate                                | plain | other |
    | 5173  | https://devbox.tail1234.ts.net:5173 | 3000  | 8080  |

Scenario Outline: Open tab on a Page Visit asks where, and conduit's browser shows the visit's tab without opening another
  Given the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the session's checkout Browser Tab is on its checkout visit
  And the transcript has a turn that browsed the docs and then the checkout
  And I minimise the player
  When I open the turn's steps
  And I open the localhost:5173/checkout visit
  And I choose Open tab on the localhost:5173/checkout visit
  Then the open <surface> offers <choices>
  And its new tab opens http://localhost:5173/checkout
  And the screen region visually matches <baseline> at 98 percent
  When I choose Open in conduit browser
  Then the daemon is asked to open no tab
  And the Browser view shows localhost:5173/checkout

  Examples:
    | viewport | surface | choices                                             | baseline            |
    | desktop  | menu    | Open in conduit browser, Open in new tab            | open-asks-where-v18 |
    | phone    | sheet   | Open in conduit browser, Open in new tab, Copy link | open-asks-where-v19 |

Scenario: The phone sheet copies the link a new tab would open
  Given the viewport is a phone
  And a session already exists on the Claude harness
  And the session has 2 detected servers
  And the Preview Gate serves port 5173 at https://devbox.tail1234.ts.net:5173
  When I open the overflow session sheet
  And I choose the Servers view card
  And I choose Open on the server on port 5173
  And I choose Copy link
  Then a Link copied toast shows and the clipboard contains https://devbox.tail1234.ts.net:5173
