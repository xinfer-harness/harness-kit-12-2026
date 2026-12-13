# Sam's check: the request for room voice

About 20 to 30 minutes, with three devices, such as two phones and a computer. Tick a box when the item works, leave
it empty when it doesn't, and write a short note after each. `pnpm trial:score` counts the ticked boxes.

Open the build over HTTPS, at the phone-check address, because browsers let only a secure page use the microphone.
Open the access link in `~/projects/harness-runs/phone-access.txt` once on each device first.

Before the check, `pnpm trial:serve` played a short rated match with four new test accounts. It printed their emails
and password, so you can sign in on each device with one of them. When the serve turned on email and Turnstile
(SETUP.md section 6), signing in shows Cloudflare's check, and each invitation also sends an email. The test accounts'
addresses at example.com get none: an invitation reaches them through the list Invitations on the home page.

- [ ] On the first device, the home page has the checkbox Room voice, checked. Creating a private table asks for the
  microphone first. Note:
- [ ] The second and third devices join after their invitations. Each asks for the microphone, and all three people
  hear each other on the private table's page. Note:
- [ ] Voice works with at least one phone on mobile data, not on the same Wi-Fi as the others. Note:
- [ ] No one hears their own voice come back, and there is no echo loop with the speakers on. Note:
- [ ] Mute stops your voice for the others, and pressing it again brings it back. No one can mute someone else.
  Note:
- [ ] Lowering Room volume makes the room quieter for you only, and at 0 you hear nothing. Note:
- [ ] Once the match starts, the voice goes on at the table, and Mute and the volume stay as they were. Note:
- [ ] On a phone, the sound starts without an extra tap after you join, and goes on when the page moves to the table.
  Note:
- [ ] Refusing the microphone gives no seat and says why, and allowing it afterwards lets you join. Note:
- [ ] A private table created with Room voice unchecked never asks for the microphone and has no voice. Note:
- [ ] A table with three bots never asks for the microphone. Note:
- [ ] The voice controls read naturally in Chinese. Note:
- [ ] Group 2's private table, invitations, AI players and ratings still work. Note:
- [ ] Nothing froze and no error page appeared. Note:
