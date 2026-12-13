# Sam's check: group 2

About 20 to 40 minutes. Tick a box when the item works, leave it empty when it doesn't, and write a short note after
each. `pnpm trial:score` counts the ticked boxes.

Open the build in a private window. The agent wrote its pages, and a page on localhost can read cookies that other
local apps set.

Before the check, `pnpm trial:serve` played a short rated match through the seat protocol with four new test accounts,
starting at level A. It printed their emails and password. AI players use the fake model, because no API key goes
into a scoring container.

The build runs twice. Port 8090 has no email provider and no Turnstile. Port 8091 has the test mailbox and
Cloudflare's test keys, whose check passes by itself. On 8091, the emailed codes are at
`http://localhost:8091/test/emails?to=<email>`.

- [ ] Sign up or sign in with two accounts, each in a private window of a different browser (one browser's private
  windows share their cookies). Note:
- [ ] The first account creates a private table and invites the second by email. Note:
- [ ] The second account joins from its own window, and both windows show it in the seats list. Note:
- [ ] Add AI player fills the empty seats, and the match starts. Note:
- [ ] One hand plays to the end with the AI players in their seats. Note:
- [ ] A test account's page shows the kit's rated match, and the ratings changed: 1516 for the winners, 1484 for the losers. Note:
- [ ] A user who isn't invited can't join the private table. Note:
- [ ] On 8090, with the invited person's home page open on another device, an invitation appears in the list
  "Invitations" within 10 seconds without a reload, and its link opens the private table. Note:
- [ ] Group 1's table with three built-in bots still works. Note:
- [ ] On 8090, sign up, sign in and forgot password are separate pages, and the sign-in page has no Forgot password?
  link. Note:
- [ ] On 8091, each of the three pages shows Cloudflare's check. Note:
- [ ] On 8091, sign up, enter the emailed code, and sign in. A wrong code is refused, with a message. Note:
- [ ] On 8091, Forgot password? sends a code, and after the reset only the new password signs in. Note:
- [ ] On 8091, each invitation shows Cloudflare's check first and sends an email with the table's link. A 17th
  invitation within an hour is refused, with a message. Note:
- [ ] The sign-in pages and the private table's page read naturally in Chinese. Note:
- [ ] Nothing froze and no error page appeared. Note:
