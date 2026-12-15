Feature: Cursor streams a turn and accepts an interrupt

Scenario Outline: send with the selected Cursor model and receive a streamed reply
  Given the conduit app is served with the connected mockup
  And a Cursor account is available with its live models
  And the harness logo is viewed in the <tier> tier
  And the Cursor turn daemon is ready
  When I start a new session
  And I open the model picker
  And I view Harness choices in the picker
  And I select the Cursor Harness tab in the picker
  And I view Model choices in the picker
  And I select model Composer 2.5 in the picker
  And I close the model picker
  Then the draft composer uses Cursor with model composer-2.5
  And the Cursor notice reads Cursor can't ask per call.
  And the composer region visually matches cursor-turn-composer at <threshold> percent
  When I type Say hello into the composer
  And I send the composer message
  Then the daemon creates a Cursor session with model composer-2.5
  And the daemon receives the sent text Say hello
  When the Cursor daemon starts the sent turn
  And the Cursor daemon streams thinking Considering
  And I expand the live turn step log
  Then the Cursor thinking contains Considering
  When the Cursor daemon streams thinking  the answer.
  Then the Cursor thinking contains Considering the answer.
  When the Cursor daemon streams text Hello
  Then the transcript shows Hello
  When the Cursor daemon streams text , Cursor.
  Then the transcript shows Hello, Cursor.
  When the Cursor daemon completes the turn
  Then the Cursor composer is idle
  And the transcript shows Hello, Cursor.
  And the Cursor notice reads Cursor can't ask per call.

Examples:
  | tier  | threshold |
  | wide  | 98        |
  | phone | 98        |

Scenario Outline: interrupt a streaming Cursor reply
  Given the conduit app is served with the connected mockup
  And a Cursor account is available with its live models
  And the harness logo is viewed in the <tier> tier
  And the Cursor turn daemon is ready
  When I start a new session
  And I open the model picker
  And I view Harness choices in the picker
  And I select the Cursor Harness tab in the picker
  And I view Model choices in the picker
  And I select model Composer 2.5 in the picker
  And I close the model picker
  And I type Keep writing into the composer
  And I send the composer message
  Then the daemon creates a Cursor session with model composer-2.5
  And the daemon receives the sent text Keep writing
  When the Cursor daemon starts the sent turn
  And the Cursor daemon streams text Still writing
  Then the transcript shows Still writing
  When I interrupt the Cursor turn
  Then the daemon receives the Cursor interrupt
  When the Cursor daemon confirms the interrupt
  Then the Cursor composer is idle
  And the transcript shows Still writing

Examples:
  | tier  |
  | wide  |
  | phone |

Scenario Outline: the Cursor notice says what each approval mode enforces
  Given the conduit app is served with the connected mockup
  And a Cursor account is available with its live models
  And the harness logo is viewed in the <tier> tier
  And the Cursor turn daemon is ready
  When I start a new session
  And I open the model picker
  And I view Harness choices in the picker
  And I select the Cursor Harness tab in the picker
  And I view Model choices in the picker
  And I select model Composer 2.5 in the picker
  And I close the model picker
  And I set approvals to <mode>
  Then the Cursor notice <notice>

Examples:
  | tier  | mode        | notice |
  | wide  | ask         | reads Cursor can't ask per call. |
  | wide  | acceptEdits | reads Cursor applies edits without asking. Commands run in its sandbox. |
  | wide  | auto        | is absent |
  | wide  | plan        | reads Cursor plans without per-call approval, inside its sandbox. |
  | wide  | full        | reads Cursor runs every call with no approval and no sandbox. |
  | phone | ask         | reads Cursor can't ask per call. |
  | phone | acceptEdits | reads Cursor applies edits without asking. Commands run in its sandbox. |
  | phone | auto        | is absent |
  | phone | plan        | reads Cursor plans without per-call approval, inside its sandbox. |
  | phone | full        | reads Cursor runs every call with no approval and no sandbox. |
