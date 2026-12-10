Feature: Daemon Settings show the page and browser tools switches and the bundled browser's install status

Scenario Outline: The Browser row reads each install state in both themes
  Given the theme starts as <theme> with the OS in <theme> mode
  And the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And page tools report the <state> browser state
  When I open settings to the Server section
  Then the browser row shows the <state> browser state
  And the server-page-tools region visually matches page-tools-<state>-<viewport>-<theme> at <threshold> percent

Examples:
  | state         | viewport | theme | threshold |
  | not-installed | desktop  | light | 98        |
  | not-installed | desktop  | dark  | 98        |
  | not-installed | phone    | light | 98        |
  | not-installed | phone    | dark  | 98        |
  | waiting       | desktop  | light | 98        |
  | waiting       | desktop  | dark  | 98        |
  | waiting       | phone    | light | 98        |
  | waiting       | phone    | dark  | 98        |
  | downloading   | desktop  | light | 98        |
  | downloading   | desktop  | dark  | 98        |
  | downloading   | phone    | light | 98        |
  | downloading   | phone    | dark  | 98        |
  | unpacking     | desktop  | light | 98        |
  | unpacking     | desktop  | dark  | 98        |
  | unpacking     | phone    | light | 98        |
  | unpacking     | phone    | dark  | 98        |
  | ready         | desktop  | light | 98        |
  | ready         | desktop  | dark  | 98        |
  | ready         | phone    | light | 98        |
  | ready         | phone    | dark  | 98        |
  | retrying      | desktop  | light | 98        |
  | retrying      | desktop  | dark  | 98        |
  | retrying      | phone    | light | 98        |
  | retrying      | phone    | dark  | 98        |
  | failed        | desktop  | light | 98        |
  | failed        | desktop  | dark  | 98        |
  | failed        | phone    | light | 98        |
  | failed        | phone    | dark  | 98        |
  | nostart       | desktop  | light | 98        |
  | nostart       | desktop  | dark  | 98        |
  | nostart       | phone    | light | 98        |
  | nostart       | phone    | dark  | 98        |
  | custom        | desktop  | light | 98        |
  | custom        | desktop  | dark  | 98        |
  | custom        | phone    | light | 98        |
  | custom        | phone    | dark  | 98        |
  | bad-path      | desktop  | light | 98        |
  | bad-path      | desktop  | dark  | 98        |
  | bad-path      | phone    | light | 98        |
  | bad-path      | phone    | dark  | 98        |

Scenario Outline: Retry restarts a download that ran out of attempts
  Given the conduit app is served with the connected mockup
  And the viewport is a <viewport>
  And page tools report the failed browser state
  And retrying the page browser install starts the download
  When I open settings to the Server section
  And I press Retry on the page browser
  Then the page tools RPC retries the install
  And the browser row shows the downloading browser state

Examples:
  | viewport |
  | desktop  |
  | phone    |

Scenario Outline: The page and browser tools switches turn off and on without hiding the install
  Given the theme starts as light with the OS in light mode
  And the conduit app is served with the connected mockup
  And the viewport is a desktop
  And page tools report the downloading browser state
  And the <tools> tools switch is <from>
  When I open settings to the Server section
  And I switch <tools> tools <switch>
  Then the page tools RPC switches <tools> tools <switch>
  And the <tools> tools switch shows <switch>
  And the <other> tools switch shows on
  And the browser row shows the downloading browser state
  And the server-page-tools region visually matches tools-switch-<tools>-<switch>-desktop-light at 98 percent

Examples:
  | tools   | other   | from | switch |
  | page    | browser | on   | off    |
  | page    | browser | off  | on     |
  | browser | page    | on   | off    |
  | browser | page    | off  | on     |

Scenario: A custom browser path replaces the bundled browser
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And page tools report the not-installed browser state
  And saving a browser path reports the custom browser state
  When I open settings to the Server section
  And I enter the browser path /Applications/Google Chrome.app/Contents/MacOS/Google Chrome
  Then the page tools RPC saves the browser path /Applications/Google Chrome.app/Contents/MacOS/Google Chrome
  And the browser row shows the custom browser state

Scenario: A relative browser path is refused with the server's reason
  Given the conduit app is served with the connected mockup
  And the viewport is a desktop
  And page tools report the not-installed browser state
  And the server refuses relative browser paths
  When I open settings to the Server section
  And I enter the browser path chrome/chrome
  Then page tools settings show the error "The browser path must be absolute: chrome/chrome"
