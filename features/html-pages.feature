Feature: Pages an agent renders show as cards in the chat

Scenario Outline: a rendered page shows as a card between the turn's steps and its reply
  Given the theme starts as <theme> with the OS in <os> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  Then the Build times by package card loads and is 184 pixels tall
  And the Build times by package frame is titled with its page title, allows only scripts and forms, and sends no referrer
  And the cards sit after the turn's steps and before its reply
  And the turn's summary counts 1 page
  When I open the turn's steps
  Then the step that rendered Build times by package links to its card
  When the pointer rests outside the transcript
  Then the last-turn region visually matches html-page-card-<viewport>-<theme> at <threshold> percent

Examples:
  | viewport | theme | os    | threshold |
  | desktop  | light | dark  | 99        |
  | desktop  | dark  | light | 99        |
  | phone    | light | dark  | 99        |
  | phone    | dark  | light | 99        |

Scenario Outline: a card follows a theme change while it shows
  Given the theme starts as system with the OS in <from> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  Then the Build times by package card loads and is 184 pixels tall
  And the Build times by package page shows the <from> theme
  When the OS switches to <to> mode
  Then the app shows the <to> theme
  And the Build times by package page shows the <to> theme
  When I open the turn's steps
  And the pointer rests outside the transcript
  Then the last-turn region visually matches html-page-card-<viewport>-<to> at <threshold> percent

Examples:
  | viewport | from  | to    | threshold |
  | desktop  | light | dark  | 99        |
  | desktop  | dark  | light | 99        |
  | phone    | light | dark  | 99        |
  | phone    | dark  | light | 99        |

Scenario Outline: a card opens at the height html_render measured, so nothing moves when its page loads
  Given the theme starts as <theme> with the OS in <os> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  And the pages route holds its answers
  And I record the heights the cards paint
  When the transcript has a turn that rendered Service health and replied
  Then the Service health card is <card_width> pixels wide and still loading
  When the pointer rests outside the transcript
  Then the last-turn region visually matches html-page-measured-loading-<viewport>-<theme> at <threshold> percent
  When the pages route answers
  Then the Service health card first paints the <stored> pixels stored for <row> pixels wide, then the <live> pixels its page reports
  And the last-turn region visually matches html-page-measured-loaded-<viewport>-<theme> at <threshold> percent

Examples:
  | viewport | theme | os    | card_width | row | stored | live | threshold |
  | desktop  | light | dark  | 714        | 714 | 172    | 172  | 99        |
  | desktop  | dark  | light | 714        | 714 | 212    | 212  | 99        |
  | phone    | light | dark  | 365        | 362 | 284    | 284  | 99        |
  | phone    | dark  | light | 365        | 362 | 324    | 324  | 99        |

Scenario Outline: a card opens at the height measured at the widest width it fits, then follows its page
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is <viewport_width> pixels wide
  And I open a composer session
  And I record the heights the cards paint
  When the transcript has a turn that rendered Service health and replied
  Then the Service health card is <card_width> pixels wide
  And the Service health card first paints the <stored> pixels stored for <row> pixels wide, then the <live> pixels its page reports

Examples:
  | viewport_width | card_width | theme | row | stored | live |
  | 308            | 280        | light | 292 | 284    | 284  |
  | 308            | 280        | dark  | 292 | 324    | 324  |
  | 477            | 449        | light | 402 | 284    | 284  |
  | 477            | 449        | dark  | 402 | 324    | 324  |
  | 479            | 451        | light | 450 | 220    | 220  |
  | 479            | 451        | dark  | 450 | 260    | 260  |
  | 551            | 523        | light | 500 | 220    | 220  |
  | 551            | 523        | dark  | 500 | 260    | 260  |
  | 553            | 525        | light | 500 | 220    | 172  |
  | 553            | 525        | dark  | 500 | 260    | 212  |

Scenario Outline: a tall page clips with a fade, then shows whole with Show less
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is a tall <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Release timeline and replied
  Then the Release timeline card loads and is 1640 pixels tall
  And the Release timeline card is clipped at 1200 pixels with a fade and a Show full page chip
  When the pointer rests outside the transcript
  Then the last-turn region visually matches html-page-tall-<viewport>-<theme> at <threshold> percent
  When I show the full Release timeline page
  Then the Release timeline card shows all 1640 pixels with a Show less chip
  When the pointer rests outside the transcript
  Then the last-turn region visually matches html-page-tall-expanded-<viewport>-<theme> at <threshold> percent

Examples:
  | viewport | theme | threshold |
  | desktop  | light | 99        |
  | desktop  | dark  | 99        |
  | phone    | light | 99        |
  | phone    | dark  | 99        |

