Feature: Codex asks questions while continuing its work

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
  And the Codex daemon asks two async questions

Scenario Outline: answer an async question after the agent finishes
  Given the harness logo is viewed in the <tier> tier
  When I select the Turn Q&A tab
  Then the Codex async card says Answer anytime
  And the messages region visually matches codex-async-question-<tier>-<kind> at <threshold> percent
  When the Codex daemon completes the turn with the async question pending
  Then the settled Turn stays open on Q&A
  And the Codex async question leaves the composer idle
  And the Codex async card says Answer anytime
  When I answer the Codex async question with <kind> <answer> and context <context>
  Then the Codex async answer is sent as <answer> with context <context>
  And the settled Turn is folded without Q&A
  When I select the Turn Q&A tab
  Then Q&A shows the Codex async question answered with <answer>
  And the Codex async question has no answer controls

Examples:
  | tier  | kind   | answer     | context          | threshold |
  | wide  | option | PostgreSQL | Keep it simple   | 98        |
  | phone | option | SQLite     | Keep it local    | 98        |
  | wide  | custom | MongoDB    | Use documents    | 98        |
  | phone | custom | DuckDB     | Analyse the data | 98        |

Scenario Outline: dismiss an async question without sending a message
  Given the harness logo is viewed in the <tier> tier
  When I select the Turn Q&A tab
  Then the Codex async card says Answer anytime
  When the Codex daemon completes the turn with the async question pending
  Then the settled Turn stays open on Q&A
  When I dismiss the Codex async question
  Then the Codex async question is dismissed without a message
  And the settled Turn is folded without Q&A
  When I select the Turn Q&A tab
  Then the Q&A async question stays dismissed
  And the Codex async question has no answer controls
  And the messages region visually matches codex-async-question-<tier>-dismissed at <threshold> percent

Examples:
  | tier  | threshold |
  | wide  | 98        |
  | phone | 98        |
