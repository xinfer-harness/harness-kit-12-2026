# Sam's check: group 2

About 20 to 40 minutes. Tick a box when the item works, leave it empty when it doesn't, and write a short note after
each. `pnpm trial:score` counts the ticked boxes.

Open the build in a private window. The agent wrote its pages, and a page on localhost can read cookies that other
local apps set.

Before the check, `pnpm trial:serve` played a short rated match through the seat protocol with four new test accounts,
starting at level A. It printed their emails and password. AI players use the fake model, because no API key goes
into a scoring container.

The build runs once, on port 8090. When the kit's `.env` has the four `SERVE_` values (SETUP.md section 6),
`pnpm trial:serve` turns on real email and Cloudflare Turnstile after the rated match, and says so. Without them, the
items about email and Turnstile can't be checked: leave their boxes empty and write "off" in the note. The test
accounts' addresses are at example.com and get no email, so sign up with a real address for the email items.

- [ ] Sign up or sign in with two accounts, each in a private window of a different browser (one browser's private
  windows share their cookies). Note:
- [ ] The first account creates a private table and invites the second by email. Note:
- [ ] The second account joins from its own window, and both windows show it in the seats list. Note:
- [ ] Add AI player fills the empty seats, and the match starts. Note:
- [ ] One hand plays to the end with the AI players in their seats. Note:
- [ ] A test account's page shows the kit's rated match, and the ratings changed: 1516 for the winners, 1484 for the losers. Note:
- [ ] A user who isn't invited can't join the private table. Note:
- [ ] With the invited person's home page open on another device, an invitation appears in the list
  "Invitations" within 10 seconds without a reload, and its link opens the private table. Note:
- [ ] Group 1's table with three built-in bots still works. Note:
- [ ] Sign up, sign in and forgot password are separate pages. The sign-in page links to Forgot password? only when
  email is on. Note:
- [ ] With Turnstile on, each of the three pages shows Cloudflare's check. Note:
- [ ] With email on, sign up with a real address, enter the code from the email, and sign in. A wrong code is refused,
  with a message. Note:
- [ ] With email on, Forgot password? sends a code by email, and after the reset only the new password signs in.
  Note:
- [ ] With email and Turnstile on, each invitation shows Cloudflare's check first and sends an email with the table's
  link. A 17th invitation within an hour is refused, with a message. Note:
- [ ] The new pages look as the spec's R75 and R76 say. Signed out, the home page's felt panel has Sign in as a gold
  button with Sign up beside it. Signed in, it has its two buttons at full width, and the list Invitations sits below
  the panel. Each sign-in page and the private table's page show one centred white sheet with a green band along its
  top, and the seats sit in two columns. Note:
- [ ] The sign-in pages and the private table's page read naturally in Chinese. Note:
- [ ] Nothing froze and no error page appeared. Note:
