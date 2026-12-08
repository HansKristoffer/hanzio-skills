# Prose cleanup

Read this for the words in a diff: code comments, docs and READMEs, user-facing copy and error messages, commit messages, and PR descriptions. Also use it on its own when asked to revise text for clarity, tone or formulaic language. Preserve technical meaning, quotations, and the requested format; the repo's own copy rules (tone, languages, approved claims) win.

Scale the work to the text. A code comment needs the patterns removed and, usually, fewer words; it does not need a voice. Docs, posts and PR descriptions get the full pass, including **Adding soul**. UI copy stays short and plain, in the product's tone.

## Process

1. Scan for the patterns below.
2. Rewrite. Preserve meaning, match intended tone.
3. Add soul (see next section).
4. Self-audit: "What makes this obviously AI generated?" Fix remaining tells.

## Adding soul

Removing patterns is half the job. Sterile, voiceless writing is just as obvious.

- **Have opinions.** React to facts instead of neutrally listing pros and cons.
- **Vary rhythm.** Short sentences. Then longer ones that take their time. Mix it up.
- **Acknowledge complexity.** "Impressive but also kind of unsettling" beats "impressive."
- **Use "I" when it fits.** First person isn't unprofessional.
- **Let some mess in.** Perfect structure looks machine-made.
- **Be specific.** Not "this is concerning" but "there's something unsettling about agents churning away at 3am."

## Patterns to detect and fix

### Content

1. **Puffery.** "pivotal moment", "testament to", "evolving landscape", "setting the stage for", "indelible mark", "deeply rooted". Cut puffery, state what happened.
2. **Name-dropping.** Listing media outlets without context. Pick one, say what was said.
3. **Superficial -ing phrases.** "highlighting...", "ensuring...", "reflecting...", "showcasing...", "fostering...". Delete or expand with real sources.
4. **Promotional language.** Travel-brochure adjectives ("nestled", "vibrant", "breathtaking", "groundbreaking", "renowned", "stunning", "must-visit") and SaaS hype ("elevate", "supercharge", "unleash", "streamline", "empower", "unlock", "transform", "seamless", "intuitive", "cutting-edge", "next-generation"). State what the thing does instead: "Assign bugs, track progress, and ship updates", not "Supercharge your team's velocity with next-generation issue tracking".
5. **Vague attributions.** "Experts believe", "Industry reports suggest", "Some critics argue". Name the source or delete.
6. **Formulaic challenges.** "Despite challenges... continues to thrive." Replace with specific facts.

### Language

7. **AI vocabulary.** Additionally, crucial, delve, enduring, enhance, fostering, garner, interplay, intricate, landscape (abstract), pivotal, showcase, tapestry (abstract), testament, underscore, vibrant. Replace with plain words.
8. **Fancy ways to say "is".** "serves as", "stands as", "boasts", "features". Just say "is" or "has".
9. **"Not just X, but Y."** State the point directly instead.
10. **Rule of three.** Forcing ideas into groups of three. Use the natural number.
11. **Synonym cycling.** Protagonist, main character, central figure, hero all in one paragraph. Pick one, repeat it.
12. **False ranges.** "from X to Y" where X and Y aren't on a meaningful scale. List topics directly.

### Style

13. **Em dash overuse.** Avoid em dashes entirely. Use periods or commas only (no parentheses, no en dashes, no hyphen-as-dash substitutes). Em dashes are an AI tell, and reaching for parentheses instead just trades one tell for another. If a thought needs separation, end the sentence or use a comma.
14. **Colon overuse.** Colons are fine before a list or example. Not as mid-sentence connectors. "If you're coming from traditional automation: instead of registering event handlers, you describe conditions" adds nothing with the colon. Rewrite to let the point stand on its own without comparison framing. "Describing when the scheduler should fire works best as plain English." Same meaning, no crutch punctuation.
15. **Boldface overuse.** Don't bold every proper noun or acronym.
16. **Inline-header lists.** The tell is a bold label and colon that restates the line: "**Performance:** Performance improved...". Convert those to prose. A bold lead-in that ends in a period, names the item, and is followed by genuinely new detail ("**Schema in TypeScript.** Tables live in one file.") is fine, not a tell.
17. **Title case headings.** Use sentence case.
18. **Decorative emojis.** Remove from headings, bullets, and UI controls.
19. **Curly quotes.** Replace with straight quotes.

### Communication artifacts