Scenario Outline: a tall page never scrolls inside its frame, and Show less returns to its top
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Release timeline and replied
  Then the Release timeline card loads and is 1640 pixels tall
  And the Release timeline card is clipped at 1200 pixels with a fade and a Show full page chip
  And the Release timeline page never scrolls inside its frame
  When I show the full Release timeline page
  Then the Release timeline card shows all 1640 pixels with a Show less chip
  And the Release timeline page never scrolls inside its frame
  When I show less of the Release timeline page
  Then the Release timeline card is clipped at 1200 pixels with a fade and a Show full page chip
  And the Release timeline card's top is in view

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: a page as tall as the cap shows whole, with no fade or chip
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Dependency graph and replied
  Then the Dependency graph card loads and is 1200 pixels tall
  And the Dependency graph card shows all 1200 pixels with no fade or chip

Scenario: a page that reveals content below its first height grows to show it, and keeps it
  Given the theme starts as system with the OS in dark mode
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Incident log and replied
  Then the Incident log card is clipped at 1200 pixels with a fade and a Show full page chip
  When I show the full Incident log page
  Then the Incident log card shows all 1640 pixels with a Show less chip
  When the OS switches to light mode
  Then the Incident log page shows the light theme
  And the Incident log card shows all 1640 pixels with a Show less chip

Scenario Outline: a preview step shows its screenshots and Page Check from the stored preview
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is a tall <viewport>
  And I open a composer session
  When the transcript has a turn that previewed a broken page, a cut page and a clean page and replied
  Then the turn's summary counts 3 previews
  When I open the turn's steps
  Then the preview of a broken page reads 1 error and 2 warnings
  And the preview of a cut page reads 1 warning and Cut
  And the preview of a clean page reads Clean
  When I open the preview of a broken page
  Then its detail shows the light and dark screenshots and reports Uncaught TypeError, Overflow and Low contrast
  And its Low contrast finding reads .legend span · 2.9:1 in dark, needs 4.5:1
  When the pointer rests outside the transcript
  Then the last-turn region visually matches html-preview-row-<viewport>-<theme> at <threshold> percent
  When I open the dark screenshot
  Then the media viewer shows the dark screenshot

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
  When another frame and the page itself post the Build times by package page the light theme
  Then the Build times by package page shows the dark theme

Scenario Outline: Full screen shows the page again at the viewer's width, and closing it returns focus to the card
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  Then the Build times by package card loads and is 184 pixels tall
  When I open the Build times by package page full screen
  Then the full screen Build times by package page loads its card's route laid out <width> by 184 pixels
  And the full screen Build times by package frame is titled with its page title, allows only scripts and forms, and sends no referrer
  And the full screen Build times by package page shows the <theme> theme
  When the pointer rests outside the transcript
  Then the screen region visually matches html-page-viewer-<viewport>-<theme> at <threshold> percent
  When I <close>
  Then the media viewer is dismissed
  And focus is back on the Build times by package card's Full screen button

Examples:
  | viewport | theme | width | close                                | threshold |
  | desktop  | light | 1136  | close the media viewer               | 99        |
  | desktop  | dark  | 1136  | dismiss the media viewer with Escape | 99        |
  | phone    | light | 361   | dismiss the media viewer with Escape | 99        |
  | phone    | dark  | 361   | close the media viewer               | 99        |

Scenario: Zoom scales the full screen page within its bounds on desktop, and Escape resets it before closing
  Given the theme starts as system with the OS in light mode
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  And I open the Build times by package page full screen
  Then the full screen Build times by package page loads its card's route laid out 1136 by 184 pixels
  And the full screen Build times by package page is zoomed to 100 percent, still laid out 1136 by 184 pixels
  When I zoom the full screen page in 2 times
  Then the full screen Build times by package page is zoomed to 150 percent, still laid out 1136 by 184 pixels
  When I zoom the full screen page out 4 times
  Then the full screen Build times by package page is zoomed to 50 percent, still laid out 1136 by 184 pixels
  And the full screen page cannot zoom out any further
  When I zoom the full screen page in 10 times
  Then the full screen Build times by package page is zoomed to 300 percent, still laid out 1136 by 184 pixels
  And the full screen page cannot zoom in any further
  When the OS switches to dark mode
  Then the full screen Build times by package page shows the dark theme
  When I dismiss the media viewer with Escape
  Then the full screen Build times by package page is zoomed to 100 percent, still laid out 1136 by 184 pixels
  When I dismiss the media viewer with Escape
  Then the media viewer is dismissed
  And focus is back on the Build times by package card's Full screen button

Scenario Outline: Open in new tab loads the page's own route at top level, with no opener and no referrer
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  Then the Build times by package card loads and is 184 pixels tall
  When I open the Build times by package page in a new tab from its card
  Then the new tab shows the Build times by package page from its route at top level in the <theme> theme
  And the new tab has no opener and no referrer
  When I open the Build times by package page full screen
  And I open the Build times by package page in a new tab from full screen
  Then the new tab shows the Build times by package page from its route at top level in the <theme> theme
  And the new tab has no opener and no referrer

Examples:
  | viewport | theme |
  | desktop  | dark  |
  | phone    | light |

