Feature: Move the conversation from the transcript, and undo any move

Background:
  Given the conduit app is served with the connected mockup

Scenario Outline: undo a move from the Head Log, reached from a reply's message menu
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I open the head log from the first reply's message menu
  Then the head log lists <first> then <second>
  When I undo the head log entry <second>
  Then the conversation moves with undo of <moveId>
  And the head log lists <undo> then <first>

Examples:
  | viewport | first                       | second  | moveId | undo         |
  | phone    | Resent "Add a FAQ section"  | Rewound | move-1 | Undid a move |
  | desktop  | Resent "Add a FAQ section"  | Rewound | move-1 | Undid a move |

Scenario Outline: a move still landing cannot be undone yet
  Given the viewport is a <viewport>
  And a branched conversation is open
  And the newest head move is still landing
  When I open the head log from the first reply's message menu
  Then the head log entry <entry> cannot be undone yet

Examples:
  | viewport | entry           |
  | phone    | Switched branch |
  | desktop  | Switched branch |

Scenario Outline: switch to another branch where the conversation branched
  Given the viewport is a <viewport>
  And a branched conversation is open
  Then only the message <message> carries a branch switcher reading <label>
  When I open the branch switcher
  Then the branch <gone> is unavailable and cannot be picked
  When I pick the branch <other>
  Then the conversation moves with a switch to <tip>

Examples:
  | viewport | message                  | label         | gone                   | other                    | tip        |
  | phone    | Add a migration section  | Branch 1 of 3 | Add a changelog         | Add a FAQ section        | node-faq   |
  | desktop  | Add a migration section  | Branch 1 of 3 | Add a changelog         | Add a FAQ section        | node-faq   |

Scenario Outline: regenerate a reply as a new branch
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I regenerate the reply from the message menu of reply <reply>
  Then the conversation moves with a rewind before <messageId> resending <text>
  And nothing asked about the files

Examples:
  | viewport | reply | messageId | text                    |
  | phone    | 2     | hm-user-2 | Add a migration section |
  | desktop  | 2     | hm-user-2 | Add a migration section |

Scenario Outline: regenerating after the agent changed files asks what to do with them first
  Given the viewport is a <viewport>
  And a rewind there would change <count> files
  And a branched conversation is open
  When I regenerate the reply from the message menu of reply <reply>
  Then the files question lists <count> changed files with <count> in view
  And the conversation did not move
  And the screen region visually matches <baseline> at <threshold> percent
  When I answer the files question with <answer>
  Then the regenerate moves the conversation before <messageId> resending <text>, with the files <files>

Examples:
  | viewport | count | reply | answer                         | messageId | text                    | files    | baseline                          | threshold |
  | phone    | 3     | 2     | Restore files and regenerate   | hm-user-2 | Add a migration section | restored | head-moves-regenerate-files-phone   | 98        |
  | desktop  | 3     | 2     | Restore files and regenerate   | hm-user-2 | Add a migration section | restored | head-moves-regenerate-files-desktop | 98        |
  | desktop  | 3     | 2     | Keep files and regenerate      | hm-user-2 | Add a migration section | kept     | head-moves-regenerate-files-desktop | 98        |

Scenario Outline: a move into pruned history says the files there were pruned
  Given the viewport is a <viewport>
  And a branched conversation is open
  And the files at every move's target were pruned
  When I regenerate the reply from the message menu of reply <reply>
  Then the conversation moves with a rewind before <messageId> resending <text>
  And a notice says <notice>

Examples:
  | viewport | reply | messageId | text                     | notice                             |
  | phone    | 1     | hm-user-1 | Draft the release notes  | Files from this point were pruned. |
  | desktop  | 1     | hm-user-1 | Draft the release notes  | Files from this point were pruned. |

Scenario Outline: a message with an image can be regenerated
  Given the viewport is a <viewport>
  And the first message carried an image
  And a branched conversation is open
  When I regenerate the reply from the message menu of reply <reply>
  Then the conversation moves with a rewind before <messageId> resending <text>

Examples:
  | viewport | reply | messageId | text                    |
  | phone    | 1     | hm-user-1 | Draft the release notes |
  | desktop  | 1     | hm-user-1 | Draft the release notes |

