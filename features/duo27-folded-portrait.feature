Feature: The folded iPhone Duo on iOS 27.2 keeps a one-row composer until it opens

# Mockup https://davids-mac-studio.tail662561.ts.net/tsp/composer-spacing/
# (card 5, Expand), bead conduit-test-1ogq9; first built for conduit-test-tw49i.14
# and .18. With the keyboard closed the composer is one row: Expand, field,
# Send. Expand is the model's logo with a plus badge. Tapping it opens the same
# two-row composer the keyboard opens, its controls budding out of where Expand
# was; Send, Escape or a tap outside folds it back. Typing opens the same
# two-row composer, and closing the keyboard folds it back.

Background:
  Given the conduit app is served with the long-transcript mockup
  And a session already exists on the Claude harness
  And the viewport is a duo folded portrait on iOS 27.2
  And the model offers effort levels low, medium, high, xhigh, max
  And the mock daemon reports context 42 percent
  And the handoff settles

Scenario: With the keyboard closed the composer is one row, with the context hairline under it
  Then the keyboard is closed
  And the composer shows Expand, field, Send on one row, none more than 18 pixels apart
  And the context hairline sits under the composer
  And nothing can scroll the screen sideways
  And the screen region visually matches fp-keyboard-closed at 99 percent

Scenario: Expand opens the keyboard's two-row composer without the keyboard
  When I tap the composer's Expand control
  Then the keyboard is closed
  And Attach, Effort, Permissions and Directory bud out of Model
  And the composer shows the field above Attach, Model, Effort, Permissions, Directory, Send on one row
  And the screen region visually matches fp-expanded at 99 percent

Scenario Outline: Send folds the open composer back to one row
  When I tap the composer's Expand control
  And the handoff settles
  And I type <message> into the composer
  And the handoff settles
  And I tap the composer's Send control
  Then the daemon receives the sent text <message>
  # Stop comes from the server's row, which reports the turn the send started.
  When the open session starts working
  And I close the keyboard
  Then the composer shows Expand, field, Stop on one row, none more than 18 pixels apart

Examples:
  | message     |
  | hello world |

Scenario Outline: <gesture> folds the open composer back to one row
  When I tap the composer's Expand control
  And the handoff settles
  And I <gesture>
  Then the composer shows Expand, field, Send on one row, none more than 18 pixels apart

Examples:
  | gesture                       |
  | press Escape                  |
  | tap the transcript            |

Scenario: Closing the keyboard folds the open composer back to one row
  When I tap the composer's Expand control
  And the handoff settles
  And I focus the composer
  Then the keyboard is open
  When I close the keyboard
  And the handoff settles
  Then the composer shows Expand, field, Send on one row, none more than 18 pixels apart

Scenario: Typing hands off to the full two-row composer, and closing the keyboard folds it back
  When I focus the composer
  Then the keyboard is open
  And Attach, Effort, Permissions and Directory bud out of Model
  And the composer shows the field above Attach, Model, Effort, Permissions, Directory, Send on one row
  And the screen region visually matches fp-keyboard-open at 99 percent
  When I close the keyboard
  Then Attach, Effort, Permissions and Directory fold back into Model
  And the composer shows Expand, field, Send on one row, none more than 18 pixels apart

Scenario: A draft that wraps keeps the one-row composer once the keyboard closes
  When I type Check that a long draft wraps onto several lines and still leaves the composer one row once the keyboard closes into the composer
  Then the keyboard is open
  When I close the keyboard
  Then the composer has 1 row
  # The field grows above Expand and Send, which stay on its last line.
  And the composer shows Expand, Send on one row
  And the screen region visually matches fp-long-draft-closed at 99 percent

Scenario: The Model sheet grows out of Model and holds Effort, Permissions and Directory
  When I tap the composer's Expand control
  And the handoff settles
  And I open the phone Session panel
  Then the Model sheet grows out of Model
  And the Model sheet holds the Effort, Permissions and Checkout rows
  And the screen region visually matches fp-model-sheet at 99 percent
  # Closing the sheet folds the row, so focus returns to Expand rather than the hidden Model.
  When I press Escape
  And the handoff settles
  Then the composer shows Expand, field, Send on one row
  And the composer's Expand control is focused