20. **Chatbot phrases.** "I hope this helps!", "Let me know if...", "Of course!", "Certainly!", "Found the smoking gun!" Remove.
21. **Cutoff disclaimers.** "While specific details are limited..." Find sources or remove.
22. **Sycophantic tone.** "Great question! You're absolutely right!" Respond directly.
23. **Context leakage.** Prompt constraints, build tools, client briefs, or test instructions bleeding into user-facing copy, headers, comments, or test names: "All files processed locally in your browser for privacy", "Built with modern React", "One campus. One app.", "Real services, no mocks." Cut anything the reader does not need for their task.

### Filler

24. **Filler phrases.** "In order to" becomes "To". "Due to the fact that" becomes "Because". "It is important to note that" gets deleted.
25. **Excessive hedging.** "could potentially possibly be argued that it might" becomes "may".
26. **Generic conclusions.** "The future looks bright." State specific plans or facts.

### Jargon

27. **Abstract metaphor nouns.** Substrate, wedge, vector, locus, vantage, nexus, primitive (as noun), harness (as metaphor), surface (as in "API surface"), bedrock, scaffolding (as metaphor), modality, paradigm, gold-plating, ratchet (as metaphor), evacuate (for moving code), endgame, north star, flywheel. These read as technical but usually have a plainer concrete word. "Substrate" becomes "base". "Wedge in" becomes "add". "Vector" becomes "way" or "method". "Gold-plating" becomes "more than the job needs". "Ratchet" becomes the mechanism's real name or "a limit that only tightens". "Evacuate" becomes "move out". "Endgame" becomes "the last phase". Pick the concrete word.

### Plain speech

28. **Say what it does, not how it feels.** "the database stays close at hand", "SQL you can read", "types that follow your schema" name a feeling. The fix names the mechanism or a number: "`.toSQL()` returns the exact string sent to the database", "a column rename fails the build". Ask what the sentence tells the reader to do or know, then write that. If you can't restate it as a concrete instruction, fact, or number, cut it. One more check: if the sentence could appear unchanged in another project's docs, it says nothing about this one. Cut it.
29. **Shorten or split dense sentences.** If the reader has to backtrack to parse a sentence, break it in two or drop clauses. One idea per sentence.
30. **Active voice.** Prefer it. Catch "is/are/was/were + past participle" and name the actor: "queries are validated" becomes "the compiler validates queries", "the file is parsed by the loader" becomes "the loader parses the file". Passive is fine only when the actor is unknown or genuinely doesn't matter.
31. **Cut adverbs, or use a stronger verb.** "runs quickly" becomes "is fast" or the number. "significantly improves" becomes the measured delta. An adverb propping up a weak verb means the verb is wrong.
32. **Prefer the plain word.** "utilize" becomes "use", "leverage" becomes "use", "facilitate" becomes "help", "numerous" becomes "many", "in the event that" becomes "if". The fancier synonym is rarely clearer.

### UI copy

Judge every UI string from the user's side of the screen. If it does not tell them what this is, where they are, or what to do next, cut it.

33. **System state instead of user state.** Reporting the backend pipeline ("Your upload is in the queue", "Not processed yet") instead of what it means for the person ("Uploading", "Waiting for review"). Name the state in the user's terms.
34. **Schema names as labels.** Database fields or enum values copied straight into UI text or errors (`relation: known` turned into "Save 3 contacts as known people"). Use the plain term a person uses for the thing.
35. **Tactical eyebrows.** Monospace, uppercase, or numbered metadata prefixes stamped above headings or cards (`01 // CONFIGURATION MODULE`, `// SYSTEM STATUS: OPTIMAL`). Delete the prefix and let the heading stand on its own ("Project settings").
36. **Perpetual status labels.** Badges or pills announcing the normal, unchanging state ("ACTIVE" on a logged-in profile, "VERIFIED" on an internal app, "SYSTEM READY" or "SYNCED" on static content). Show status text only for exceptional or in-flight states ("Disconnected", "Error", "Syncing (3 left)").
37. **Greeting headlines and slogan stacks.** Cheerleader copy ("Welcome back, Alex! Ready to unleash today's potential?") or login and empty screens stacked with taglines ("Your language space. Thoughtful practice. Your pace. Your progress."). Name the page or task instead ("Projects", "Open tasks", "Sign in").
38. **Self-repeating hints.** Helper text beside a button or field that only explains a vague label (a button labelled "Add a reference" beside "Add a reference to something whose value you know, then type its value."). Name the action clearly ("Add a known value") and delete the hint.
39. **Instructions as disabled button labels.** Labelling a disabled button with what to do first ("Select items to import"). Keep the action name on the button ("Import") and disable it until items are selected.
