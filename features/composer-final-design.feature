Feature: The composer matches the Final desktop and phone designs

Scenario Outline: an idle 390px phone keeps one checkout icon in the composer
  Given the conduit app is served with the connected mockup
  And the viewport is 390 pixels wide
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / <branch> as <kind>
  Then the phone composer checkout is one <icon> icon with a 44 pixel touch target
  And the session header has no checkout

Examples:
  | branch       | kind     | icon   |
  | account-chip | worktree | branch |
  | main         | branch   | branch |
  | abc1234      | detached | branch |
  | none         | folder   | folder |

Scenario Outline: a busy 360px phone moves checkout before Settle and keeps the whole model name
  Given the conduit app is served with the connected mockup
  And the viewport is 360 pixels wide
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  And the session has a workspace hint at /workspace/conduit-hint
  When I set effort to high
  And I type Keep the model name into the composer
  And the open session starts working
  Then the phone checkout moves before Settle and the model name stays whole
  And the phone checkout warning mark is visible
  And the composer region visually matches <baseline> at <threshold> percent
  When I tap the session header checkout
  Then the checkout menu is a phone bottom sheet
  And the composer checkout menu shows conduit and account-chip in full

Examples:
  | baseline                       | threshold |
  | composer-final-checkout-moved  | 98        |

Scenario Outline: idle phone footer restores its measured fit as the width changes
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  When I set effort to high
  And I type Check the footer into the composer
  Then the idle phone footer fits at 320, 393 and 320 pixels
  And the composer region visually matches <baseline> at <threshold> percent

Examples:
  | baseline                   | threshold |
  | composer-priority-idle-320  | 98        |

Scenario Outline: busy phone footer keeps Stop in its main position as the width changes
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  When I set effort to high
  And I type Check the footer into the composer
  And the open session starts working
  Then the busy phone footer fits at 320, 393 and 320 pixels
  And the composer region visually matches <baseline> at <threshold> percent

Examples:
  | baseline                   | threshold |
  | composer-priority-busy-320  | 98        |

Scenario Outline: auto-switch and Stop yield phone effort before covering Send
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the Usage settings clock is pinned to 2026-01-01T14:25:00Z
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  And Usage settings have several Claude accounts in the limit state
  And the daemon's usage limits are auto-resume off, auto-switch on, order claude, work, spare
  And the mock usage reading for claude becomes limited
  When I set effort to high
  And I type Check the footer into the composer
  And the open session starts working
  Then the composer send mode is switch
  And the auto-switch phone footer fits at 320, 393 and 320 pixels
  And the composer region visually matches <baseline> at <threshold> percent
  When I tap the phone Session panel Effort row
  Then the icons control opens the picker at Effort
  And the picker is a phone bottom sheet

Examples:
  | baseline                          | threshold |
  | composer-priority-auto-switch-320  | 98        |

Scenario Outline: Set goal and Stop yield phone effort before covering permission
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  When I set effort to high
  And I type $goal Check the footer into the composer
  And the open session starts working
  Then the composer shows goal send controls
  And the goal phone footer fits at 320, 393 and 320 pixels
  And the composer region visually matches <baseline> at <threshold> percent
  When I tap the phone Session panel Effort row
  Then the icons control opens the picker at Effort
  And the picker is a phone bottom sheet

Examples:
  | baseline                   | threshold |
  | composer-priority-goal-320  | 98        |

Scenario Outline: reset and Stop keep the joined phone split pill as the width changes
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the Usage settings clock is pinned to 2026-01-01T14:25:00Z
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  And Usage settings have several Claude accounts in the limit state
  And the mock usage reading for claude becomes limited
  When I set effort to high
  And I type Check the footer into the composer
  And the open session starts working
  Then the composer send mode is at-reset
  And the at-reset phone footer fits at 320, 393 and 320 pixels
  And the composer region visually matches <baseline> at <threshold> percent

Examples:
  | baseline                       | threshold |
  | composer-priority-at-reset-320  | 98        |

