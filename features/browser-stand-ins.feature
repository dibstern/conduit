Feature: The page's select menus and dialogs show as conduit stand-ins over the Browser Tab, which you answer while you drive

Background:
  Given the conduit app is served with the connected mockup

Scenario: V24 you choose a shipping option from the page's select menu, drawn under its field
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I open the overflow session sheet
  And I choose the Browser view card
  And the tab's stream opens the Shipping select menu
  Then the select menu reads Standard · 3–5 days (chosen), Express · 1–2 days, Pick up in store
  And the select menu sits 6 pixels under the Shipping field, as wide as it
  And the right-pane region visually matches phone-browser-select-menu at 98 percent
  When I choose Express · 1–2 days from the select menu
  Then the page has received the select choices express
  When the tab's stream closes the select menu
  Then no select menu shows

Scenario: A select at the foot of the page opens its menu over the field, where the options fit
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I open the overflow session sheet
  And I choose the Browser view card
  And the tab's stream opens the Gift note select menu
  Then the select menu sits 6 pixels over the Gift note field, as wide as it
  And the select menu reads Standard · 3–5 days (chosen), Express · 1–2 days, Pick up in store

Scenario: A press off the select menu closes it without clicking the page
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I open the overflow session sheet
  And I choose the Browser view card
  And the tab's stream opens the Shipping select menu
  And I tap the page at 196, 160
  Then the page has received the select choices none

Scenario Outline: Your keys move through the page's select menu and pick from it, and none reach the page while it is open
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  And the tab's stream opens the Shipping select menu
  Then the select option Standard · 3–5 days has focus
  When I press <keys> in the select menu
  Then the page has received the select choices <choices>

  Examples:
    | keys                                 | choices |
    | ArrowDown, Enter                     | express |
    | ArrowDown, ArrowDown, ArrowUp, Enter | express |
    | End, Space                           | pickup  |
    | Escape                               | none    |
    | Tab                                  | none    |

Scenario: Space presses the page's select or button, and types a space only into a field that takes typing
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  And I click the page at 156, 300
  And I press Space in the page
  And the page reports its field focused, and the view has heard
  And I press Space in the page
  Then the page has received Space as a key press, then as text

Scenario: V25 the page's confirm is pinned to the top of the page while you drive, and your answer goes to the page
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I open the overflow session sheet
  And I choose the Browser view card
  And the tab's stream opens the page's confirm Remove Enamel mug from your cart?
  Then the page dialog reads localhost:5173 says, Remove Enamel mug from your cart?, Cancel, OK
  And the page dialog is pinned to the top of the page, with the page below it
  And the right-pane region visually matches phone-browser-dialog at 98 percent
  When I click OK in the page dialog
  Then the page has received the dialog answers accept

Scenario Outline: You answer each kind of page dialog, and only you give a sign-in its credentials
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  And the tab's stream opens the page's <kind> <message>
  And I fill the page dialog with <fields>
  And I click <button> in the page dialog
  Then the page has received the dialog answers <answer>

  Examples:
    | kind      | message                          | fields     | button  | answer                 |
    | alert     | Your cart was saved.             | nothing    | OK      | accept                 |
    | confirm   | Remove Enamel mug from your cart? | nothing    | Cancel  | cancel                 |
    | prompt    | Name this cart                   | Weekend    | OK      | accept with Weekend    |
    | httpAuth  | localhost:5173 asks you to sign in. | ada secret | Sign in | sign in as ada:secret  |
    | httpAuth  | localhost:5173 asks you to sign in. | ada secret | Cancel  | cancel                 |

Scenario Outline: Enter and Escape answer the page's <kind>, even after you click the page or the dialog's message, and then your keys go back to the page
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  And I click the page at 100, 100
  And the tab's stream opens the page's <kind> <message>
  And I click the page at 360, 600
  And I click the page dialog's message
  And I press <key> in the page dialog
  Then the page has received the dialog answers <answer>
  And the keyboard input has focus

  Examples:
    | kind    | message                           | key    | answer |
    | alert   | Your cart was saved.              | Enter  | accept |
    | confirm | Remove Enamel mug from your cart? | Enter  | accept |
    | confirm | Remove Enamel mug from your cart? | Escape | cancel |

Scenario: V26 while Claude drives, its stand-in says Claude is answering, and Take control makes the dialog yours
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  And the session's Run is in progress
  When I open the overflow session sheet
  And I choose the Browser view card
  And the tab's stream opens the page's confirm Remove Enamel mug from your cart?
  Then the page dialog says Claude is answering… with Take control, and its answers are disabled
  And the right-pane region visually matches phone-browser-dialog-claude-answering at 98 percent
  When I click Take control in the page dialog
  Then the view has sent Driver switches to user at epoch 3
  When the tab's stream echoes the Driver user at epoch 4
  Then the page dialog's answers are enabled
  When I click OK in the page dialog
  Then the page has received the dialog answers accept
