Feature: The folded iPhone Duo in landscape on iOS 27.2 keeps every composer control on one row

# Mockup https://davids-mac-studio.tail662561.ts.net/tsp/duo-27/ (folded
# landscape cards 7 and 9), bead conduit-test-tw49i.15. Folded landscape is
# 594x466 with no strip, wide enough for the goal and tasks chips in the header
# row and for one composer row holding every control: Attach, Model with its
# name, Effort, Permissions, Directory, the field filling the rest, then Send.
# Model leads, after Attach, by the user's call over the mockup's order. Nothing
# waits in a sheet, so typing keeps the same row; the chips fold into the
# header's subline as on the other Duo poses.

Background:
  Given the conduit app is served with the long-transcript mockup
  And a session already exists on the Claude harness
  And the viewport is a duo folded landscape on iOS 27.2
  And the model offers effort levels low, medium, high, xhigh, max
  And the mock daemon reports context 42 percent
  And goal details are available for a working goal
  And the session has 4 live background tasks

Scenario: With the keyboard closed the chips sit in the header row over a one-row composer
  Then the keyboard is closed
  And the layout pose is duo27-folded-landscape
  And the header row ends with Pursuing 3 checks, 4 tasks, More, side by side
  And the transcript clears the header at y 55
  And the composer shows Attach, Model, Effort, Permissions, Directory, field, Stop on one row
  And the field fills the row from Directory to Stop
  And the model chip reads Opus with a chevron
  And the context hairline sits under the composer
  And the composer ends 18 pixels above the bottom of the screen
  And the screen region visually matches fl-keyboard-closed at 99 percent

Scenario: Typing keeps the one-row composer and folds the chips into the subline
  When I focus the composer
  Then the keyboard is open
  And the chip row folds into the header's goal and tasks marks
  And the composer shows Attach, Model, Effort, Permissions, Directory, field, Stop on one row
  And the field fills the row from Directory to Stop
  And the model chip reads Opus with a chevron
  And the screen region visually matches fl-keyboard-open at 99 percent
  When I close the keyboard
  Then the header row ends with Pursuing 3 checks, 4 tasks, More, side by side

Scenario: A draft that wraps keeps every control on the one row
  When I type Check that a long draft wraps onto several lines and still leaves every control on the one row beside it into the composer
  Then the keyboard is open
  And the composer has 1 row
  And the composer shows Attach, Model, Effort, Permissions, Directory, field, Send, Stop on one row
  And the field fills the row from Directory to Send