Scenario Outline: phone icons composer keeps text above its controls
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  And approvals are ask
  And the composer checkout is conduit / account-chip as worktree
  Then the composer has 2 rows
  And the composer placeholder reads Reply…
  And the placeholder sits above the controls row
  And the composer has no standalone agent selector
  And the model chip reads Sonnet 5 with a chevron
  And the phone icons controls show one model chip and the shield
  And the phone checkout warning mark is hidden
  And send is a 34 pixel neutral circle
  And the attach button has no border
  And the composer region visually matches <baseline> at <threshold> percent

Examples:
  | baseline                   | threshold |
  | composer-final-idle-phone  | 98        |

Scenario: holding phone footer effort and tapping checkout open their existing sheets directly
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  When I set effort to high
  Then the phone footer effort meter names High
  When I hold the phone footer effort control
  Then the icons control opens the picker at Effort
  And the picker is a phone bottom sheet
  And the phone Session panel remains open
  When I close the model picker
  And I tap the visible phone checkout control
  Then the checkout menu is a phone bottom sheet
  And the composer checkout menu shows conduit and account-chip in full
  And the phone Session panel remains open

Scenario Outline: the phone model pill opens the Session panel
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  And approvals are ask
  And the composer checkout is conduit / account-chip as worktree
  And the mock daemon reports context 42 percent
  When I set effort to high
  And I open the phone Session panel
  Then the phone Session panel has Harness and Account sections and Model, Context, Effort, Agent, Permissions and Checkout rows
  And the phone Session panel Account row reads personal
  And the phone Session panel Effort row reads high
  And the screen region visually matches <baseline> at <threshold> percent
  When I close the phone Session panel
  Then the phone icons controls show one model chip and the shield

Examples:
  | baseline                    | threshold |
  | composer-icons-e1-sheet     | 98        |

Scenario Outline: every phone Session panel section or row opens its target
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  When I tap the phone Session panel <row> row
  Then the phone Session panel remains open
  And the icons control opens the picker at <section>
  When I close the model picker
  Then the shared composer picker is closed
  And the phone model pill is focused

Examples:
  | row     | section |
  | Harness | Harness |
  | Account | Account |
  | Model   | Model   |
  | Effort  | Effort  |

Scenario: the phone model control opens the Session panel
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  When I tap the icons model control
  Then the phone Session panel has Harness and Account sections and Model, Context, Effort, Agent, Permissions and Checkout rows

Scenario: the phone Session panel Permissions row opens the existing ranked mode menu
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  And approvals are ask
  When I tap the phone Session panel Permissions row
  Then the phone Session panel shows Permissions choices
  And the approvals menu is ranked dontAsk, plan, ask, acceptEdits, auto, full
  When I set approvals to auto
  Then the approvals menu is closed
  And the phone Session panel Permissions row reads Auto
  When I close the phone Session panel
  Then the phone shield is visible for Auto

Scenario: the phone Session panel Checkout row opens worktree choices
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  And the checkout worktrees are account-chip at /workspace/conduit and main at /workspace/conduit-main
  When I tap the phone Session panel Checkout row
  Then the phone Session panel shows Checkout choices
  And the picker lists both checkout worktrees with /workspace/conduit checked

Scenario Outline: phone workspace hints keep the shield and checkout warning mark
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer uses icons controls
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  And approvals are auto
  And the composer checkout is conduit / account-chip as worktree
  And the checkout has uncommitted changes, 2 ahead, 0 behind
  And the session has a workspace hint at /workspace/conduit-chip
  When I set effort to high
  Then the phone shield is visible for Auto
  And the phone checkout warning mark is visible
  And the composer region visually matches <closed> at <threshold> percent
  When I tap the approvals shield
  Then the approvals menu is ranked dontAsk, plan, ask, acceptEdits, auto, full
  When I set approvals to auto
  And I open the phone Session panel
  Then the phone Session panel checkout notice reports working in conduit-chip? and offers Move and Dismiss
  And the screen region visually matches <open> at <threshold> percent
  When I choose <action> in the phone Session panel checkout notice
  Then the checkout <action> RPC targets /workspace/conduit-chip
  And the phone Session panel checkout notice is absent
  And the phone checkout warning mark is hidden

