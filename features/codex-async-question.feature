Feature: Codex asks a question while continuing its work, and it waits on a strip

Background:
  Given the conduit app is served with the connected mockup
  And the Codex async question daemon is ready
  When I start a new session
  And I open the model picker
  And I view Harness choices in the picker
  And I select the Codex Harness tab in the picker
  And I view Model choices in the picker
  And I select model GPT-5.5 in the picker
  And I close the model picker
  And I type Investigate the database options into the composer
  And I send the composer message
  And the Codex daemon asks an async question

Scenario Outline: the question waits on a strip while the composer sends normally
  Given the harness logo is viewed in the <tier> tier
  Then Which database should I use? waits on an Answer anytime strip
  And the strip offers <chips> as chips
  And the composer region visually matches codex-async-question-<tier>-strip at 98 percent
  When the Codex daemon completes the turn
  Then the settled Turn is folded without Q&A
  And Which database should I use? waits on an Answer anytime strip
  When I type Check the logs too into the composer
  And I send the composer message
  Then Check the logs too is sent as a normal message

Examples:
  | tier  | chips              |
  | wide  | PostgreSQL, SQLite |
  | phone | none               |

Scenario: a chip expands the dock with its option picked, and Answer sends it
  Given the harness logo is viewed in the wide tier
  When I type Keep this draft into the composer
  And I pick SQLite on the strip
  Then the strip expands in Answer mode with SQLite picked over the parked draft
  And the composer region visually matches codex-async-question-wide-expanded at 98 percent
  When I press Answer
  Then the Codex async answer is sent as SQLite
  And no strip or question card remains
  And the composer holds Keep this draft

Scenario Outline: expand the strip and answer in your own words
  Given the harness logo is viewed in the <tier> tier
  When I expand the strip by its <control>
  Then the strip expands in Answer mode with nothing picked
  When I type <answer> into the Answer box
  And I press Answer
  Then the Codex async answer is sent as <answer>

Examples:
  | tier  | control       | answer  |
  | wide  | question text | DuckDB  |
  | phone | chevron       | MongoDB |

Scenario: collapsing returns the normal composer and its parked draft
  Given the harness logo is viewed in the wide tier
  When I type Keep this draft into the composer
  And I expand the strip by its chevron
  And I type Maybe Postgres into the Answer box
  And I collapse the dock
  Then Which database should I use? waits on an Answer anytime strip
  And the composer holds Keep this draft
  When I expand the strip by its chevron
  Then the Answer box holds Maybe Postgres

Scenario Outline: dismissing sends RejectQuestion and the strip stays gone
  Given the harness logo is viewed in the <tier> tier
  When I dismiss the Codex question from the <form>
  Then the Codex async question is dismissed without a message
  And no strip or question card remains
  When the Codex daemon completes the turn
  Then the settled Turn is folded without Q&A
  And no strip or question card remains
  And the messages region visually matches codex-async-question-<tier>-dismissed at 98 percent

Examples:
  | tier  | form          |
  | wide  | strip         |
  | phone | expanded dock |

Scenario: a blocking question docks ahead of the Answer anytime one
  Given the harness logo is viewed in the wide tier
  When the Codex daemon asks a blocking question too
  Then the blocking question docks in Answer mode with 1 more
  And the composer region visually matches codex-async-question-wide-blocking-first at 98 percent
  When I type Ship it into the Answer box
  And I press Answer
  Then the blocking answer is sent as Ship it
  And Which database should I use? waits on an Answer anytime strip

Scenario: an async answer typed with the keyboard open on a short phone stays in Answer mode
  Given the viewport is a short phone
  When I type Keep this draft into the composer
  And I expand the strip by its chevron
  And I type MongoDB into the Answer box
  Then the keyboard is open
  And the dock folds to a strip of Codex asks and Which database should I use?
  And the composer stays expanded in Answer mode with no controls row
  And the Answer box holds MongoDB
  And the composer region visually matches codex-async-question-phone-keyboard-fold at 98 percent
  When I tap the folded strip's question
  Then the keyboard is open
  And the dock is expanded in Answer mode
  And the Answer box holds MongoDB
  When I press Answer
  Then the Codex async answer is sent as MongoDB
  And the composer holds Keep this draft
