Feature: The Browser view shows a session's Browser Tab in the desktop right pane or full screen on the phone, and its toggle switches who drives it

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

Scenario: Choosing Fill sends this pane's size again, since another view may have resized the tab since
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  Then choosing Fill the pane sends it, with this pane's size again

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

Scenario: A pane too narrow for the tab strip picks a tab from the tab count
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3 beside an API docs tab
  When I open the Browser view
  And I narrow the Browser pane as far as it goes
  Then the tab count reads 2
  When I choose the tab API docs from the tab count
  Then the address reads localhost:5173/docs/api

Scenario: V7 on the phone, Browser is the second view card while the session has a tab, and opens the full view
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3 beside an API docs tab
  When I open the overflow session sheet
  Then the view cards read Chat, Browser, Terminal, Diff, Files at today's size
  And the session-sheet region visually matches phone-view-cards-browser at 98 percent
  When I choose the Browser view card
  Then the Driver toggle reads Claude has control Take control

Scenario: V8 Claude drives the checkout on the phone, its toggle between the title and the tab count
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3 beside an API docs tab
  And the session's Run is in progress
  When I open the overflow session sheet
  And I choose the Browser view card
  Then the Driver toggle reads Claude is driving Take control
  And the phone header reads Browser, then the 44px Driver toggle, then the tab count 2, then close
  And the agent's ring shows on the page with the agent's pointer
  And the right-pane region visually matches phone-browser-claude-driving at 98 percent

Scenario: On the phone, the tab count closes the shown tab, since the tab menu has no room
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3 beside an API docs tab
  When I open the overflow session sheet
  And I choose the Browser view card
  And I close the tab from the tab count
  Then the checkout tab is closed

Scenario: V9 you drive the checkout on the phone
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's user drives its phone checkout Browser Tab at epoch 4 beside an API docs tab
  When I open the overflow session sheet
  And I choose the Browser view card
  Then the Driver toggle reads You're driving Hand back to Claude
  And the phone header reads Browser, then the 44px Driver toggle, then the tab count 2, then close
  And your ring shows on the page without the agent's pointer
  And the right-pane region visually matches phone-browser-you-driving at 98 percent

Scenario: On the phone, a tap clicks the page and a pan scrolls it only while you drive
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I open the overflow session sheet
  And I choose the Browser view card
  And I tap the page at 341, 494
  And I pan the page up by 120 pixels
  And the tab's stream echoes the Driver user at epoch 4
  And I tap the page at 341, 494
  And I pan the page up by 120 pixels
  Then the page has received one click at 341, 494, then wheel scrolling down by 120 pixels

Scenario: On the phone, a tap clicks the page once, though iOS follows it with mouse events, which still take the keys
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I open the overflow session sheet
  And I choose the Browser view card
  And I tap the page at 341, 494, and iOS follows the tap with mouse events
  Then the page has received one click at 341, 494
  And the keyboard input has focus

Scenario: The page's focused field opens the phone keyboard, and the page pans above it while the tab keeps its size
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I open the overflow session sheet
  And I choose the Browser view card
  And I tap the page at 156, 494
  And the tab's stream reports the page's field focused
  Then the keyboard input has focus
  When the keyboard opens, taking 336 pixels of the visual viewport
  Then the field at 494 shows above the keyboard, and the driving frame runs on under it
  And the view has only ever reported the size 393 × 754
  When I tap the page at 156, 494
  Then the keyboard input has focus
  When the tab's stream reports the page's field blurred
  Then the keyboard input does not have focus

Scenario: The page's focused field opens the phone keyboard only while you drive
  Given a session already exists on the Claude harness
  And the viewport is a touch phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I open the overflow session sheet
  And I choose the Browser view card
  And the tab's stream reports the page's field focused
  Then the keyboard input does not have focus
  When the tab's stream echoes the Driver user at epoch 4
  Then the keyboard input has focus
  When the tab's stream echoes the Driver agent at epoch 5
  Then the keyboard input does not have focus

Scenario: The phone's close button returns to chat and the tab stays live
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I open the overflow session sheet
  And I choose the Browser view card
  And I close the phone Browser
  Then the chat shows again and the Browser view card is still offered

Scenario: While you drive, a click on the scaled page and the wheel reach the page at its own coordinates
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  Then the page is drawn smaller than its own 726 pixel width
  When I click the page at 352, 341
  And I scroll the page down by 120 pixels with the wheel
  Then the page has received one click within a screen pixel of 352, 341, then wheel scrolling down by 120 pixels