Examples:
  | action  | closed                  | open                       | threshold |
  | Move    | composer-icons-e2-phone | composer-icons-e2-sheet     | 98        |
  | Dismiss | composer-icons-e2-phone | composer-icons-e2-sheet     | 98        |

Scenario: a phone workspace mismatch also keeps the checkout warning mark and warning actions
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  And the session has a workspace mismatch at /workspace/conduit-chip
  Then the phone checkout warning mark is visible
  When I open the phone Session panel
  Then the phone Session panel checkout notice reports Workspace mismatch: Claude is working in /workspace/conduit-chip and offers Retry move and Dismiss
  When I choose Retry move in the phone Session panel checkout notice
  Then the checkout Retry move RPC targets /workspace/conduit
  And the phone Session panel checkout notice is absent
  And the phone checkout warning mark is hidden

Scenario: dismissing a phone workspace mismatch acknowledges its warning locally
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  And the session has a workspace mismatch at /workspace/conduit-chip
  When I open the phone Session panel
  And I choose Dismiss in the phone Session panel checkout notice
  Then the phone Session panel checkout notice is absent
  And the phone checkout warning mark is hidden
  And the workspace mismatch stays recorded at /workspace/conduit-chip without a Dismiss RPC
  When I close the phone Session panel
  And I open the phone Session panel
  Then the phone Session panel checkout notice is absent
  When I close the phone Session panel
  And I open the composer checkout menu
  Then the Checkout drill-in keeps the recorded workspace mismatch at /workspace/conduit-chip without actions

Scenario: a phone hint and mismatch at the same path have separate Dismiss actions
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  And the session has a workspace hint at /workspace/conduit-chip
  And the session has a workspace mismatch at /workspace/conduit-chip
  When I open the phone Session panel
  And I choose Dismiss in the phone Session panel checkout notice
  Then the phone Session panel checkout notice reports working in conduit-chip? and offers Move and Dismiss
  And the phone checkout warning mark is visible
  And the workspace mismatch stays recorded at /workspace/conduit-chip without a Dismiss RPC
  When I choose Dismiss in the phone Session panel checkout notice
  Then the checkout Dismiss RPC targets /workspace/conduit-chip
  And the phone Session panel checkout notice is absent
  And the phone checkout warning mark is hidden
  And the workspace mismatch stays recorded at /workspace/conduit-chip after 1 Dismiss RPC
  When the session has a workspace mismatch at /workspace/conduit-chip
  Then the phone Session panel checkout notice is absent
  And the phone checkout warning mark is hidden
  And the workspace mismatch stays recorded at /workspace/conduit-chip after 1 Dismiss RPC

Scenario: changed phone mismatch evidence restores a locally dismissed warning
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  And the composer checkout is conduit / account-chip as worktree
  And the session has a workspace mismatch at /workspace/conduit-chip
  When I open the phone Session panel
  And I choose Dismiss in the phone Session panel checkout notice
  Then the phone Session panel checkout notice is absent
  And the phone checkout warning mark is hidden
  When the session has a workspace mismatch at /workspace/conduit-other
  Then the phone Session panel checkout notice reports Workspace mismatch: Claude is working in /workspace/conduit-other and offers Retry move and Dismiss
  And the phone checkout warning mark is visible
  And the workspace mismatch stays recorded at /workspace/conduit-other without a Dismiss RPC
  When the session has a workspace mismatch at /workspace/conduit-chip
  Then the phone Session panel checkout notice reports Workspace mismatch: Claude is working in /workspace/conduit-chip and offers Retry move and Dismiss
  And the phone checkout warning mark is visible
  And the workspace mismatch stays recorded at /workspace/conduit-chip without a Dismiss RPC

Scenario Outline: every phone permission mode keeps its shield visible
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  And approvals are <mode>
  Then the phone shield is visible for <label>
  When I tap the phone Session panel Permissions row
  Then the phone Session panel shows Permissions choices
  And the approvals menu is ranked dontAsk, plan, ask, acceptEdits, auto, full

