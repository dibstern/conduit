Feature: The iPhone Duo unfolded portrait on iOS 27.2 has room for the chips in the header and the desktop composer

# Unfolded portrait is 669x869 with no strip (conduit-test-tw49i.17), wide
# enough that the goal and tasks chips join the header row beside a labelled
# Settle, and the composer is the desktop two-row layout: the message field
# over a row with the whole model name and the project-branch checkout.
# Typing folds the chips into the header's subline as on the folded Duo, and
# Settle keeps its label.

Background:
  Given the conduit app is served with the long-transcript mockup
  When the viewport is a duo unfolded portrait on iOS 27.2
  And goal details are available for a working goal
  And the session has 4 live background tasks
  And the composer checkout is conduit / main as branch

Scenario: With the keyboard closed the header carries the chips and Settle, over the desktop composer
  When I close the keyboard
  Then the keyboard is closed
  And the layout pose is duo27-unfolded-portrait
  And the header row ends with Pursuing 3 checks, 4 tasks, Settle, More, side by side
  And the transcript clears the header at y 55
  And the strip rail is absent and Send or Stop sits in the composer
  And the composer's second row reads Opus and conduit · main in full
  And the composer ends 18 pixels above the bottom of the screen
  And the session-bar region visually matches duo27-up-header at 98 percent
  And the composer region visually matches duo27-up-composer at 98 percent

Scenario: With the keyboard open the chips fold into the subline and Settle keeps its label
  When I focus the composer
  Then the keyboard is open
  And the chip row folds into the header's goal and tasks marks
  And the header row ends with Settle, More, side by side
  And the composer's second row reads Opus and conduit · main in full
  And the session-bar region visually matches duo27-up-header-typing at 98 percent

Scenario: A toast lands under the header, not over it
  When Usage footer session 2 starts asking for approval
  Then 1 toasts stack 8 pixels under the header, newest on top, at most 400 pixels wide and centred between x 0 and x 669
