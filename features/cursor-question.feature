Feature: Cursor asks clarifying questions in the parent session

Scenario Outline: answer a Cursor question from desktop or phone
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And a Cursor account is available with its live models
  And the Cursor turn daemon is ready
  And the Cursor question daemon is ready
  And the harness logo is viewed in the <tier> tier
  When I start a new session
  And I open the model picker
  And I view Harness choices in the picker
  And I select the Cursor Harness tab in the picker
  And I view Model choices in the picker
  And I select model Composer 2.5 in the picker
  And I close the model picker
  And I type Ask which database to use into the composer
  And I send the composer message
  Then the daemon creates a Cursor session with model composer-2.5
  When the Cursor daemon starts the sent turn
  And the Cursor daemon asks a question headed <header>
  Then the Cursor question docks with header <header>
  And the Cursor question prompt fits the viewport
  And the composer region visually matches cursor-question-<tier>-<kind>-<theme> at <threshold> percent
  When I answer the Cursor question with <kind> <answer>
  Then the daemon receives the Cursor question answer <answer>
  When the Cursor daemon continues after the answer <answer>
  Then the Cursor question is cleared after answering
  And the Answer message reads "Answered: Which database should I use?" above "<answer>"
  And the transcript shows Using <answer>.
  When the Cursor daemon completes the turn
  Then the Cursor composer is idle
  And the settled Turn is folded without Q&A
  When I open the Turn's full log
  Then the Turn's question row reads "Asked Which database should I use?"
  And the Turn has no Q&A

Examples:
  | tier  | theme | header            | kind   | answer     | threshold |
  | wide  | dark  | Database          | option | PostgreSQL | 98        |
  | phone | dark  | Explore: Database | option | PostgreSQL | 98        |
  | phone | light | Explore: Database | option | PostgreSQL | 98        |
  | wide  | dark  | Explore: Database | custom | SQLite     | 98        |
  | phone | dark  | Database          | custom | SQLite     | 98        |
  | phone | light | Database          | custom | SQLite     | 98        |
