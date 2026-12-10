Feature: The chat shows one row per Page Visit, and the tab's current visit expands to a live thumbnail

Background:
  Given the conduit app is served with the connected mockup

Scenario Outline: Six Browser Tool calls across two Page Visits read as two rows, and only the current visit shows a thumbnail
  Given the viewport is a tall <viewport>
  And a session already exists on the Claude harness
  And the session's checkout Browser Tab is on its checkout visit
  And the transcript has a turn that browsed the docs and then the checkout
  When I open the turn's steps
  Then the turn shows the Page Visits localhost:4000/docs with 2 actions, localhost:5173/checkout with 4 actions live
  When I open the localhost:5173/checkout visit
  Then the localhost:5173/checkout visit lists Navigated localhost:5173/checkout; Read the page; Typed save10; Clicked e14
  And the localhost:5173/checkout visit shows the tab's live frame as a thumbnail viewer
  And the last-turn region visually matches <baseline> at 98 percent
  When I open the localhost:4000/docs visit
  Then the localhost:4000/docs visit lists Opened localhost:4000/docs; Read the page
  And the localhost:4000/docs visit shows no thumbnail

  Examples:
    | viewport | baseline              |
    | desktop  | browser-visit-row-v20 |
    | phone    | browser-visit-row-v21 |

Scenario: Open tab shows the visit's tab in the Browser view
  Given the viewport is a desktop
  And a session already exists on the Claude harness
  And the session's checkout Browser Tab is on its checkout visit
  And the transcript has a turn that browsed the docs and then the checkout
  And I minimise the player
  When I open the turn's steps
  And I open the localhost:5173/checkout visit
  And I open the localhost:5173/checkout visit's tab
  Then the Browser view shows localhost:5173/checkout
