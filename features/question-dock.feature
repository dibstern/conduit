Feature: A blocking question docks above the composer, which it takes over to answer

Scenario Outline: answer a docked question while a draft waits
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When I type Keep this draft into the composer
  And I open the composer add menu
  And I choose the text and PDF attachments
  And Claude asks a blocking question that is not in the transcript
  Then the question docks in Answer mode with the draft parked
  And the composer region visually matches question-dock-<viewport> at 98 percent
  When I type SQLite into the Answer box
  And I press Answer
  Then the docked answer is sent as SQLite
  And the composer returns with Keep this draft and both files

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: a secret answer is masked and never saved as a draft
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking secret question
  And I type hunter2 into the Answer box
  Then the Answer box masks hunter2 and keeps it out of every draft

Scenario: a multi-select answer joins the ticked options and the typed text
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking multi-select question
  And I tick Alpha and Beta in the dock
  And I type custom into the Answer box
  And I press Answer
  Then the docked answer is sent as Alpha, Beta, custom

Scenario: an options-only question disables the Answer box
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking options-only question
  Then the Answer box is disabled with Choose an option above

Scenario: OpenCode's Skip rejects the docked question
  Given the conduit app is served with the connected mockup
  And a session already exists on the OpenCode harness
  And the docked question answers are stubbed
  When OpenCode asks a blocking question that is not in the transcript
  And I skip the docked question
  Then the docked question is rejected

Scenario: send the typed answer as a message instead, from the keyboard
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When I type Keep this draft into the composer
  And I open the composer add menu
  And Claude asks a blocking question that is not in the transcript
  And I type Use SQLite into the Answer box
  And I open the Answer options from the keyboard
  Then the Answer options offer only Send as a message instead, which interrupts the agent
  When I choose Send as a message instead from the keyboard
  Then Use SQLite is sent as a message and the question stays docked over the parked draft

Scenario: several open questions show one at a time and the dock folds
  Given the conduit app is served with the connected mockup
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks two blocking questions
  Then the dock shows the first question with 1 more
  When I collapse the dock
  Then the dock is collapsed to its question line

Scenario Outline: a three-question set is answered tab by tab and submitted at once
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking set of three questions
  Then the dock tabs are Database, Migrations, Seed data with Database current
  And no question card is in the transcript
  When I choose PostgreSQL in the dock
  Then the dock tabs are Database answered, Migrations, Seed data with Migrations current
  And the primary action reads Next and is disabled
  And the composer region visually matches question-dock-tabs-<viewport> at 98 percent
  When I type Only for orders into the Answer box
  Then the primary action reads Next and is enabled
  When I press Next
  Then the dock tabs are Database answered, Migrations answered, Seed data with Seed data current
  And the primary action reads Submit and is disabled
  When I choose the Database question tab
  Then the dock asks Which database should I use? with PostgreSQL picked
  When I choose the Seed data question tab
  And I type test/seed into the Answer box
  And I press Submit
  Then the docked set is sent as PostgreSQL, Only for orders, test/seed

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: typed answers in a set survive switching tabs and the session view
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking set of three questions
  And I type SQLite into the Answer box
  And I choose the Seed data question tab
  And I type test/seed into the Answer box
  And I choose the Terminal session view
  When I choose the Chat session view
  Then the Answer box reads test/seed
  When I choose the Database question tab
  Then the Answer box reads SQLite

Scenario: overflowing tabs scroll while more, Collapse and Skip stay in view
  Given the conduit app is served with the connected mockup
  And a session already exists on the OpenCode harness
  And the docked question answers are stubbed
  When OpenCode asks a blocking set of seven questions and one more question
  Then the dock tabs scroll while +1 more, Collapse and Skip stay in view

Scenario: on a phone the dock runs full width and the controls row waits out Answer mode
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking question that is not in the transcript
  Then the dock and its options run the composer's full width
  And the composer stays expanded in Answer mode with no controls row
  When I type SQLite into the Answer box
  And I press Answer
  Then the docked answer is sent as SQLite
  And the composer's controls row is back

Scenario: on a short phone the open keyboard folds the dock to its strip until a tap
  Given the conduit app is served with the connected mockup
  And the viewport is a short phone
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking question that is not in the transcript
  And I type Postgres, but keep SQLite into the Answer box
  Then the keyboard is open
  And the dock folds to a strip of Claude asks and Which database should I use?
  And the composer stays expanded in Answer mode with no controls row
  And the Answer box holds Postgres, but keep SQLite
  And the composer region visually matches question-dock-keyboard-fold at 98 percent
  When I tap the folded strip's chevron
  Then the keyboard is open
  And the dock is expanded in Answer mode
  And the Answer box holds Postgres, but keep SQLite
  And the composer region visually matches question-dock-keyboard-unfolded at 98 percent

Scenario: on a short phone the dock unfolds when the keyboard closes
  Given the conduit app is served with the connected mockup
  And the viewport is a short phone
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking question that is not in the transcript
  And I type SQLite into the Answer box
  Then the dock folds to a strip of Claude asks and Which database should I use?
  When I close the keyboard
  Then the keyboard is closed
  And the dock is expanded in Answer mode
  When I press Answer
  Then the docked answer is sent as SQLite

Scenario: on a phone a long question scrolls inside the dock
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking long question
  Then the question reads as paragraphs, numbered steps and a command
  And the dock's controls and the Answer box are on screen
  And the composer region visually matches question-dock-long-phone at 98 percent
  When I scroll the dock to its end
  Then the option Leave it open is in view
  When I choose Leave it open in the dock
  And I press Answer
  Then the docked answer is sent as Leave it open

Scenario: a long question leaves room for the keyboard
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking long question
  And the keyboard leaves 430px of the screen in view
  Then the dock and the Answer box fit in the bottom 430px of the page

Scenario: each long question in a set starts at its top
  Given the conduit app is served with the connected mockup
  And the viewport is a phone
  And a session already exists on the Claude harness
  And the docked question answers are stubbed
  When Claude asks a blocking set of two long questions
  And I scroll the dock to its end
  And I choose Leave it open in the dock
  Then the next question starts at its top
  And the option Leave it open keeps the keyboard focus
