Feature: A new-worktree launch shows its steps in the transcript

Scenario Outline: The rail starts at the click, before the session exists
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the next draft resolves to worktree from the project file
  And session creation takes 15000 ms
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the launch rail reads "Create worktree: running · Run setup script: pending · Start OpenCode: pending"
  And the messages region visually matches launch-rail-creating-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario Outline: The rail follows the setup script once the worktree is ready
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  When I open a new-worktree session whose setup script <setup>
  Then the launch rail reads "<rail>"
  And the launch rail shows <lines> lines of setup output
  And the messages region visually matches launch-rail-<baseline> at 98 percent

Examples:
  | viewport | setup       | rail                                                                         | lines | baseline              |
  | desktop  | is running  | Create worktree: done · Run setup script: running · Start Claude: pending   | 4     | setup-running-desktop |
  | phone    | is running  | Create worktree: done · Run setup script: running · Start Claude: pending   | 4     | setup-running-phone   |
  | desktop  | failed      | Create worktree: done · Run setup script: failed · Start Claude: running    | 6     | setup-failed-desktop  |
  | desktop  | is missing  | Create worktree: done · Run setup script: none · Start Claude: running      | 0     | no-setup-desktop      |

Scenario Outline: The first reply folds the rail into one row that reopens
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  When I open a new-worktree session the agent has answered
  Then the launch rail is folded to "Worktree ready" with "conduit/fix-flaky-sidebar · 13.0s"
  And the messages region visually matches launch-rail-done-<viewport> at 98 percent
  When I open the launch rail's steps
  Then the launch rail reads "Create worktree: done · Run setup script: done · Start Claude: done"
  And the messages region visually matches launch-rail-done-open-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario Outline: A worktree Git cannot create leaves a failed rail until the draft is edited
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the next draft resolves to worktree from the project file
  And worktree creation fails with "Could not create worktree: fatal: a branch named 'conduit/fix-flaky-sidebar' already exists"
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the launch rail reads "Create worktree: failed · Run setup script: pending · Start OpenCode: pending"
  And the launch rail's failed step says "Could not create worktree: fatal: a branch named 'conduit/fix-flaky-sidebar' already exists"
  And the composer holds Fix the flaky sidebar test
  And the messages region visually matches launch-rail-worktree-failed-<viewport> at 98 percent
  When I type Fix the flaky sidebar test again into the composer
  Then the draft shows no launch rail

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: A main-checkout send shows no launch rail
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the next draft resolves to local from the project file
  And session creation takes 15000 ms
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the sent message shows without a launch rail
