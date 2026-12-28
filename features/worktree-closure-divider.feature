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

Scenario Outline: The latest closure shows where its New worktree stands
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the Claude session's worktree closed with its New worktree <state>
  Then the closure line reads <text>
  And no toast is shown
  And the messages region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | state                                                       | text                                                                                                                              | baseline                                         | threshold |
  | desktop  | open                                                        | Worktree closed · moved to main folder · New worktree                                                                             | worktree-closure-new-worktree-desktop            | 98        |
  | phone    | open                                                        | Worktree closed · moved to main folder · New worktree                                                                             | worktree-closure-new-worktree-phone              | 98        |
  | desktop  | pending                                                     | Worktree closed · moved to main folder · New worktree after this turn · Stop and switch                                         | worktree-closure-pending-desktop                 | 98        |
  | phone    | pending                                                     | Worktree closed · moved to main folder · New worktree after this turn · Stop and switch                                         | worktree-closure-pending-phone                   | 98        |
  | desktop  | creating                                                    | Worktree closed · moved to main folder · Creating worktree…                                                                       | worktree-closure-creating-desktop                | 98        |
  | desktop  | failed with feature/login checked out at /workspace/login   | Worktree closed · moved to main folder · Couldn't create worktree: feature/login is checked out at /workspace/login · Try again | worktree-closure-branch-in-use-desktop           | 98        |
  | phone    | failed with feature/login checked out at /workspace/login   | Worktree closed · moved to main folder · Couldn't create worktree: feature/login is checked out at /workspace/login · Try again | worktree-closure-branch-in-use-phone             | 98        |
  | desktop  | failed with git error index.lock exists                     | Worktree closed · moved to main folder · Couldn't create worktree: index.lock exists · Try again                                 | worktree-closure-git-failed-desktop              | 98        |
  | desktop  | failed after a restart                                      | Worktree closed · moved to main folder · Couldn't create worktree: Conduit restarted · Try again                                 | worktree-closure-restarted-desktop               | 98        |

Scenario Outline: New worktree and Try again ask for a New worktree
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the Claude session's worktree closed with its New worktree <state>
  When I click <action> on the closure divider
  Then the RequestNewWorktree RPC names the session

Examples:
  | state                  | action       |
  | open                   | New worktree |
  | failed after a restart | Try again    |

Scenario: Stop and switch stops the turn the New worktree waits for
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the Claude session's worktree closed with its New worktree pending
  When I click Stop and switch on the closure divider
  Then the CancelSession RPC names the session
  And no toast is shown

Scenario: A New worktree request that fails leaves the divider to press again
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the Claude session's worktree closed with its New worktree open
  And requesting a New worktree fails
  When I click New worktree on the closure divider
  Then the failed New worktree request is logged
  And the closure line reads Worktree closed · moved to main folder · New worktree
  And no toast is shown

Scenario: A provider without worktrees offers no New worktree
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the OpenCode session's worktree closed with its New worktree open
  Then the closure line reads Worktree closed · moved to main folder
  And the closure divider has no button

Scenario Outline: A New worktree that moved the session adds its own divider
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the session moved into a new worktree on <branch> after its worktree closed
  Then the transcript's dividers read Worktree closed · moved to main folder then Now in new worktree · <branch>
  And no toast is shown
  And the messages region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | branch            | baseline                               | threshold |
  | desktop  | conduit/fix-login | worktree-closure-new-worktree-done-desktop | 98        |
