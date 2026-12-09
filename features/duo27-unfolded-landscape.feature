Feature: The unfolded Duo on iOS 27.2 is the desktop, with a one-row composer while typing

# Unfolded landscape on iOS 27.2 (conduit-test-tw49i.16, mockup cards 10-13).
# The status column sits outside the web view, so with the keyboard closed the
# page is the stock desktop layout. While typing, the composer's second row
# folds into one settings button that holds every composer setting (K2, from
# conduit-test-tw49i.3), leaving the field and Send beside it.
#
# The settings button's picker takes focus, which closes the keyboard. It must
# stay open until it is closed, and closing it brings back the normal composer.
#
# Coordinates are CSS px in the installed app's measured 867x669 layout
# viewport. The pose comes after the app loads: the emulated insets do not
# survive a navigation.

Background:
  Given the conduit app is served with the long-transcript mockup

Scenario Outline: With the keyboard closed the composer is the stock desktop one
  When the viewport is <viewport>
  Then the layout pose is <pose>
  And the composer is the stock two-row composer
  And the composer region visually matches <composer> at <threshold> percent

  Examples:
  | viewport                                               | pose                     | composer                | threshold |
  | a duo unfolded landscape on iOS 27.2                   | duo27-unfolded-landscape | duo27-ul-composer-stock | 98        |
  | a duo unfolded landscape on iOS 27.2 in a Safari tab   | desktop                  | duo27-ul-composer-stock | 98        |

Scenario Outline: While typing the composer is one row of the settings button, the field and Send
  When the viewport is a duo unfolded landscape on iOS 27.2
  And I focus the composer
  And I type <text> into the composer
  Then the keyboard is open
  And the composer is one row of the settings button, the field and Send
  And the composer region visually matches <composer> at <threshold> percent

  Examples:
  | text              | composer             | threshold |
  | Ship the release  | duo27-ul-composer-k2 | 98        |

Scenario: Typing in a Safari tab keeps the stock composer
  When the viewport is a duo unfolded landscape on iOS 27.2 in a Safari tab
  And I focus the composer
  Then the keyboard is open
  And the composer is the stock two-row composer

Scenario: The settings button's picker stays open when the keyboard closes, and closing it restores the composer
  When the viewport is a duo unfolded landscape on iOS 27.2
  And I focus the composer
  And I tap the composer's Model control
  And I close the keyboard
  Then the keyboard is closed
  And the composer settings hold the model, permissions and checkout rows
  When I close the model picker
  Then the composer is the stock two-row composer

Scenario: With Words saved, the settings button's picker stays open when the keyboard closes
  Given a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  When the viewport is a duo unfolded landscape on iOS 27.2
  And I open settings to the General section
  And I choose Words for composer controls
  Then the words row is below the composer border
  When I focus the composer
  Then the composer is one row of the settings button, the field and Send
  When I tap the composer's Model control
  And I close the keyboard
  Then the keyboard is closed
  When I select context window 1m in the picker
  Then the picker context 1m is selected and the composer reflects 1M
  When I close the model picker
  Then the words row is below the composer border

Scenario: With Words saved and the keyboard closed, the Model word's picker opens and stays open
  Given a session already exists on the Claude harness
  And the composer picker has the Claude catalog
  When the viewport is a duo unfolded landscape on iOS 27.2
  And I open settings to the General section
  And I choose Words for composer controls
  And I tap the model word
  Then the keyboard is open
  And the word opens the picker at Model
  And the words row is below the composer border

# A first launch of the installed app can open More's menu off the top of the
# screen until a rotation (conduit-test-tw49i.19). Floating UI, in WebKit and
# with fixed positioning, adds visualViewport.offsetTop to the button's
# position, so a stale offset moves the menu by that much.
Scenario: More's menu opens on screen below More even when WebKit reports a stale visual viewport offset
  When the viewport is a duo unfolded landscape on iOS 27.2
  And WebKit reports the visual viewport 400px above the page
  And I open the session overflow menu
  Then the session overflow menu hangs on screen below More
