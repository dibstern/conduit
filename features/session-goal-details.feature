Feature: Goal details reveal summaries, check history and goal actions

Scenario Outline: Opening a stuck goal writes its summary once and reopening keeps it
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a stuck goal
  And the goal summary has been generated exactly 0 times
  When I click the session goal subtitle
  Then goal details open in the session header popover or phone sheet
  And the stuck goal explains its repeated blocker
  And the goal summary is written on open in a polite live region
  And the goal summary has been generated exactly 1 time
  And the layout region visually matches <baseline> at <threshold> percent
  When I press Escape in goal details
  And I click the session goal subtitle
  Then the goal details have been fetched exactly 2 times
  And the goal summary remains current without another generation

Examples:
  | viewport | baseline                   | threshold |
  | phone    | session-goal-stuck-phone    | 98        |
  | desktop  | session-goal-stuck-desktop | 98        |

Scenario Outline: The phone goal sheet contains keyboard focus and restores it after keyboard and touch dismissal
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a <phase> goal
  When I open the session goal subtitle with the keyboard
  Then the phone goal sheet is a labelled modal with focus inside and an inert background
  When I tab forwards and backwards through the goal sheet actions
  And I press Escape in goal details
  Then goal details are closed
  And the session goal subtitle has focus
  And the goal sheet background is interactive again
  When I tap the session goal subtitle
  Then the phone goal sheet is a labelled modal with focus inside and an inert background
  When I tap the goal details scrim
  Then goal details are closed
  And the session goal subtitle has focus
  And the goal sheet background is interactive again

Examples:
  | phase   |
  | working |
  | met     |

Scenario Outline: The goal subtitle opens details and both dismissal paths work
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a working goal
  When I click the session goal subtitle
  Then goal details open in the session header popover or phone sheet
  And the goal details condition reads All 38 scenarios pass
  And the goal details metadata describes its start, judge and tokens
  And the goal details history is collapsed
  When I toggle goal details History
  Then the goal details history shows all three checks in layout order
  When I toggle goal details History
  Then goal details offer Edit and Clear
  And the layout region visually matches <baseline> at <threshold> percent
  When I click the goal details scrim
  Then goal details are closed
  When I click the session goal subtitle
  And I press Escape in goal details
  Then goal details are closed
  And the session goal subtitle has focus

Examples:
  | viewport | baseline                     | threshold |
  | phone    | session-goal-details-phone   | 98        |
  | desktop  | session-goal-details-desktop | 98        |

Scenario: An idle goal's history shows only the checks that returned, never a Checking row
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for an idle goal
  And the phone header controls own separate touch areas of at least 24 pixels, using 44 where space permits
  When I click the session goal subtitle
  And I toggle goal details History
  Then the goal details history shows only the three returned checks
  And goal details offer Edit and Clear

Scenario: A paused Claude goal offers neither Pause nor Resume
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a paused goal
  When I click the session goal subtitle
  Then goal details offer Edit and Clear

Scenario: Edit closes details and puts the existing condition in the composer
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a working goal
  When I click the session goal subtitle
  And I press Edit in goal details
  Then goal details are closed
  And the composer is ready to edit the goal with its cursor at the end

Scenario: Clear sends a clear action, never a chat message, for the current session
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a working goal
  When I click the session goal subtitle
  And I press Clear in goal details
  Then the mock daemon received 1 ClearGoal action with distinct command ids and no goal chat message

Scenario Outline: A met goal offers a new goal and dismissal
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a met goal
  When I click the session goal subtitle
  Then goal details open in the session header popover or phone sheet
  And the goal details condition reads All 38 scenarios pass
  And the goal summary heading reads How it ended
  And goal details offer Set a new goal and Dismiss
  And the layout region visually matches <baseline> at <threshold> percent
  When I press Dismiss in goal details
  Then goal details are closed
  And the met goal bar and subtitle are not rendered

Examples:
  | baseline                       | threshold |
  | session-goal-details-met-phone | 98        |

Scenario: Set a new goal closes details and opens a fresh goal draft
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a met goal
  When I click the session goal subtitle
  And I press Set a new goal in goal details
  Then goal details are closed
  And the composer is ready for a new goal with its cursor at the end

Scenario: Details in the met composer bar opens the same goal panel
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And goal details are available for a met goal
  When I click Details in the met goal bar
  Then goal details open in the session header popover or phone sheet
  And the goal details condition reads All 38 scenarios pass
  And goal details offer Set a new goal and Dismiss

Scenario: A goal whose harness pauses natively offers Pause, and Pause sends a pause action
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the harness pauses its goal natively
  And goal details are available for a working goal
  When I click the session goal subtitle
  Then goal details offer Pause, Edit and Clear
  When I press Pause in goal details
  Then the mock daemon received 1 PauseGoal action with distinct command ids and no goal chat message

Scenario: A paused goal whose harness pauses natively offers Resume, which sends no host turn
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the harness pauses its goal natively
  And goal details are available for a paused goal
  When I click the session goal subtitle
  Then goal details offer Resume, Edit and Clear
  When I press Resume in goal details
  Then the mock daemon received 1 ResumeGoal action with distinct command ids and no goal chat message

Scenario Outline: A goal stopped at a limit reads Limited with its reason and offers Resume
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the composer status clock is frozen
  And a session already exists on the Claude harness
  And the harness pauses its goal natively
  And goal details are available for a <limit> goal
  Then the session goal subtitle reads Limited · <condition>
  When I click the session goal subtitle
  Then the goal details status reads <wording>
  And goal details offer Resume, Edit and Clear

Examples:
  | limit          | condition             | wording                       |
  | blocked        | All 38 scenarios pass | Goal blocked                  |
  | usage-limited  | All 38 scenarios pass | Goal hit a usage limit        |
  | budget-limited | All 38 scenarios pass | Goal reached its token budget |