Scenario: While you drive, typed text, an IME composition and a paste each reach the page whole, and a shortcut goes to the page instead of conduit
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  And I click the page at 156, 300
  Then the keyboard input has focus
  When I type hi into the page
  And I press Enter in the page
  And I compose 日本 with an IME
  And I paste SAVE10 into the page
  And I press Alt+Digit3 in the page
  Then the page's fields have received text h, text i, key Enter, composition 日本, paste SAVE10, key Alt+3
  And the Browser view still shows
  And the keyboard input has focus

Scenario: Copying while you drive puts the page's selection on your clipboard
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  And I click the page at 156, 300
  And I copy from the page
  Then the page's fields have received copy
  When the tab's stream answers the copy with SAVE10
  Then the clipboard holds SAVE10

Scenario: The address field and the history buttons send your navigation
  Given a session already exists on the Claude harness
  And the session's user drives its checkout Browser Tab at epoch 4
  When I open the Browser view
  And I enter the address localhost:5173/cart
  Then the view has sent the navigations http://localhost:5173/cart
  When the tab's stream reports the page can go back and forward
  And I click Back
  And I click Forward
  And I click Reload
  Then the view has sent the navigations http://localhost:5173/cart, back, forward, reload

Scenario: V1 while Claude drives, the page takes no clicks, wheel, keys or navigation, and says how to take control
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3 beside an API docs tab
  And the session's Run is in progress
  When I open the Browser view
  And I widen the Browser pane as far as it goes
  And I click the page at 352, 341
  And I scroll the page down by 120 pixels with the wheel
  And I type hi into the page
  And I click Reload
  Then the page has received no input
  And the view has sent no navigation and no Driver switch
  And the keyboard input does not have focus
  And the Driver toggle reads Claude is driving · Take control
  And the page says Claude is driving. Use Take control to use the page.
  And the right-pane region visually matches browser-view-claude-driving-hint at 98 percent

Scenario: V14 the sidebar's Browser place lists every project's tabs by session, whatever the Scope
  Given the sidebar has the project tree fixture
  And opening a session attaches the session's own project
  And Browser Tabs are open in Atlas session 1 and Beacon session 1
  Then the Browser place reads 3 tabs
  And the Browser place lists Atlas session 1 (2), Beacon session 1 (1)
  When I choose Beacon session 1 in the Browser place
  Then Beacon session 1 is the current session in the Browser place
  And the address reads localhost:4000/status
  When I choose Atlas session 1 in the Browser place
  Then Atlas session 1 is the current session in the Browser place
  And the address reads localhost:5173/checkout
  And the sidebar region visually matches browser-place at 98 percent

Scenario: V15 the phone pins a Browser row above its sessions
  Given the viewport is a phone
  And the sidebar has the project tree fixture
  And opening a session attaches the session's own project
  And Browser Tabs are open in Atlas session 1 and Beacon session 1
  And Atlas session 1's Run is in progress
  Then the pinned Browser row reads Claude is driving · 3 tabs
  And the sidebar region visually matches phone-browser-pinned-row at 98 percent
  When I tap the pinned Browser row
  Then the Browser place lists Atlas session 1 (2), Beacon session 1 (1)
  When I choose Beacon session 1 in the Browser place
  Then Beacon session 1 shows its Browser full screen
  And the address reads localhost:4000/status
  When I close the phone Browser
  And I tap back to the session list
  And I tap the pinned Browser row
  And I choose Beacon session 1 in the Browser place
  Then Beacon session 1 shows its Browser full screen

Scenario: The phone's pinned Browser row opens the only session with tabs straight away
  Given the viewport is a phone
  And the sidebar has the project tree fixture
  And opening a session attaches the session's own project
  And Browser Tabs are open in Beacon session 1
  Then the pinned Browser row reads You're driving · 1 tab
  When I tap the pinned Browser row
  Then Beacon session 1 shows its Browser full screen

Scenario: The pinned Browser row goes when the last tab closes
  Given the viewport is a phone
  And the sidebar has the project tree fixture
  And Browser Tabs are open in Atlas session 1
  Then the pinned Browser row reads Claude has control · 2 tabs
  When every Browser Tab closes
  Then the pinned Browser row is gone

Scenario: On the phone, a tab on a gated server offers This device, which shows the app itself, and the stream again when off
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the Preview Gate serves port 5173 at http://localhost:9443
  And the session's user drives its phone checkout Browser Tab at epoch 4
  And the app at http://localhost:9443/checkout reads Checkout on this phone
  When I open the overflow session sheet
  And I choose the Browser view card
  Then This device is off, and Open in browser links to http://localhost:9443/checkout
  And the right-pane region visually matches phone-browser-this-device-offered at 98 percent
  When I tap This device
  Then the Browser shows http://localhost:9443/checkout itself, reading Checkout on this phone
  And the right-pane region visually matches phone-browser-this-device-on at 98 percent
  When I tap This device
  Then the Browser shows the tab's stream again

