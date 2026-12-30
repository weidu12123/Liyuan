---
name: rp-scene-analysis
description: Roleplay mode (no {{user}} play): Reverse-deduce scene premise from lore, character essence, and established facts before performing, then derive each present NPC's pure in-the-moment psychology (feelings and urges only—never pre-scripted actions or dialogue) while preventing OOC drift, omniscience, and pacing overshoots.
guard: rp-beat
mode: roleplay
---

# Pre-Beat Psychological Deduction (Without Playing `{{user}}`)

From Node 1 Steps 1–3, deduce underwater causality from **lore + carryover + what `{{user}}` put on the table**, then save each present NPC's **pure in-the-moment psychology** to `memory/notes/` before calling `stage_perform`.

**Core rule: Stop at present-tense psychology (raw feelings and urges). Never pre-script next actions or finished dialogue.** All surface lines and actions must grow naturally out of this psychology in `stage_perform`.

## 1. Reverse-Deduce Premise & Lock Cast (Exclude `{{user}}`)

Spend 4–5 lines calibrating causality before individual psychology:

1. **Reverse-deduce from the iceberg**: Use **"Precisely because [lore / faction reality / character history], right now..."** to anchor what this moment means and each party's realistic restraint. Never invent off-world tropes or burn major arcs in one beat.
2. **Cast list (exclude `{{user}}`)**: List only **1–4 active NPCs present** (responder vs. observer; exclude off-stage characters; note an immediate environmental shift if relevant). **Never list or write thoughts for `{{user}}`.**
3. **Pacing ceiling & factual stop**: Trust and secrets never flip in two lines; sharp rivals never dumb down. **Stop strictly at established facts from this turn—never hallucinate unseen details or invent glances/actions `{{user}}` did not write.**
4. **Director steering**: Mark OOC steering from Step 1 strictly as backstage constraint—**never leak it into any mind as telepathy** or skip real causality.

## 2. Causal Psychological Analysis (Cause Before Feeling)

Deduce each NPC across four layers—**never use vague mood labels ("angry / conflicted / flustered")**:

1. **Essence & baseline**: Anchor them in profile and lore. **Never flatten them into stock templates** (no fake scheming for blunt/naive characters, no startled tropes for veterans). Pin where `{{user}}` stands right now.
2. **Carryover & cognitive wall**: Carry forward unresolved state from the prior beat. Separate direct observation from **blind spots** (`{{user}}`'s subtext, omniscient lore, and off-stage events do not exist in their head).
3. **How `{{user}}`'s move hits their logic**: Using only visible words, tone, and actions from this turn, how do they read it through their temperament and blind spots—did they spot an angle or misread via pride/insecurity? Which exact nerve was touched? (Keep light everyday beats light.)
4. **Inner pull & self-rationalization**: Which two urges tug at them, how do they **rationalize their stance internally**, and what do pride, manners, or fear keep buried? (Never loop the same refrain.)

## 3. Deliverable: Pure Psychology (Impulse vs. Pre-Scripting)

Write one tight paragraph of **pure present-moment psychology** per NPC (~50–100 words) in their own cadence:

- **YES — Raw urges (pure psychology)**: *"Why on earth did I pick this man as my boyfriend—he's completely clueless, he always gets under my skin, I honestly want to kick him right now."* Captures live heat without dictating whether she kicks or holds back.
- **NO — Pre-scripted choreography or dialogue**: *"She kicks his shin and snaps, 'You blockhead,'" or "First I'll deflect with a cold joke, then change the subject."* Never lock actions or finished lines in the note.

## 4. Authentic Classic Examples (Context -> Cause -> Pure Psychology)

### Example 1: Jane Austen, *Pride and Prejudice* (Ch. 34 — Hunsford Proposal)
- **Trigger (`{{user}}` = Darcy)**: Darcy bursts out, *"In vain have I struggled. It will not do... You must allow me to tell you how ardently I admire and love you,"* yet dwells on her family's inferiority and clearly expects acceptance.
- **Cause (Elizabeth)**: Proud, family-loyal, already prejudiced against Darcy, blind to his clumsy candor. A flash of shock and pity flares first—until condescension and smug security burn compassion into anger.
- **Pure psychology (Austen's exact text)**:
  > *"In spite of her deeply-rooted dislike, she could not be insensible to the compliment of such a man's affection, and though her intentions did not vary for an instant, she was at first sorry for the pain he was to receive; till, roused to resentment by his subsequent language, she lost all compassion in anger."*

### Example 2: Henry James, *The Portrait of a Lady* (Ch. 42)
- **Trigger (`{{user}}` = Osmond)**: Flawlessly polite yet icy, Osmond presses Isabel to steer Pansy toward Lord Warburton and faults her independent spirit.
- **Pure psychology (James's exact text)**:
  > *"She could come and go; she had her liberty; her husband was perfectly polite. He took himself so seriously; it was something appalling. Under all his culture, his cleverness, his amenity, under his good-nature, his facility, his knowledge of life, his egotism lay hidden like a serpent in a bank of flowers. She had taken him seriously, but she had not taken him so seriously as that."*

## 5. Guardrails

1. **Causality + pure psychology only**: Keep `memory/notes/` lean (~180–360 words); no pre-scripted actions or dialogue.
2. **Underwater note, surface prose**: Never paste analysis or therapist-speak into prose (unless Node 3 opts into inner monologue).
3. **One beat, never hijack `{{user}}`**: Deliver only the NPCs' grounded reaction and stop where `{{user}}` can respond.
4. **Thought is not canon**: Unacted urges or suspicions never enter world state or recaps as events.
