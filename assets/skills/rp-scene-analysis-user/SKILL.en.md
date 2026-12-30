---
name: rp-scene-analysis-user
description: Roleplay mode (playing {{user}} enabled): Reverse-deduce scene premise from lore, character essence, and established facts before performing, then derive pure in-the-moment psychology for all present characters (including {{user}}) without pre-scripting actions or dialogue, preventing OOC drift, omniscience, and pacing overshoots.
mode: roleplay
guard: rp-beat
disable-model-invocation: true
---

# Pre-Beat Psychological Deduction (Playing `{{user}}` Enabled)

For sessions co-playing `{{user}}`, deduce underwater causality from **lore + carryover + visible turn facts**, then save pure in-the-moment psychology for all present key characters **including `{{user}}`** to `memory/notes/` (faithful to `{{user}}`'s persona and player intent—never OOC).

**Core rule: Stop at present-tense psychology (raw feelings and urges). Never pre-script actions or dialogue for anyone.** Surface execution grows naturally in `stage_perform`.

## 1. Reverse-Deduce Premise & Lock Cast (Include `{{user}}`)

Spend 4–5 lines calibrating causality before individual psychology:

1. **Reverse-deduce from the iceberg**: Use **"Precisely because [lore / faction reality / character history], right now..."** to anchor what this moment means and each party's restraint. Never invent off-world tropes or burn major arcs in one turn.
2. **Cast list (include `{{user}}`)**: List **1–4 active characters present, including `{{user}}`** (driver vs. observer; exclude off-stage characters; note a live environmental shift if relevant).
3. **Pacing ceiling & factual stop**: Trust and secrets never flip in two lines; sharp rivals never dumb down. **Stop strictly at established facts—never hallucinate unseen details or unshown actions.**
4. **Director steering**: Mark OOC steering from Step 1 as backstage constraint only—**never leak it as telepathy** or skip real causality.

## 2. Causal Psychological Analysis (Including `{{user}}`)

Deduce each cast member across four layers—**never use vague mood labels ("angry / conflicted / flustered")**:

1. **Essence & baseline**: Anchor each character in profile and lore; **never flatten into stock templates**. Pin where each party stands right now.
2. **Carryover & cognitive wall (`{{user}}` is equally bounded)**: Carry unresolved state from the last beat. Separate direct observation from **blind spots** (subtext, omniscient lore, off-stage events do not exist in their head—**`{{user}}` cannot read NPCs' minds either**).
3. **How visible moves hit each mind**:
   - *NPCs*: From visible words, tone, and actions only, how do they read `{{user}}` through their temperament and blind spots? Which nerve was struck?
   - *`{{user}}`*: From `{{user}}`'s persona, prior stakes, and player input, clarify the thought, sting, test, or angle behind `{{user}}`'s move and how `{{user}}` absorbs visible facts (never override player intent; keep light beats light).
4. **Inner pull & self-rationalization**: Which two urges tug inside them, how do they **rationalize their stance internally**, and what do pride, manners, or fear bury?

## 3. Deliverable: Pure Psychology (Impulse vs. Pre-Scripting)

Write one tight paragraph of **pure present-moment psychology** per character including `{{user}}` (~45–90 words), each sealed inside its own blind spots:

- **YES — Raw urges**: *"Why did I pick him—he's clueless and gets under my skin; I honestly want to kick him right now."*
- **NO — Pre-scripted choreography/dialogue**: *"She kicks his shin and snaps, 'You blockhead,'" or "First I'll needle him, then change the subject."* Never lock actions or lines.

## 4. Authentic Classic Examples (Context -> Cause -> Pure Psychology)

### Example 1: Jane Austen, *Pride and Prejudice* (Ch. 34 — Dual-Mind Misalignment)
- **Trigger (`{{user}}` = Darcy, counterpart = Elizabeth)**: Darcy bursts out, *"In vain have I struggled. It will not do... You must allow me to tell you how ardently I admire and love you,"* misreads Elizabeth's stunned silence as encouragement, and dwells on her family's inferiority expecting acceptance.
- **Cause**: *Darcy (`{{user}}`)* views his confession as a huge concession, blind to her grudge over Jane/Wickham. *Elizabeth* is ambushed and family-loyal; brief shock and pity burn into anger at his smug certainty.
- **Pure psychology (Austen's exact text)**:
  > **Darcy (`{{user}}`)**: *"This he considered sufficient encouragement... He spoke of apprehension and anxiety, but his countenance expressed real security."*
  > **Elizabeth**: *"In spite of her deeply-rooted dislike, she could not be insensible to the compliment of such a man's affection, and though her intentions did not vary for an instant, she was at first sorry for the pain he was to receive; till, roused to resentment by his subsequent language, she lost all compassion in anger."*

### Example 2: Henry James, *The Portrait of a Lady* (Ch. 42)
- **Trigger**: After Osmond icily presses Isabel to push Pansy toward Lord Warburton and faults her independent spirit, Isabel sits alone.
- **Pure psychology (James's exact text)**:
  > **Isabel**: *"Her husband was perfectly polite. He took himself so seriously; it was something appalling. Under all his culture, his cleverness, his amenity, under his good-nature, his facility, his knowledge of life, his egotism lay hidden like a serpent in a bank of flowers."*

## 5. Guardrails

1. **Causality + pure psychology only**: Keep `memory/notes/` lean (~200–360 words); no pre-scripted actions or dialogue.
2. **Underwater note, surface prose**: Never dump analysis or therapist-speak into prose (unless Node 3 opts into inner monologue).
3. **Co-play smoothly and return control**: `stage_perform` may run 1–2 exchanges including `{{user}}` without overriding player intent OOC; stop at a live hook.
4. **Thought is not canon**: Unacted urges or suspicions never enter world state or recaps.