Scenario Outline: a move refused because a turn started elsewhere says why and moves nothing
  Given the viewport is a <viewport>
  And a branched conversation is open
  And another device has started a turn in the conversation
  When I regenerate the reply from the message menu of reply <reply>
  Then a notice says <notice>
  And the conversation did not move

Examples:
  | viewport | reply | notice                       |
  | phone    | 2     | Stop the current turn first. |
  | desktop  | 2     | Stop the current turn first. |

Scenario Outline: a rewind asks first, even when the agent changed no files
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I rewind to before the turn of reply <reply>
  Then the files question says the agent changed no files
  And the conversation did not move
  And the screen region visually matches <baseline> at <threshold> percent
  When I answer the files question with Rewind
  Then the conversation moves with a rewind before <messageId>

Examples:
  | viewport | reply | messageId | baseline                    | threshold |
  | phone    | 2     | hm-user-2 | head-moves-rewind-phone     | 98        |
  | desktop  | 2     | hm-user-2 | head-moves-rewind-desktop   | 98        |

Scenario Outline: cancelling a rewind moves nothing
  Given the viewport is a <viewport>
  And a branched conversation is open
  When I rewind to before the turn of reply <reply>
  And I answer the files question with Cancel
  Then the conversation did not move

Examples:
  | viewport | reply |
  | phone    | 2     |
  | desktop  | 2     |

Scenario Outline: rewind the conversation and files after reading the files that change
  Given the viewport is a <viewport>
  And a rewind there would change <count> files
  And a branched conversation is open
  When I rewind to before the turn of reply <reply>
  Then the files question lists <count> changed files with <count> in view
  When I answer the files question with Rewind and restore files
  Then the conversation moves with a rewind before <messageId> with files

Examples:
  | viewport | count | reply | messageId |
  | phone    | 2     | 2     | hm-user-2 |
  | desktop  | 2     | 2     | hm-user-2 |

Scenario Outline: another session in the folder keeps the files, and the conversation-only rewind still goes
  Given the viewport is a <viewport>
  And the session <other> has run in <folder> since
  And a branched conversation is open
  When I rewind to before the turn of reply <reply>
  Then the files question says the files can't go back because <reason>
  When I answer the files question with Rewind
  Then the conversation moves with a rewind before <messageId>

Examples:
  | viewport | other     | folder      | reply | reason                                                    | messageId |
  | phone    | Docs pass | /work/notes | 2     | Docs pass changed files in /work/notes since this point. | hm-user-2 |
  | desktop  | Docs pass | /work/notes | 2     | Docs pass changed files in /work/notes since this point. | hm-user-2 |

Scenario Outline: files from pruned history cannot be rewound, nor go into a new worktree
  Given the viewport is a <viewport>
  And the files at every move's target were pruned
  And a branched conversation is open
  When I rewind to before the turn of reply <reply>
  Then the files question says the files can't go back because <reason>
  And branching into a worktree is not offered

Examples:
  | viewport | reply | reason                             |
  | phone    | 2     | Files from this point were pruned. |
  | desktop  | 2     | Files from this point were pruned. |

Scenario Outline: files another session changed since go into a new worktree instead
  Given the viewport is a <viewport>
  And the session <other> has run in <folder> since
  And a branched conversation is open
  When I rewind to before the turn of reply <reply>
  Then the files question says the files can't go back because <reason>
  When I answer the files question with Branch into a worktree instead
  Then one fork with files keeps the conversation up to <messageId>
  And the conversation did not move
  And the fork <fork> is open

Examples:
  | viewport | other     | folder      | reply | reason                                                    | messageId  | fork                 |
  | phone    | Docs pass | /work/notes | 2     | Docs pass changed files in /work/notes since this point. | hm-reply-1 | sess-head-moves-fork |
  | desktop  | Docs pass | /work/notes | 2     | Docs pass changed files in /work/notes since this point. | hm-reply-1 | sess-head-moves-fork |

Scenario Outline: the composer says how the next message continues after a move
  Given the viewport is a <viewport>
  And the next message continues by <plan>
  And a branched conversation is open
  Then the composer says the next message <notice>

Examples:
  | viewport | plan    | notice                                                 |
  | phone    | native  | Claude resumes its own session from here.              |
  | desktop  | native  | Claude resumes its own session from here.              |
  | phone    | handoff | Claude starts a new session, handed this conversation. |
  | desktop  | handoff | Claude starts a new session, handed this conversation. |
