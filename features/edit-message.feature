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

Scenario Outline: an edit after no file changes resends it as a new branch without asking
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I edit the message <old> to <new> and send it
  Then the conversation moves with a rewind before <messageId> resending <new>
  And nothing asked about the files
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

Scenario Outline: an edit after the agent changed files asks what to do with them first
  Given the viewport is a <viewport>
  And a rewind there would change <count> files
  And a branched conversation is open
  When I edit the message <old> to <new> and send it
  Then the files question lists <count> changed files with <in_view> in view
  And the conversation did not move
  And the screen region visually matches <baseline> at <threshold> percent

Examples:
  | viewport | count | in_view | old                     | new                          | baseline                      | threshold |
  | phone    | 6     | 4       | Add a migration section | Add an upgrade guide section | edit-message-files-phone      | 98        |
  | desktop  | 6     | 4       | Add a migration section | Add an upgrade guide section | edit-message-files-desktop    | 98        |
  | desktop  | 3     | 3       | Add a migration section | Add an upgrade guide section | edit-message-files-few        | 98        |

Scenario Outline: the answer to the files question decides whether the files go back
  Given the viewport is a <viewport>
  And a rewind there would change <count> files
  And a branched conversation is open
  When I edit the message <old> to <new> and send it
  And I answer the files question with <answer>
  Then the edit moves the conversation before <messageId> resending <new>, with the files <files>
  And the edit has ended

Examples:
  | viewport | count | old                     | new                          | answer                 | messageId | files    |
  | phone    | 2     | Add a migration section | Add an upgrade guide section | Restore files and send | hm-user-2 | restored |
  | desktop  | 2     | Add a migration section | Add an upgrade guide section | Restore files and send | hm-user-2 | restored |
  | desktop  | 2     | Add a migration section | Add an upgrade guide section | Keep files and send    | hm-user-2 | kept     |

Scenario Outline: going back from the files question keeps editing
  Given the viewport is a <viewport>
  And a rewind there would change <count> files
  And a branched conversation is open
  When I edit the message <old> to <new> and send it
  And I answer the files question with Back to editing
  Then the conversation did not move
  And the edit box still holds <new>

Examples:
  | viewport | count | old                     | new                          |
  | phone    | 2     | Add a migration section | Add an upgrade guide section |
  | desktop  | 2     | Add a migration section | Add an upgrade guide section |

Scenario Outline: files another session changed since offer a worktree instead
  Given the viewport is a <viewport>
  And the session <other> has run in <folder> since
  And a branched conversation is open
  When I edit the message <old> to <new> and send it
  Then the files question says the files can't go back because <reason>
  And the screen region visually matches <baseline> at <threshold> percent
  When I answer the files question with Branch into a worktree instead
  Then one fork with files keeps the conversation up to <messageId>
  And the conversation did not move
  And the fork <fork> is open

Examples:
  | viewport | other     | folder      | old                     | new                          | reason                                                    | messageId  | fork                 | baseline                    | threshold |
  | phone    | Docs pass | /work/notes | Add a migration section | Add an upgrade guide section | Docs pass changed files in /work/notes since this point. | hm-reply-1 | sess-head-moves-fork | edit-message-refused-phone   | 98        |
  | desktop  | Docs pass | /work/notes | Add a migration section | Add an upgrade guide section | Docs pass changed files in /work/notes since this point. | hm-reply-1 | sess-head-moves-fork | edit-message-refused-desktop | 98        |

Scenario Outline: pruned files send the edit without asking and say so once
  Given the viewport is a <viewport>
  And the files at every move's target were pruned
  And a branched conversation is open
  When I edit the message <old> to <new> and send it
  Then the conversation moves with a rewind before <messageId> resending <new>
  And nothing asked about the files
  And a notice says <notice>
  And the edit has ended

Examples:
  | viewport | old                     | new                          | messageId | notice                             |
  | phone    | Add a migration section | Add an upgrade guide section | hm-user-2 | Files from this point were pruned. |
  | desktop  | Add a migration section | Add an upgrade guide section | hm-user-2 | Files from this point were pruned. |

Scenario Outline: a running turn holds the edit's Send, with Stop beside it
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I start editing the message <message>
  And a turn starts in the conversation
  Then the edit's Send is held, with Stop beside it
  When I stop the turn from the edit
  And a turn ends in the conversation
  Then the edit's Send is ready

Examples:
  | viewport | message                 |
  | phone    | Add a migration section |
  | desktop  | Add a migration section |

Scenario Outline: a turn started on another device refuses the edit and keeps it
  Given the viewport is a <viewport>
  And a branched conversation is open
  And another device has started a turn in the conversation
  When I edit the message <old> to <new> and send it
  Then a notice says <notice>
  And the conversation did not move
  And the edit box still holds <new>

Examples:
  | viewport | old                     | new                          | notice                       |
  | phone    | Add a migration section | Add an upgrade guide section | Stop the current turn first. |
  | desktop  | Add a migration section | Add an upgrade guide section | Stop the current turn first. |