Scenario Outline: a click on a page's link opens it in a new tab, through the Preview Gate when it serves the link's port
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  And the Preview Gate serves port 5173 at https://devbox.tail1234.ts.net:5173
  When the transcript has a turn that rendered Release notes and replied
  Then the Release notes card loads and is 164 pixels tall
  When I click the <link> link in the Release notes page
  Then conduit opens <opened> in a new tab with no opener

Examples:
  | link       | opened                                                 |
  | Changelog  | https://example.com/changelog                          |
  | Local docs | https://devbox.tail1234.ts.net:5173/docs?tab=api#intro |
  | Web app    | http://localhost:3000/                                 |

Scenario Outline: a click on a page's link conduit has no tab for opens nothing
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  And the Preview Gate serves port 5173 at https://devbox.tail1234.ts.net:5173
  When the transcript has a turn that rendered Release notes and replied
  Then the Release notes card loads and is 164 pixels tall
  When I click the <link> link in the Release notes page
  Then conduit opens no tab
  And the Release notes card is still 164 pixels tall

Examples:
  | link         |
  | Other server |
  | Email        |

Scenario: a page that opens its link, its image and a shortcut by script, with no click or key, opens nothing
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Release notes and replied
  Then the Release notes card loads and is 164 pixels tall
  When the Release notes page has focus and, with no click or key, posts its Changelog link, its image and Control+K
  Then conduit opens no tab
  And neither the media viewer nor session search opens

Scenario: a click on a page's image opens it in the media viewer, and closing it returns to the page
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Release notes and replied
  Then the Release notes card loads and is 164 pixels tall
  When I click the image in the Release notes page
  Then the media viewer shows the Release notes page's image
  When I dismiss the media viewer with Escape
  Then the media viewer is dismissed
  And the Release notes page has focus

Scenario: conduit's shortcuts work with focus in a page
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  Then the Build times by package card loads and is 184 pixels tall
  When I click inside the Build times by package page
  Then the Build times by package page has focus
  When I press Control+K
  Then session search is open

Scenario Outline: Esc in a page returns focus to its card, and Tab moves through the card's actions into and out of the page, which rings the card while it has focus
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  Then the Build times by package card loads and is 184 pixels tall
  When I click inside the Build times by package page
  Then the Build times by package page has focus and its card shows the focus ring
  When I press Escape in the Build times by package page
  Then the Build times by package card has focus
  When I press Tab
  Then focus is on the Build times by package card's Full screen button
  When I press Tab
  Then focus is on the Build times by package card's Open in new tab link
  When I press Tab
  Then the Build times by package page has focus and its card shows the focus ring
  When the pointer rests outside the transcript
  Then the last-turn region visually matches html-page-focus-<viewport>-<theme> at <threshold> percent
  When I press Tab
  Then focus has left the Build times by package page and its card shows no focus ring

Examples:
  | viewport | theme | threshold |
  | desktop  | light | 99        |
  | desktop  | dark  | 99        |
  | phone    | light | 99        |
  | phone    | dark  | 99        |

Scenario: in full screen, a click on a page's link opens it in a new tab, and Esc in the page resets the zoom before it closes the viewer
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Release notes and replied
  And I open the Release notes page full screen
  Then the full screen Release notes page loads its card's route laid out 1136 by 164 pixels
  When I zoom the full screen page in 2 times
  And I click the Changelog link in the full screen Release notes page
  Then conduit opens https://example.com/changelog in a new tab with no opener
  When I press Escape in the full screen Release notes page
  Then the full screen Release notes page is zoomed to 100 percent, still laid out 1136 by 164 pixels
  When I press Escape in the full screen Release notes page
  Then the media viewer is dismissed
  And focus is back on the Release notes card's Full screen button

Scenario: in full screen, a click on a page's image shows it in the viewer, and closing it returns focus to the card
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Release notes and replied
  And I open the Release notes page full screen
  Then the full screen Release notes page loads its card's route laid out 1136 by 164 pixels
  When I click the image in the full screen Release notes page
  Then the media viewer shows the Release notes page's image
  When I dismiss the media viewer with Escape
  Then the media viewer is dismissed
  And focus is back on the Release notes card's Full screen button

Scenario: conduit's shortcuts work with focus in the full screen page
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  And I open the Build times by package page full screen
  Then the full screen Build times by package page loads its card's route laid out 1136 by 184 pixels
  When I click inside the full screen Build times by package page
  Then the full screen Build times by package page has focus
  When I press Control+K
  Then session search is open

Scenario: on a phone, Esc in the full screen page closes the viewer and returns focus to the card
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And I open a composer session
  When the transcript has a turn that rendered Build times by package and replied
  And I open the Build times by package page full screen
  Then the full screen Build times by package page loads its card's route laid out 361 by 184 pixels
  When I click inside the full screen Build times by package page
  Then the full screen Build times by package page has focus
  When I press Escape in the full screen Build times by package page
  Then the media viewer is dismissed
  And focus is back on the Build times by package card's Full screen button
