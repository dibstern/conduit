Feature: A silence notice leaves once its turn shows activity again

Scenario Outline: The turn's next activity withdraws the 2-minute notice
  Given the conduit app is served with the connected mockup
  And a busy turn posted the 2-minute silence notice <notice_seconds> seconds ago
  Then the silence notice is shown
  When the turn replies "<reply>" and withdraws the silence notice
  Then the silence notice is not shown and the reply "<reply>" is
  And the messages region visually matches <baseline> at <threshold> percent

Examples:
  | notice_seconds | reply                         | baseline                 | threshold |
  | 30             | The model is answering again. | silence-notice-withdrawn | 98        |

Scenario Outline: A stopped turn keeps its 2-minute notice
  Given the conduit app is served with the connected mockup
  And a busy turn posted the 2-minute silence notice <notice_seconds> seconds ago
  When the silent turn is stopped
  Then the silence notice is shown
  And the messages region visually matches <baseline> at <threshold> percent

Examples:
  | notice_seconds | baseline            | threshold |
  | 30             | silence-notice-kept | 98        |
