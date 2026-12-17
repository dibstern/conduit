Feature: A new-worktree launch shows its steps in the agent's reply slot

Scenario Outline: The rail is on the session's page from the click, while its worktree is made
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the next draft resolves to worktree from the project file
  And the launch is checking out files at 62 percent
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the launch rail says "Checking out files · 62%"
  And the messages region visually matches launch-rail-checkout-<viewport> at 98 percent
  When I open the launch rail's steps
  Then the launch rail reads "Fetch base branch: skipped · Create branch: done · Check out files: running · Init submodules: pending · Run setup script: pending · Start OpenCode: pending"
  And the launch step "Fetch base branch" says "Skipped"
  And the launch step "Check out files" says "62%"
  And the messages region visually matches launch-rail-checkout-open-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario Outline: An attached image moves into the sent message at the click
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the next draft resolves to worktree from the project file
  And the launch is checking out files at 3 percent
  When I open a new draft in the default project
  And I drop a PNG onto the page outside the composer
  Then the draft attachment is saved
  When I type Turn activity icons are not aligned into the composer
  And I send the composer message
  Then the launch rail says "Checking out files · 3%"
  And the sent message shows the dropped PNG thumbnail
  And the composer shows no attachments
  And the messages region visually matches launch-rail-sent-image-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: The rail's line stays still under reduced motion
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And reduced motion is enabled for the launch rail
  And the next draft resolves to worktree from the project file
  And the launch is checking out files at 62 percent
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the launch rail says "Checking out files · 62%"
  And the launch rail has no running animation

Scenario Outline: The rail follows the setup script once the worktree is ready
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the next draft resolves to worktree from the project file
  And the launched worktree's setup script <setup>
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the launch rail says "<line>"
  And the launch rail shows <lines> lines of setup output
  And the messages region visually matches launch-rail-<baseline> at 98 percent

Examples:
  | viewport | setup      | line                                           | lines | baseline              |
  | desktop  | is running | Running setup script…                          | 4     | setup-running-desktop |
  | phone    | is running | Running setup script…                          | 4     | setup-running-phone   |
  | desktop  | failed     | The setup script failed, so I haven't started. | 6     | setup-failed-desktop  |
  | desktop  | is missing | Starting OpenCode…                             | 0     | no-setup-desktop      |

Scenario Outline: Starting the agent ends at the handoff, and the turn opening takes over
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the next draft resolves to worktree from the project file
  And the launched worktree's setup script succeeded
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the launch rail says "Starting OpenCode…"
  When the server hands the launch to the agent
  Then the launch rail is folded to "Worktree ready" with "conduit/fix-flaky-sidebar · 13.0s"
  And the turn opening reads Sending… without a card or timer
  And the messages region visually matches launch-rail-done-<viewport> at 98 percent
  When I open the launch rail's steps
  Then the launch rail reads "Fetch base branch: done · Create branch: done · Check out files: done · Init submodules: done · Run setup script: done · Start OpenCode: done"
  And the launch step "Create branch" says "conduit/fix-flaky-sidebar"
  And the launch step "Run setup script" says "Exited 0"
  And the messages region visually matches launch-rail-done-open-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario Outline: A launch that fails hands its first message back to the draft with the error
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the next draft resolves to worktree from the project file
  And the launch is checking out files at 62 percent
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the launch rail says "Checking out files · 62%"
  When the launch fails with "Could not create worktree: fatal: a branch named 'conduit/fix-flaky-sidebar' already exists"
  Then the draft says it did not start: "Could not create worktree: fatal: a branch named 'conduit/fix-flaky-sidebar' already exists"
  And the draft shows no launch rail
  And the composer holds Fix the flaky sidebar test
  And the composer region visually matches draft-launch-error-<viewport> at 98 percent
  When I type Fix the flaky sidebar test again into the composer
  Then the draft shows no launch error

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: A preparing session's sidebar row says which Git step it is on, and keeps its place when ready
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the next draft resolves to worktree from the project file
  And the launch is checking out files at 62 percent
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the launch's sidebar row says "Checking out files · 62%" while it prepares
  And the session-list region visually matches launch-row-preparing-desktop at 98 percent
  When the launch reports checking out files at 80 percent
  Then the launch's sidebar row says "Checking out files · 80%" while it prepares
  When the launch's worktree is ready
  Then the launch's sidebar row is ready in the same place

Scenario: A main-checkout send shows no launch rail
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the next draft resolves to local from the project file
  And session creation takes 15000 ms
  When I open a new draft in the default project
  And I type Fix the flaky sidebar test into the composer
  And I send the composer message
  Then the sent message shows without a launch rail
