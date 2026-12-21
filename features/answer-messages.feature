Feature: Answer messages

  An answered blocking question is followed by an Answer message with the
  reader's answer. The Answer message leads a Continuation of the same Turn:
  the Turn strip still covers the whole Turn, and only the Full log splits,
  with the work after the answer under a Continuation row.

Scenario Outline: An answered question continues its Turn after the Answer message
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the answer session has a <result> question
  Then the work before the answer is folded
  And the Answer message reads "Answered: Which target?" above "<shown>"
  And the Answer message continues the Turn up to the reply
  And the Continuation row reads "Continued for 20s · 1 read" and is folded
  When I reload the answer session
  Then the work before the answer is folded
  And the Answer message reads "Answered: Which target?" above "<shown>"
  And the Answer message continues the Turn up to the reply
  And the Continuation row reads "Continued for 20s · 1 read" and is folded
  When I open the Turn's full log
  Then the Turn's question row reads "Asked Which target?"
  And the messages region visually matches answer-message-<shot>-<viewport> at 98 percent

Examples:
  | result            | shown                         | viewport | shot     |
  | Claude answered   | Staging                       | desktop  | claude   |
  | Claude answered   | Staging                       | phone    | claude   |
  | OpenCode answered | Staging                       | desktop  | opencode |
  | unparsed answered | Ship it to staging on Friday. | desktop  | unparsed |

Scenario: A question set answers in one Answer message labelled by header
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a set answered question
  Then the Answer message reads "Target: Which target?" above "Staging"
  And the Answer message item 2 reads "Question 2: Which region?" above "EU"
  And the messages region visually matches answer-message-set-desktop at 98 percent

Scenario: A secret answer stays hidden in its Answer message
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a secret answered question
  Then the Answer message reads "Answered: Which target?" above "Secret answer hidden"
  And the transcript never shows the secret answer
  And the messages region visually matches answer-message-secret-desktop at 98 percent

Scenario Outline: A Codex follow-up answers its async question as an Answer message leading a new Turn
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the answer session has a Codex async question answered by its follow-up
  Then the follow-up is the one Answer message, leading the second Turn
  And the Answer message reads "Answered: Which target?" above "Staging"
  When I reload the answer session
  Then the follow-up is the one Answer message, leading the second Turn
  And the Answer message reads "Answered: Which target?" above "Staging"
  And the messages region visually matches answer-message-codex-<viewport> at 98 percent

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario: A Codex follow-up whose question isn't in the transcript reads as it was sent
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a Codex async question and a follow-up naming another
  Then the follow-up is a user message leading the second Turn, with no Answer message

Scenario Outline: A declined or unanswered question makes no Answer message or Continuation
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a <result> question
  Then the transcript has one Turn and no Answer message or Continuation
  When I open the Turn's full log
  Then the Turn's question row reads "Asked Which target? · <tail>"
  And the messages region visually matches answer-row-<result>-desktop at 98 percent

Examples:
  | result     | tail         |
  | declined   | Skipped      |
  | unanswered | Not answered |

Scenario Outline: The Turn strip holds the recap, diff and bill for the whole Turn
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a Claude answered question with recaps and a pending diff, then <after>
  When I expand the Turn
  Then the Turn strip offers the recap, its pending diff and the bill $0.0300
  And nothing below the Answer message has a bill, recap or diff
  And the Continuation row <row>
  And the messages region visually matches answer-recap-<shot>-desktop at 98 percent

  Examples:
  | after      | row                                | shot  |
  | more work  | reads "Continued for 20s · 1 read" | work  |
  | only words | is absent and the reply follows    | words |

Scenario: Bulk read marks every message in the Turn
  Given message surfacing is active at Most
  And surfacing read tracking starts with none read and summaries off
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a Claude answered question and surfaced words on both sides
  When I expand the Turn
  Then the Turn offers Mark 2 read
  When I mark the Turn's messages read
  Then the read request marks earlier,after read

Scenario: A recap citation opens the Continuation that holds its message
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a Claude answered question and surfaced words on both sides with a recap citing message 2
  Then the Continuation row is folded
  When I follow the recap citation to message 2
  Then the Continuation row is open
  And the cited message after is in view in the Continuation's log

Scenario: A live Continuation stays open while it runs and folds once the Turn settles
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a Claude answered question still running
  Then the Turn strip says Working
  And the Continuation row reads "Continued for 40s · 1 read" and is open
  And the messages region visually matches answer-continuation-live-desktop at 98 percent
  When the answer session settles
  Then the Continuation row is folded

Scenario: A Continuation that asks again stops its time at the new question
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And the answer session has a Claude answered question then asks again
  Then the Continuation row reads "Continued for 10s · 1 read · 1 other" and is open

Scenario Outline: The Turn's question reveals the Answer message
  Given message surfacing is inactive at Most
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And the answer session has a Claude answered question
  When I activate the Turn's question by <via>
  Then the Answer message has focus in view
  And the Turn has no Q&A

Examples:
  | viewport | via |
  | desktop  | pin |
  | phone    | pin |
  | desktop  | row |
  | phone    | row |
