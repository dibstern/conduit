
Feature: The folded iPhone Duo on iOS 27.2 keeps a one-row composer until typing starts

# Mockup https://davids-mac-studio.tail662561.ts.net/tsp/duo-27/ (folded
# portrait cards 1, 4 and 5), beads conduit-test-tw49i.14 and .18. With the
# keyboard closed the composer is one row: Attach, Model, field, Send. The
# mockup puts Model after the field; the user moved it beside Attach, and the
# field fills the rest. No neighbours sit further apart than Attach and Model
# do in the full composer, 18 pixels. Effort, Permissions and Directory wait in
# the Model sheet, which grows out of Model. Typing hands off to the full
# two-row composer: they bud out of Model into the second row, and fold back
# into it when the keyboard closes.

Background:
  Given the conduit app is served with the long-transcript mockup
  And a session already exists on the Claude harness
  And the viewport is a duo folded portrait on iOS 27.2
  And the model offers effort levels low, medium, high, xhigh, max
  And the mock relay reports context 42 percent

Scenario: With the keyboard closed the composer is one row, with the context hairline under it
  Then the keyboard is closed
  And the composer shows Attach, Model, field, Send on one row, none more than 18 pixels apart
  And the context hairline sits under the composer
  And the screen region visually matches fp-keyboard-closed at 99 percent

Scenario: Typing hands off to the full two-row composer, and closing the keyboard folds it back
  When I focus the composer
  Then the keyboard is open
  And Effort, Permissions and Directory bud out of Model
  And the composer shows the field above Attach, Model, Effort, Permissions, Directory, Send on one row
  And the screen region visually matches fp-keyboard-open at 99 percent
  When I close the keyboard
  Then Effort, Permissions and Directory fold back into Model
  And the composer shows Attach, Model, field, Send on one row, none more than 18 pixels apart

Scenario: A draft that wraps keeps the one-row composer once the keyboard closes
  When I type Check that a long draft wraps onto several lines and still leaves the composer one row once the keyboard closes into the composer
  Then the keyboard is open
  When I close the keyboard
  Then the composer has 1 row
  And the composer shows Attach, Model, field, Send on one row, none more than 18 pixels apart
  And the screen region visually matches fp-long-draft-closed at 99 percent

Scenario: The Model sheet grows out of Model and holds Effort, Permissions and Directory
  When I open the phone Session panel
  Then the Model sheet grows out of Model
  And the Model sheet holds the Effort, Permissions and Checkout rows
  And the screen region visually matches fp-model-sheet at 99 percent
