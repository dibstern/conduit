Feature: Conduit recognises the iPhone Duo's pose in the installed app

Background:
  Given the conduit app is served with the connected mockup

Scenario Outline: Each measured Duo pose marks the layout
  When the viewport is a duo <pose>
  Then the layout pose is <marker>
  And the layout is <layout>

Examples:
  | pose               | marker                 | layout  |
  | folded portrait    | duo-folded-portrait    | compact |
  | folded landscape   | duo-folded-landscape   | compact |
  | unfolded landscape | duo-unfolded-landscape | wide    |
  | unfolded portrait  | duo-unfolded-portrait  | compact |

Scenario Outline: Look-alikes keep today's layout
  When the viewport is <viewport>
  Then the layout pose is <marker>
  And the layout is <layout>

Examples:
  | viewport                                           | marker  | layout  |
  | a duo folded portrait in a Safari tab              | phone   | compact |
  | a duo unfolded landscape in a Safari tab           | desktop | wide    |
  | an installed landscape iPhone with 59pt side insets | desktop | wide    |

# iOS 27.2 dropped the strip: every pose reports side insets 0 and bottom 34, so
# the pose comes from the screen, 466x678 in either order, and the layout
# viewport's size band. The measured sizes sit inside each band.
Scenario Outline: Each iOS 27.2 Duo pose marks the layout from its screen and size
  When the viewport is a duo <pose> on iOS 27.2
  Then the layout pose is <marker>
  And the layout is <layout>

Examples:
  | pose               | marker                   | layout  |
  | folded portrait    | duo27-folded-portrait    | compact |
  | folded landscape   | duo27-folded-landscape   | compact |
  | unfolded landscape | duo27-unfolded-landscape | wide    |
  | unfolded portrait  | duo27-unfolded-portrait  | compact |

Scenario Outline: iOS 27.2 look-alikes keep today's layout
  When the viewport is <viewport>
  Then the layout pose is <marker>
  And the layout is <layout>

Examples:
  | viewport                                                   | marker  | layout  |
  | a duo folded portrait on iOS 27.2 in a Safari tab          | phone   | compact |
  | a duo folded portrait on iOS 27.2 with a 430x932 screen    | phone   | compact |
  | a duo unfolded landscape on iOS 27.2 with a 430x932 screen | desktop | wide    |

Scenario: The pose follows folding and rotation but not the keyboard
  When the viewport is a duo folded portrait
  Then the layout pose is duo-folded-portrait
  When the keyboard opens, taking 300 pixels of the visual viewport
  Then the layout pose is duo-folded-portrait
  When the viewport is a duo folded landscape
  Then the layout pose is duo-folded-landscape
  When the viewport is a duo unfolded landscape
  Then the layout pose is duo-unfolded-landscape
  When the viewport is a duo unfolded portrait
  Then the layout pose is duo-unfolded-portrait

Scenario: The iOS 27.2 pose follows folding and rotation but not the keyboard
  When the viewport is a duo folded portrait on iOS 27.2
  Then the layout pose is duo27-folded-portrait
  When the keyboard opens, taking 300 pixels of the visual viewport
  Then the layout pose is duo27-folded-portrait
  When the viewport is a duo folded landscape on iOS 27.2
  Then the layout pose is duo27-folded-landscape
  When the viewport is a duo unfolded landscape on iOS 27.2
  Then the layout pose is duo27-unfolded-landscape
  When the viewport is a duo unfolded portrait on iOS 27.2
  Then the layout pose is duo27-unfolded-portrait

# A wide layout has no home-indicator dock: the session list runs to the bottom
# edge like desktop. iOS still reports a 34pt bottom inset on the unfolded Duo,
# and adding it to the composer's 22px lifted the composer 56px off the edge.
# Focus drops the inset, so the composer must be blurred, as on the device.
Scenario Outline: A wide pose's composer keeps the desktop gap to the bottom edge
  When the viewport is <viewport>
  And I close the keyboard
  Then the layout is wide
  And the composer ends 22 pixels above the bottom of the screen

Examples:
  | viewport                                            |
  | a duo unfolded landscape                            |
  | a duo unfolded landscape on iOS 27.2                |
  | an installed landscape iPhone with 59pt side insets |
