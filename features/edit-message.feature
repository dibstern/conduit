Feature: Edit a sent message in the composer, moving the turns after it to a branch

Background:
  Given the conduit app is served with the connected mockup

Scenario Outline: Copy and Edit sit under a sent message
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I hover the message <message>
  Then the message <message> offers Copy and Edit
  And the messages region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | message                 | baseline                   | threshold |
  | phone    | Draft the release notes | edit-message-actions-phone   | 98        |
  | desktop  | Draft the release notes | edit-message-actions-desktop | 98        |

Scenario Outline: editing a message takes over the composer and marks the turns that will move
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I start editing the message <message>
  Then the composer edits <message> sent at <time>
  And the transcript says <cut>
  And the screen region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | message                 | time    | cut                                            | baseline                   | threshold |
  | phone    | Draft the release notes | 9:31 AM | 2 later turns move to a branch when you send. | edit-message-editing-phone   | 98        |
  | desktop  | Draft the release notes | 9:31 AM | 2 later turns move to a branch when you send. | edit-message-editing-desktop | 98        |
  | desktop  | Add a migration section | 9:31 AM | 1 later turn moves to a branch when you send. | edit-message-editing-last    | 98        |

Scenario Outline: ending an edit gives back the composer with its own draft
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I type <draft> into the composer
  And I start editing the message <message>
  And I end the edit with <how>
  Then the edit has ended
  And the composer holds <draft>
  And the message <message> was never synced as the composer draft

Examples:
  | viewport | draft             | message                 | how    |
  | phone    | Half a thought    | Add a migration section | Cancel |
  | desktop  | Half a thought    | Add a migration section | Cancel |
  | desktop  | Half a thought    | Add a migration section | Escape |

Scenario Outline: a command half-typed in the composer keeps its menu out of an edit
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I type <draft> into the composer
  Then the command menu is open
  When I start editing the message <message>
  Then the command menu is closed
  When I end the edit with Cancel
  Then the composer holds <draft>

Examples:
  | viewport | draft | message                 |
  | phone    | /     | Add a migration section |
  | desktop  | /     | Add a migration section |

Scenario Outline: sending the edit resends it as a new branch
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I edit the message <old> to <new> and send it
  Then the conversation moves with a rewind before <messageId> resending <new>
  And no message was sent outside the move
  And the edit has ended

Examples:
  | viewport | old                     | new                          | messageId |
  | phone    | Add a migration section | Add an upgrade guide section | hm-user-2 |
  | desktop  | Add a migration section | Add an upgrade guide section | hm-user-2 |

Scenario Outline: an edit refused because the files there were pruned keeps the edit
  Given the viewport is a <viewport>
  And a branched conversation is open
  And the files there are pruned before the move is confirmed
  When I edit the message <old> to <new> and send it
  Then a notice says <notice>
  And the edit box still holds <new>

Examples:
  | viewport | old                     | new                          | notice                             |
  | phone    | Add a migration section | Add an upgrade guide section | Files from this point were pruned. |
  | desktop  | Add a migration section | Add an upgrade guide section | Files from this point were pruned. |

Scenario Outline: the edit ends when another device moves the conversation off its message
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I start editing the message <message>
  And another device rewinds the conversation to before <message>
  Then a notice says <notice>
  And the edit has ended

Examples:
  | viewport | message                 | notice                                                          |
  | phone    | Add a migration section | The conversation moved on another device, so the edit was cancelled. |
  | desktop  | Add a migration section | The conversation moved on another device, so the edit was cancelled. |
