Feature: A Draft whose send did not start says so in the sidebar
  A failed launch leaves its error on the Draft. The Draft's sidebar row marks it,
  so the failure shows without opening the Draft.

  Scenario Outline: A failed Draft's row says Not started until its error clears
    Given the conduit app is served with the connected mockup
    And the viewport is a <viewport>
    And the sidebar has a Draft whose launch failed with "Could not create worktree: fatal: a branch named 'conduit/fix-flaky-sidebar' already exists"
    Then the Draft sidebar row says it did not start: "Could not create worktree: fatal: a branch named 'conduit/fix-flaky-sidebar' already exists"
    And the session-list region visually matches draft-sidebar-launch-error-<viewport> at 99 percent
    When the Draft is edited on another device
    Then the Draft sidebar row shows no launch error

    Examples:
      | viewport |
      | desktop  |
      | phone    |