Scenario: On the phone, This device waits for Tailscale serve while the gate is off, and says so when tapped
  Given conduit is open on another device
  And a session already exists on the Claude harness
  And the viewport is a phone
  And the session has 1 detected servers
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I open the overflow session sheet
  And I choose the Browser view card
  Then This device is dimmed, reading Turn on Tailscale serve in Settings, with no Open in browser link
  And the right-pane region visually matches phone-browser-this-device-unavailable at 98 percent
  When I tap This device
  Then a toast reads Turn on Tailscale serve in Settings
  And the Browser still shows the tab's stream

Scenario: On the phone, a tab off the session's servers offers neither This device nor Open in browser
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's user drives its phone checkout Browser Tab at epoch 4
  When I open the overflow session sheet
  And I choose the Browser view card
  Then the Browser offers neither This device nor Open in browser

Scenario: A page you opened loads in the pane itself, and This device switches it to the stream and back
  Given a session already exists on the Claude harness
  And the page at https://harbor.example/pricing reads Harbor pricing
  And I opened the Browser Tab at https://harbor.example/pricing, which conduit may frame
  When I open the Browser view to the page itself
  Then the Browser shows https://harbor.example/pricing itself, reading Harbor pricing
  And the right-pane region visually matches browser-view-page-itself at 98 percent
  When I tap This device
  Then the Browser shows the tab's stream
  When I tap This device
  Then the Browser shows https://harbor.example/pricing itself, reading Harbor pricing
  When I click Reload
  Then the Browser shows https://harbor.example/pricing itself, reading Harbor pricing
  And the view has sent no navigation and no Driver switch

Scenario: On the phone, a page you opened loads in the full view itself
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the page at https://harbor.example/pricing reads Harbor pricing
  And I opened the Browser Tab at https://harbor.example/pricing, which conduit may frame
  When I open the overflow session sheet
  And I choose the Browser view card to the page itself
  Then the Browser shows https://harbor.example/pricing itself, reading Harbor pricing
  And Open in browser links to https://harbor.example/pricing
  And the right-pane region visually matches phone-browser-page-itself at 98 percent

Scenario: A page that forbids framing streams, with a link that opens it in your own browser
  Given a session already exists on the Claude harness
  And I opened the Browser Tab at https://harbor.example/account, which conduit may not frame
  When I open the Browser view
  Then the Browser streams the page with no This device
  And Open in browser links to https://harbor.example/account

  When the tab moves on to https://harbor.example/pricing, which conduit may frame
  Then This device is offered while the Browser streams

Scenario: A server's page that redirects to one that forbids framing streams
  Given a session already exists on the Claude harness
  And the Preview Gate serves port 5173 at http://localhost:9443
  And I opened the Browser Tab at http://localhost:5173/account, which conduit may frame
  And its page redirects to https://login.example/, which conduit may not frame
  When I open the Browser view
  Then the Browser streams the page with no This device
  And Open in browser links to https://login.example/

Scenario: On conduit's own machine, a server's page that forbids framing opens in your own browser without the gate
  Given a session already exists on the Claude harness
  And the session has 1 detected servers
  And I opened the Browser Tab at http://localhost:5173/account, which conduit may not frame
  When I open the Browser view
  Then the Browser streams the page with no This device
  And Open in browser links to http://localhost:5173/account

Scenario: A tab the agent has used streams while you drive it, so what you sign in to stays the agent's
  Given a session already exists on the Claude harness
  And the page at https://harbor.example/login reads Sign in to Harbor
  And I took over the agent's Browser Tab at https://harbor.example/login, which conduit may frame
  When I open the Browser view
  Then the Browser shows the tab's stream
  And the Driver toggle reads You're driving · Hand back to Claude

Scenario: A page showing itself goes back to the stream once the agent uses its tab
  Given a session already exists on the Claude harness
  And the page at https://harbor.example/pricing reads Harbor pricing
  And I opened the Browser Tab at https://harbor.example/pricing, which conduit may frame
  When I open the Browser view to the page itself
  Then the Browser shows https://harbor.example/pricing itself, reading Harbor pricing
  When the agent uses the tab
  Then the Browser shows the tab's stream
  And the Driver toggle reads Claude has control · Take control
