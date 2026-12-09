Feature: The iPhone Duo on iOS 27.2 keeps the Duo header and chip row without the strip rail

# iOS 27.2 has no right-edge strip (conduit-test-tw49i.13), so the strip rail
# never renders. The pieces that never needed the strip carry over: the Duo
# session header, the chip row under it, and the composer's 18px gap to the
# bottom edge. Unfolded landscape stays the wide desktop layout.
#
# Coordinates are CSS px in the installed app's measured layout viewports:
# folded portrait 382x678, folded landscape 594x466. Folded landscape and
# unfolded portrait put the chips in the header row, so their chip row is the
# header row: features/duo27-folded-landscape.feature and
# features/duo27-unfolded-portrait.feature.

Background:
  Given the conduit app is served with the long-transcript mockup

Scenario Outline: A <pose> shows the Duo header and chip row, and no strip rail
  When the viewport is a duo <pose> on iOS 27.2
  And goal details are available for a working goal
  And the session has 4 live background tasks
  Then the layout pose is <marker>
  And the chip row reads Pursuing 3 checks, 4 tasks across y <chips_top> to <chips_bottom>
  And the transcript clears the header at y <clear>
  And the strip rail is absent and Send or Stop sits in the composer
  And the session-bar region visually matches <header> at <threshold> percent
  When I close the keyboard
  Then the composer ends 18 pixels above the bottom of the screen

  Examples:
  | pose              | marker                  | header            | threshold | chips_top | chips_bottom | clear |
  | folded portrait   | duo27-folded-portrait   | duo27-fp-header   | 98        | 58        | 102          | 103   |
  | folded landscape  | duo27-folded-landscape  | duo27-fl-header   | 98        | 10        | 54           | 55    |

Scenario Outline: A toast in a <pose> lands under the chip row, not over it
  When the viewport is a duo <pose> on iOS 27.2
  And goal details are available for a working goal
  And the session has 4 live background tasks
  Then the chip row reads Pursuing 3 checks, 4 tasks across y <chips_top> to <chips_bottom>
  When Usage footer session 2 starts asking for approval
  Then 1 toasts stack 8 pixels under the header, newest on top, at most 400 pixels wide and centred between x 0 and x <width>

  Examples:
  | pose              | width | chips_top | chips_bottom |
  | folded portrait   | 382   | 58        | 102          |
  | folded landscape  | 594   | 10        | 54           |

Scenario: Unfolded landscape is the wide desktop layout, with no strip rail
  When the viewport is a duo unfolded landscape on iOS 27.2
  Then the layout pose is duo27-unfolded-landscape
  And the layout is wide
  And the chip row is absent
  And the strip rail is absent and Send or Stop sits in the composer
