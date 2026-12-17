Feature: When there is no page to show, the Browser view fills its pane with a state page that says why and offers one action

Background:
  Given the conduit app is served with the connected mockup

Scenario: V22 with no dev servers and no tabs, the Browser says there is nothing to browse yet
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  And the session's Browser Tabs all close
  Then the Browser's empty page reads Nothing to browse yet
  And the Browser's state page also says Ask Claude to start one, or start it in the Terminal.
  And the right-pane region visually matches browser-state-empty at 98 percent

Scenario: V22 Open Terminal from an expanded Browser pane steps aside so the Terminal shows
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  And I expand the Browser pane
  And the session's Browser Tabs all close
  And I choose Open Terminal on the Browser's state page
  Then the Terminal shows in place of the Browser

Scenario: V22 before its first frame the tab says what it is waiting for
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  And the checkout tab is still loading its first frame
  When I open the Browser view to its loading page
  Then the Browser's loading page reads Waiting for localhost:5173…
  And the right-pane region visually matches browser-state-loading at 98 percent

Scenario: V22 a refused navigation shows its host and reason, and Go back sends one back
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  And the session network policy refuses the checkout tab's navigation to localhost:3000 as other-session-server
  Then the Browser's refused page reads localhost:3000 isn't this session's
  And the Browser's state page also says Blocked by session network policy · other-session-server
  And the right-pane region visually matches browser-state-refused at 98 percent
  When I choose Go back on the Browser's state page
  Then the view has sent one Go back for the checkout tab

Scenario: V22 a crashed tab's Reload tab sends one open-tab request for the same URL
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  And the checkout tab crashes
  Then the Browser's crashed page reads This tab crashed
  And the right-pane region visually matches browser-state-crashed at 98 percent
  When I choose Reload tab on the Browser's state page
  Then the view has sent one tab reopen for http://localhost:5173/checkout

Scenario: V22 a dropped stream shows Reconnecting over the last frame, and the page returns once the stream does
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  And the tab's stream drops
  Then the Browser's reconnecting page reads Reconnecting…
  And the right-pane region visually matches browser-state-reconnecting at 98 percent
  When the tab's stream comes back
  Then the page is back with no state page over it

Scenario: V22 a page loaded before conduit updated asks for a reload instead of redialing
  Given a session already exists on the Claude harness
  And the session's agent drives its checkout Browser Tab at epoch 3
  When I open the Browser view
  And conduit updates to a new stream format
  Then the Browser's stale page reads Conduit updated
  And the Browser's state page also says Reload conduit

Scenario: V23 on the phone, with no dev servers and no tabs, the Browser says there is nothing to browse yet
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I open the overflow session sheet
  And I choose the Browser view card
  And the session's Browser Tabs all close
  Then the Browser's empty page reads Nothing to browse yet
  And the right-pane region visually matches phone-browser-state-empty at 98 percent

Scenario: V23 on the phone, before its first frame the tab says what it is waiting for
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  And the checkout tab is still loading its first frame
  When I open the overflow session sheet
  And I choose the Browser view card to its loading page
  Then the Browser's loading page reads Waiting for localhost:5173…
  And the right-pane region visually matches phone-browser-state-loading at 98 percent

Scenario: V23 on the phone, a refused navigation shows its host and reason
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I open the overflow session sheet
  And I choose the Browser view card
  And the session network policy refuses the checkout tab's navigation to localhost:3000 as other-session-server
  Then the Browser's refused page reads localhost:3000 isn't this session's
  And the Browser's state page also says Blocked by session network policy · other-session-server
  And the right-pane region visually matches phone-browser-state-refused at 98 percent

Scenario: V23 on the phone, a crashed tab's Reload tab sends one open-tab request for the same URL
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I open the overflow session sheet
  And I choose the Browser view card
  And the checkout tab crashes
  Then the Browser's crashed page reads This tab crashed
  And the right-pane region visually matches phone-browser-state-crashed at 98 percent
  When I choose Reload tab on the Browser's state page
  Then the view has sent one tab reopen for http://localhost:5173/checkout

Scenario: V23 on the phone, a dropped stream shows Reconnecting over the last frame, and the page returns once the stream does
  Given a session already exists on the Claude harness
  And the viewport is a phone
  And the session's agent drives its phone checkout Browser Tab at epoch 3
  When I open the overflow session sheet
  And I choose the Browser view card
  And the tab's stream drops
  Then the Browser's reconnecting page reads Reconnecting…
  And the right-pane region visually matches phone-browser-state-reconnecting at 98 percent
  When the tab's stream comes back
  Then the page is back with no state page over it