Examples:
  | mode        | visible | label       |
  | dontAsk     | visible | Never ask   |
  | plan        | visible | Plan        |
  | ask         | visible | Ask before edits |
  | acceptEdits | visible | Auto-accept edits |
  | auto        | visible | Auto        |
  | full        | visible | Full access |

Scenario Outline: phone draft keeps its context above the two-row composer
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And I start a new session
  And the composer uses icons controls
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  When I set effort to high
  Then the phone icons controls show one model chip and the shield
  And the composer region visually matches <closed> at <threshold> percent
  And the phone icons draft has no checkout and keeps context above the composer
  And the screen region visually matches <open> at <threshold> percent

Examples:
  | closed                  | open                    | threshold |
  | composer-icons-e3-phone | composer-icons-e3-sheet | 98        |

Scenario Outline: desktop icons keep one model chip at every width
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the harness logo is viewed in the <tier> tier
  And the composer uses icons controls
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  And approvals are ask
  And the composer checkout is conduit / account-chip as worktree
  When I set effort to high
  Then the composer has 2 rows
  And the composer placeholder reads Reply to Claude…
  And the composer has no standalone agent selector
  And the desktop icons controls match Final in the <tier> tier
  And the model chip reads Sonnet 5 with a chevron
  And the checkout pill yields room before the model label and send
  And the composer checkout shows <checkout> worktree icon
  And send is a 34 pixel neutral circle
  And the composer region visually matches <baseline> at <threshold> percent
  When I open the composer checkout menu
  Then the composer checkout menu shows conduit and account-chip in full

Examples:
  | tier   | checkout                      | baseline                    | threshold |
  | wide   | conduit / account-chip with a | composer-final-idle-desktop | 98        |
  | narrow | just a                        | composer-icons-e1-narrow    | 98        |

Scenario Outline: E2 desktop icons warn about auto approvals and a workspace hint
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the harness logo is viewed in the <tier> tier
  And the composer uses icons controls
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  And approvals are auto
  And the composer checkout is conduit / account-chip as worktree
  And the checkout has uncommitted changes, 2 ahead, 0 behind
  And the session has a workspace hint at /workspace/conduit-hint
  When I set effort to high
  Then the composer has 2 rows
  And the mode shield uses the auto tone
  And the composer checkout has a workspace hint icon without inline actions
  And the checkout pill yields room before the model label and send
  And the composer region visually matches <baseline> at <threshold> percent
  When I open the composer checkout menu
  Then the composer checkout menu offers Move and Dismiss for /workspace/conduit-hint
  When I choose Dismiss in the composer checkout menu
  Then the checkout Dismiss RPC targets /workspace/conduit-hint

Examples:
  | tier   | baseline                 | threshold |
  | wide   | composer-icons-e2-wide   | 98        |
  | narrow | composer-icons-e2-narrow | 98        |

Scenario Outline: desktop mode shields preserve every permission mode
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the viewport is a desktop
  And the composer picker has the Claude catalog
  And approvals are <mode>
  Then the mode shield names <label>
  And the mode shield uses the <tone> tone
  And the composer region visually matches <baseline> at <threshold> percent

Examples:
  | mode        | label       | tone    | baseline                  | threshold |
  | dontAsk     | Never ask   | never   | composer-icons-mode-never | 98        |
  | plan        | Plan        | plan    | composer-icons-mode-plan  | 98        |
  | ask         | Ask before edits | ask     | composer-icons-mode-ask   | 98        |
  | acceptEdits | Auto-accept edits | edits   | composer-icons-mode-edits | 98        |
  | auto        | Auto        | auto    | composer-icons-mode-auto  | 98        |
  | full        | Full access | full    | composer-icons-mode-full  | 98        |

Scenario Outline: long checkout names collapse before the model label truncates
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the harness logo is viewed in the narrow tier
  And the composer picker has the Claude catalog
  And the composer checkout is conduit-worktrees / feature/session-account-chip-redesign as worktree
  Then the model chip reads Sonnet 5 with a chevron
  And the checkout pill yields room before the model label and send
  And the model label remains Sonnet 5 before checkout labels
  And the composer region visually matches <baseline> at <threshold> percent
  When I open the composer checkout menu
  Then the composer checkout menu shows conduit-worktrees and feature/session-account-chip-redesign in full

