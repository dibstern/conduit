Feature: The Browser view shows a session's Browser Tab in the desktop right pane, and its toggle switches who drives it

Background:
  Given the conduit app is served with the connected mockup

Scenario: V1 Claude drives the checkout while its Run is in progress
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3 beside an API docs tab
  And the session's Run is in progress
  When I open the Browser view
  And I widen the Browser pane as far as it goes
  Then the Driver toggle reads Claude is driving · Take control
  And the address reads localhost:5173/checkout
  And the Browser tabs read Checkout · harbor, API docs
  And the agent's ring shows on the page with the agent's pointer
  And the right-pane region visually matches browser-view-claude-driving at 98 percent

Scenario: The toggle says Claude has control until a Run starts
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  Then the Driver toggle reads Claude has control · Take control
  When the session's Run starts
  Then the Driver toggle reads Claude is driving · Take control

Scenario: The toggle sends one Driver switch at the current epoch, and the view follows the Driver the daemon echoes
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  And I click the Driver toggle
  Then the view has sent Driver switches to user at epoch 3
  And the Driver toggle reads Claude has control · Take control
  And the agent's ring shows on the page with the agent's pointer
  When the tab's stream echoes the Driver user at epoch 4
  Then the Driver toggle reads You're driving · Hand back to Claude
  And your ring shows on the page without the agent's pointer
  When I click the Driver toggle
  Then the view has sent Driver switches to user at epoch 3, agent at epoch 4
  When the tab list echoes the Driver agent at epoch 5
  Then the Driver toggle reads Claude has control · Take control
  And the agent's ring shows on the page with the agent's pointer

Scenario: V3 you drive the checkout with the tab's ⋯ menu open
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4 beside an API docs tab
  When I open the Browser view
  And I widen the Browser pane as far as it goes
  Then the Driver toggle reads You're driving · Hand back to Claude
  And your ring shows on the page without the agent's pointer
  When I open the tab's ⋯ menu
  Then the right-pane region visually matches browser-view-you-driving-menu at 98 percent

Scenario: Choosing an appearance sends it once, and the menu checks the appearance the daemon echoes
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  Then the ⋯ menu checks the appearance Page default
  When I choose the appearance Dark
  Then the view has sent one appearance change to dark
  And the ⋯ menu checks the appearance Page default
  When the tab list echoes the appearance dark
  Then the ⋯ menu checks the appearance Dark

Scenario: Choosing a viewport preset sends it to the tab
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  And I choose the Tablet viewport
  Then the view has sent one viewport change to the tablet preset

Scenario: The tab's controls stay inside the pane at its default and narrowest widths
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  Then the tab's controls fit inside the pane
  When I narrow the Browser pane as far as it goes
  Then the tab's controls fit inside the pane
  And the right-pane region visually matches browser-view-narrowest at 98 percent

Scenario: V5 Codex drives the checkout in neutral ink
  Given the configured Harness choices are Claude, OpenCode, Codex
  And a session is bound to the Codex instance codex-work
  And the session's agent drives its checkout Browser Tab at epoch 3 beside an API docs tab
  And the session's Run is in progress
  When I open the Browser view
  And I widen the Browser pane as far as it goes
  Then the Driver toggle reads Codex is driving · Take control
  And the agent's ring shows on the page with the agent's pointer
  And the right-pane region visually matches browser-view-codex-driving at 98 percent
