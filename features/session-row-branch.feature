Feature: Session rows show their project, state, last update and git branch

# Three lines: project with the state word at its right end, title, then the
# last update with the git icon at the bottom right.
Scenario Outline: Worktree rows show a worktree icon and Local rows a branch icon
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the sidebar has an existing worktree on <existing_branch>, a new worktree on <new_branch> and a Local session on <local_branch>
  Then the session list is open
  And the "Existing worktree" session row shows project "myapp" and a worktree icon for "<existing_branch>"
  And the "New worktree" session row shows project "myapp" and a worktree icon for "<new_branch>"
  And the "Local session" session row shows project "myapp" and a branch icon for "<local_branch>"
  And the "Local session" session row was last updated "<local_updated>"
  And the session-list region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | existing_branch  | new_branch       | local_branch | local_updated  | baseline                   | threshold |
  | desktop  | feature/existing | conduit/parallel | main         | Today 9:38 AM  | session-row-branch-desktop | 98        |
  | phone    | feature/existing | conduit/parallel | main         | Today 9:38 AM  | session-row-branch-phone   | 98        |

Scenario Outline: Hovering the git icon names the branch and any worktree
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the sidebar has an existing worktree on feature/existing, a new worktree on conduit/parallel and a Local session on main
  When I hover the git icon on the "<title>" session row
  Then the git tooltip reads "<tooltip>"

Examples:
  | title             | tooltip                                           |
  | Existing worktree | Worktree: /worktrees/existing (feature/existing)  |
  | Local session     | main                                              |

Scenario: On the phone, tapping the git icon shows the branch without opening the session
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And the sidebar has an existing worktree on feature/existing, a new worktree on conduit/parallel and a Local session on main
  And the session list is open
  When I tap the git icon on the "Existing worktree" session row
  Then the git tooltip reads "Worktree: /worktrees/existing (feature/existing)"
  And the session list is open
  And the session-list region visually matches session-row-branch-phone-tap at 98 percent

Scenario Outline: Session rows name their state at the top right and idle rows stay quiet
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the sidebar has an unread, a working, a pinned, a reply-needed and an idle session
  Then the "Unread row" session row's state reads "Unread"
  And the "Working row" session row's state reads "Working"
  And the "Pinned row" session row's state reads "Pinned"
  And the "Reply row" session row's state reads "Reply"
  And the "Idle row" session row shows no state
  And the "Idle row" session row shows project "myapp" and no git icon
  And the session-list region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | baseline                  | threshold |
  | desktop  | session-row-states-desktop | 98        |
  | phone    | session-row-states-phone   | 98        |

# Projects stay separate even when their main folders share repository identity.
Scenario Outline: Session rows show their project title for shared and separate repositories
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the sidebar has sessions in two projects for a shared repository and one project for a lone repository
  When I select All projects in the session list
  Then the session list is open
  And the "First project session" session row shows project "<first_project_label>" and a branch icon for "main"
  And the "Second project session" session row shows project "<second_project_label>" and a branch icon for "main"
  And the "Lone repository session" session row shows project "<lone_label>" and a branch icon for "main"
  And the session list grouping screenshot is saved as <artifact>

Examples:
  | viewport | first_project_label | second_project_label | lone_label    | artifact                        |
  | desktop  | Checkout one        | Checkout two         | Solo checkout | repository-session-rows-desktop |
  | phone    | Checkout one        | Checkout two         | Solo checkout | repository-session-rows-phone   |
