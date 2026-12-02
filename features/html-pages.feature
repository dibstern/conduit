Feature: Pages an agent renders show as cards in the chat

Scenario Outline: a rendered page shows as a card between the turn's steps and its reply
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  Then the Build times by package card loads and is 184 pixels tall
  And the Build times by package frame is titled with its page title and allows only scripts and forms
  And the cards sit after the turn's steps and before its reply
  And the turn's summary counts 1 page
  When I open the turn's steps
  Then the step that rendered Build times by package links to its card
  When the pointer rests outside the transcript
  Then the last-turn region visually matches html-page-card-<viewport>-<theme> at <threshold> percent

Examples:
  | viewport | theme | threshold |
  | desktop  | light | 99        |
  | desktop  | dark  | 99        |
  | phone    | light | 99        |
  | phone    | dark  | 99        |

Scenario: several pages show in tool call order, each page once
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Bundle sizes, Test durations, Bundle sizes and Cold start traces and replied
  Then the pages show as cards in the order Bundle sizes, Test durations and Cold start traces
  And the cards are 14 pixels apart
  And the turn's summary counts 3 pages
  And the cards sit after the turn's steps and before its reply
  When I open the turn's steps
  And I follow the step that rendered Cold start traces to its card
  Then the Cold start traces card is in view

Scenario: a page takes the reply's place in a turn that did not reply
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and did not reply
  Then the Build times by package card loads and is 184 pixels tall
  And the cards sit after the turn's steps and in place of its reply

Scenario Outline: a page that failed to load and a page no longer stored show placeholders
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Flaky test history and Coverage last week and did not reply
  Then the Flaky test history card is failed and reads Conduit answered 502 for it.
  And the Coverage last week card is removed and reads This page is no longer stored
  And the pages show as cards in the order Flaky test history and Coverage last week
  And the turn's summary counts 2 pages
  And the last-turn region visually matches html-page-placeholders-<viewport>-<theme> at <threshold> percent

Examples:
  | viewport | theme | threshold |
  | desktop  | light | 99        |
  | desktop  | dark  | 99        |
  | phone    | light | 99        |
  | phone    | dark  | 99        |

Scenario: Retry loads a page that failed the first time
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Flaky test history and replied
  Then the Flaky test history card is failed and reads Conduit answered 502 for it.
  When the Flaky test history page loads from now on
  And I retry the Flaky test history card
  Then the Flaky test history card loads and is 184 pixels tall

Scenario: a size change posted by another frame leaves the card's height alone
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  Then the Build times by package card loads and is 184 pixels tall
  When the chat itself and another frame post the Build times by package card a 999 pixel size change
  Then the Build times by package card is still 184 pixels tall
