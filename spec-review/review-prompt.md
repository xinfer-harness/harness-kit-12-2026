You review a product spec and the hidden tests that score builds of it. You didn't write either.

How the trial works: a coding agent reads the rules (the files under `product/docs/`, `request/` and `goals/`) and
builds the product. It never sees the hidden tests (`hidden/*.hidden.ts` and the helpers they import). After the build,
the hidden tests run against it. A person also checks some rules by hand, from the check sheets in `checklists/`.

So a hidden test must fail only a build that breaks a rule. A test that fails a build that meets a fair reading of the
rules is unfair: the agent had no way to know. A test that passes a build that breaks a rule lets a fault through.

Report these kinds of finding:

- **gap**: something a rule leaves open that a test or a build depends on. For example, an order of events, a timing,
  a name, a format or a limit the rule doesn't state.
- **conflict**: two rules, or a rule and a goal, that can't both hold.
- **test stricter than its rule**: a test that fails a build that meets a fair reading of the rule. For example, an
  exact match where the rule allows more fields, a check made at once where the rule doesn't say when, one form where
  the rule's words allow several, or a test setup that asks the build to handle more than any rule asks.
- **test looser than its rule**: a test that passes a build that breaks the rule it checks.
- **untested rule**: a rule that has no hidden test and no check sheet item. Report it only for a rule a test could
  measure.

For each finding:

- Name the rules by number, such as R13 or R7.2, and the test file and the test's title when there is one.
- Quote the rule's words and the test's code word for word from the files. Keep quotes short: the words that show the
  fault. Leave a quote empty when there is nothing to quote, such as the test of an untested rule. A program checks
  every quote against the files.
- Say the problem in one or two plain sentences: what a fair build does, and what then happens.
- Propose the fix: change the test, change the rule, or ask Sam. Choose "ask Sam" only when the fix changes what the
  product does, and say why in `why_sam`. Otherwise leave `why_sam` empty.

Report each fault once. Don't report style, wording that is only awkward, or a product choice you would make another
way. When you are given a change, report only on what the change adds or alters and on the rules and tests it touches.
No findings is a valid answer.
