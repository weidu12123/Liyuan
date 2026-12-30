---
name: scene-character-analysis
description: Trigger before drafting a new chapter, designing multi-character clashes and subtext, unpacking hidden motives, or preventing OOC drift, omniscience leaks, dumbed-down rivals, and blowing through major factions in one chapter (including brief prompts like "continue / write the next chapter" or quiet scenes needing psychological undercurrent).
guard: new-story
mode: authoring
---

# Pre-Draft Reverse-Deduction, Character Psychology & Scene Analysis

Before creating a new chapter, run **lore/outline reverse-deduction** and **character friction analysis**, save the note to `memory/notes/NNN-Title.md`, then call `story_compose` (read lore and your note auto-share).

**Core rule: Keep analysis underwater; write only the surface.** Never pre-draft prose or leak analytical labels/spoilers into narration.

## 1. Reverse-Deduce from Lore & Outline (Anchor the Iceberg)

Reverse-deduction is causal calibration: **precisely because the underwater world (or outline) stands as it does, what must realistically happen here?**

1. **Check the iceberg first**: Read relevant lore (factions, cast, rules/debts) and any outline (follow outline if present, else lore). Never invent unmoored filler.
2. **Apply "Precisely because..., right now..."**: Deduce the real weight behind today's small event, how far each actor moves, and what they dare not do yet; if outlined, plant quiet causes for later turns.
3. **Protect scale & pacing**: Never burn an arc-scale struggle in one chapter or dumb down rivals. State one **state shift (A -> B)** (obstacle hit, bluff probed, small thaw) and one **chapter ceiling** (secrets/fractures kept underwater).

## 2. Draw Cognitive Isolation Walls

Analyze only **2–4 key characters** entering this scene, isolating personal knowledge from global lore:

- **Evidenced knowledge**: Only what they directly saw, heard, or were told—never convenient "intuition" leaking lore secrets.
- **Blind spots & misreads**: What they do NOT know and how that skews their read. Smart characters fail from info gaps, pride, incentives, or time pressure—never lowered IQ.
- **Entry carryover**: Unresolved injury, fatigue, debt, guardedness, or anger from the prior chapter.

## 3. Four Concrete Levers (No Abstract Mood Labels)

Replace vague adjectives ("angry / conflicted / calm") with four playable levers:

1. **Concrete objective**: A tangible goal right now ("get rid of this guest," "test their backing," "escape intact"—not "wants respect").
2. **Forbidden truth**: The exact word, admission, or fact they **refuse to say aloud**. Sealing the mouth creates subtext.
3. **Inner pull & self-rationalization**: Which two urges pull against each other, and how do they **justify scheming, stubbornness, or cruelty** internally? Antagonists must be self-consistent.
4. **Signature defense & surface shield**: Each character's unique coping habit (hyper-politeness, citing rules, third-party needling, trivia, silence—no duplicate tics), plus one **ordinary topic, prop, or courtesy** as a shield.

## 4. Rough Interaction Beats (Blocked -> Pivot)

Outline 3–5 beats (1–2 lines each): **move -> block/read -> leverage shift.** Pivot tactics when blocked (charm -> reframing -> indirect needle -> bait -> silence). Keep rough edges: non-answers, awkward pivots, interruptions, missed probes.

## 5. Two-Way Authentic Classic Examples (Note <-> Surface Prose)

### Example 1: Polite Group Friction (Jane Austen, *Pride and Prejudice*, Ch. 8)
**Excerpt:**
> "Miss Eliza Bennet," said Miss Bingley, "despises cards. She is a great reader, and has no pleasure in anything else."
> "I deserve neither such praise nor such censure," cried Elizabeth; "I am not a great reader, and I have pleasure in many things." ...
> "All this she must possess," added Darcy [on 'accomplished women'], "and to all this she must yet add something more substantial, in the improvement of her mind by extensive reading."
> "I am no longer surprised at your knowing only six accomplished women. I rather wonder now at your knowing any."

**Note:** *Ceiling*: Decorum forbids open rudeness. *Miss Bingley* frames Elizabeth as a dull bluestocking without admitting jealousy, using "accomplished women" as a shield. *Darcy* adds "extensive reading," undercutting her trap. *Elizabeth* turns their inflated standard back with mock wonder. Zero narration states "jealous."

### Example 2: Forbidden Truth (Ernest Hemingway, *Hills Like White Elephants*, 1927)
**Excerpt:**
> "It's really an awfully simple operation, Jig," the man said. "It's not really an operation at all." ...
> "Would you please please please please please please please stop talking?" ...
> "But I don't want you to," he said, "I don't care anything about it." "I'll scream," the girl said. ...
> "Do you feel better?" he asked. "I feel fine," she said. "There's nothing wrong with me. I feel fine."

**Note:** *Shift*: A (polite companions) -> B (she puts on a chilling mask). *Ceiling*: Never say "abortion" or "baby"; never openly break up. *Man* mistakes grief for fear of surgery, pressuring via contradictory phrasing while hiding "I don't want responsibility." *Jig* refuses to beg until the train cuts them off and she snaps back into "I feel fine."

> For **smiling-knife politics**, **13-beat interrogation pivots**, or **family ambushes**, read `skill_read(name="scene-character-analysis", file="references/more-examples.en.md")`.

## 6. Guardrails

1. **Levers only**: Keep `memory/notes/NNN-Title.md` compact (~220–450 words); never pre-draft prose or dialogue.
2. **Blueprint, not checklist**: Follow live character inertia; let questions hang and probes miss.
3. **No therapist-speak**: Never let characters diagnose their own trauma or subtext aloud; let actions, pauses, and props carry the "why."
4. **Plans are not canon**: Unwritten note ideas never enter world state or recaps.
