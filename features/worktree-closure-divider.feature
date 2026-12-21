Feature: A closed worktree leaves a divider where the session moved to the main folder

Scenario Outline: The closure divider sits above the reply that ran in the main folder
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the session's worktree closed before its reply <reply>
  Then the closure divider reads Worktree closed · moved to main folder directly above the reply <reply>
  And no toast is shown
  And the checkout shows no workspace notice
  And the messages region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | reply                              | baseline                         | threshold |
  | desktop  | All tests pass in the main folder. | worktree-closure-divider-desktop | 98        |
  | phone    | All tests pass in the main folder. | worktree-closure-divider-phone   | 98        |

Scenario Outline: A closure after the last reply ends the transcript
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the session's worktree closed after its reply <reply>
  Then the closure divider reads Worktree closed · moved to main folder directly below the reply <reply>
  And no toast is shown

Examples:
  | viewport | reply                           |
  | desktop  | All tests pass in the worktree. |