Examples:
  | baseline                      | threshold |
  | composer-icons-e1-long-narrow | 98        |

Scenario Outline: narrow desktop composers keep send visible after checkout collapses
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the desktop composer is <width> pixels wide
  And the composer uses icons controls
  And the composer picker has the Claude catalog
  And the composer checkout is conduit-worktrees / feature/session-account-chip-redesign as worktree
  And the checkout has uncommitted changes, 14 ahead, 0 behind
  Then the composer has 2 rows
  And the model chip reads Sonnet 5 with a chevron
  And the composer checkout labels are none
  And the checkout pill yields room before the model label and send
  And send is fully inside the composer and its clipping ancestors
  And the composer region visually matches <baseline> at <threshold> percent
  When I type Verify the narrow composer into the composer
  And I send the composer message
  Then the daemon receives the sent text Verify the narrow composer
  When I open the composer checkout menu
  Then the composer checkout menu shows conduit-worktrees and feature/session-account-chip-redesign in full

Examples:
  | width | baseline                  | threshold |
  | 296   | composer-send-fit-296     | 98        |
  | 366   | composer-send-fit-366     | 98        |
  | 395   | composer-send-fit-395     | 98        |

Scenario Outline: desktop draft keeps two rows without a checkout
  Given the conduit app is served with the connected mockup
  And I start a new session
  And the harness logo is viewed in the <tier> tier
  And the composer uses icons controls
  And the Claude accounts are claude as personal, self as work
  And the composer picker has the Claude catalog
  When I set effort to high
  Then the desktop icons controls match Final in the <tier> tier
  And the icons draft has no checkout and keeps context below the composer
  And the model chip reads Sonnet 5 with a chevron
  And the composer region visually matches <baseline> at <threshold> percent

Examples:
  | tier   | baseline                 | threshold |
  | wide   | composer-icons-e3-wide   | 98        |
  | narrow | composer-icons-e3-narrow | 98        |

Scenario Outline: working composer shows a neutral circular stop
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  When the open session starts working
  Then the composer placeholder matches the <viewport> reply copy
  And stop is a 34 pixel neutral circle around a 10 pixel square
  And send is hidden while the field is empty
  And the composer region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | baseline                       | threshold |
  | phone    | composer-final-working-phone   | 98        |
  | desktop  | composer-final-working-desktop | 98        |

Scenario Outline: the picker root carries the agent and switches it
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  When I open the model picker
  Then the picker root sections and rows are harness, account, model, context, effort, agent, permissions, checkout
  And the model-picker region visually matches <baseline> at <threshold> percent
  When I view Agent choices in the picker
  Then the picker lists agents Planner, Reviewer
  When I choose agent Reviewer in the picker
  Then the daemon is asked to switch the agent to reviewer
  And the picker agent row reads Reviewer

Examples:
  | viewport | baseline                           | threshold |
  | phone    | composer-final-picker-root-phone   | 98        |
  | desktop  | composer-final-picker-root-desktop | 98        |

Scenario Outline: both goal prefixes show the teal goal pill and hint
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  When I type <goal> into the composer
  Then the composer shows goal send controls
  And the composer region visually matches <baseline> at <threshold> percent

Examples:
  | goal                               | baseline                  | threshold |
  | $goal Finish the accessibility work | composer-final-goal-dollar | 98        |
  | /goal Finish the accessibility work | composer-final-goal-slash  | 98        |

Scenario Outline: the dollar menu pins goal and reports compact context
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  And the mock daemon reports context 86 percent
  When I type $ into the composer
  Then the built-in menu pins $goal first with a teal icon
  And the command menu offers $btw
  And the command menu offers $compact
  And the compact command reports 86% context
  And the command menu does not offer $review
  And the compact command menu fits the composer width
  And the screen region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | baseline                   | threshold |
  | desktop  | composer-final-dollar-menu | 98        |
  | phone    | composer-final-dollar-menu | 98        |
