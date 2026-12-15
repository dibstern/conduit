Feature: A session's Browser Tab floats in a player over that session's chat while no Browser view shows it

Background:
  Given the conduit app is served with the connected mockup

Scenario: V2 choosing Terminal on the desktop floats the Browser in a mini-player, and its panel button puts it back in the pane
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  And the session's Run is in progress
  When I open the Browser view
  And I choose Terminal from the views rail
  Then the Terminal shows and the mini-player floats the checkout over chat
  And the screen region visually matches browser-player-desktop at 98 percent
  When I choose the player's panel button
  Then the Browser shows in the pane and no player floats

Scenario: The mini-player scales the page and never resizes the tab
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  Then the player shows Checkout · harbor
  And the player attached to the checkout as a mini viewer and never reported a size

Scenario: A tab the agent opens shows in the player while the pane keeps its view
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I choose Files from the views rail
  And the session's agent opens a search results tab
  Then the player shows Search · harbor
  And the pane still shows Files

Scenario: The mini-player drags to any corner
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  Then the player sits in the bottom right corner
  When I drag the player toward the top left
  Then the player sits in the top left corner

Scenario: The player shows only in the session that owns the tab
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  And another session "Other session" is listed in the sidebar
  Then the player shows Checkout · harbor
  When I switch to the "Other session" session from the sidebar
  Then no player floats

Scenario: V10 closing the phone Browser leaves the tab floating over chat; minimise hides it and the views sheet's Browser brings it back
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I open the overflow session sheet
  And I choose the Browser view card
  And I close the phone Browser
  Then the floating player shows the checkout over chat
  And the screen region visually matches phone-browser-player at 98 percent
  When I minimise the player
  Then no player floats
  When I open the overflow session sheet
  And I choose the Browser view card
  And I close the phone Browser
  Then the floating player shows the checkout over chat

Scenario: The phone player drags to any corner, and a tap docks it above the composer
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I drag the player toward the top left
  Then the player sits in the top left corner
  When I tap the player
  Then the dock shows the checkout above the composer

Scenario: V11 the dock shows who drives; tapping its page while the agent drives sends nothing and says to take control
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  And the session's Run is in progress
  When I tap the player
  Then the dock shows the checkout above the composer
  And the Driver toggle reads Claude is driving Take control
  When I tap the docked page at 196, 200
  Then the dock says Claude is driving. Use Take control to use the page.
  And the page has received no input
  And the screen region visually matches phone-browser-dock at 98 percent
  When I expand the dock
  Then the phone Browser shows the checkout full screen
  When I close the phone Browser
  Then the floating player shows the checkout over chat

Scenario: The dock fits a landscape page's width, so its edges show
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I tap the player
  Then the dock shows the checkout above the composer
  When the checkout streams a landscape frame
  Then the dock shows the page's full width, from its top

Scenario: Swiping the dock down floats the player again
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I tap the player
  And I swipe the dock down
  Then the floating player shows the checkout over chat
  And the page has received no input

Scenario: Panning the docked page moves the dock down the tab's screen, then scrolls the page past its bottom, and the dock stays
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I tap the player
  And I pan the docked page up by 120 pixels
  Then the dock shows the tab's screen from 120 pixels down
  When I pan the docked page up to the bottom of the tab's screen
  And I pan the docked page up by 120 pixels
  Then the dock shows the checkout above the composer
  And the page has received wheel scrolling down by 120 screen pixels

Scenario: V12 tapping a page field in the dock while you drive opens the full view with the field above the keyboard
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I tap the player
  And I tap the docked page at 196, 200
  Then the page has received one tap within a screen pixel of 196, 200
  When the tab's stream reports the page's field focused
  Then the phone Browser shows the checkout full screen
  And the keyboard input has focus
  When the keyboard opens, taking 336 pixels of the visual viewport
  Then the field at 200 shows above the keyboard, and the driving frame runs on under it
  And the view has only ever reported the size 393 × 754
  And the screen region visually matches phone-browser-dock-page-field at 98 percent

Scenario: V13 focusing the composer floats the dock until the keyboard closes
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I tap the player
  Then the dock shows the checkout above the composer
  When I focus the composer
  And the keyboard opens, taking 336 pixels of the visual viewport
  Then the floating player shows the checkout over chat
  And the player sits in the top right corner
  And the screen region visually matches phone-browser-dock-composer at 98 percent
  When I close the keyboard
  Then the dock shows the checkout above the composer
