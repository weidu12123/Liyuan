---
name: card-authoring
description: V3 Character Card authoring, editing, and frontend craft manual. Covers the 5 pillars of a card, profiles & worldbooks, greetings, MVU variable kits, responsive dual-theme HTML frontends and templates, plus the card_overview / card_check / card_preview QA loop. Read when creating or editing cards, MVU rules, or status bars.
mode: authoring
---

# V3 Character Card Authoring & Editing Manual

Liyuan V3 uses a **plaintext workspace** (`cards/<wsId>/`): every card unpacks into editable plaintext files that take effect immediately on save and pack back 100% losslessly into standard Tavern PNG / JSON cards. Edit workspace files **directly with built-in `read` / `edit` / `write` / `ls` / `grep`** (no `bash`), backed by 4 dedicated tools: `card_create`, `card_overview`, `card_check`, and `card_preview` (real browser screenshot & DOM check).

## 1. Five Pillars of a Complete Character Card

| Pillar | Path | Responsibility | When Needed |
|---|---|---|---|
| **1. Metadata & Profile** | `card.json`, `cover.png`, `profile/*.md` | Name/author/tags/cover; `description.md`, `personality.md`, `scenario.md`, `mes_example.md`, `creator_notes.md`. | **Every card** (can combine with constant lore). |
| **2. Worldbook (Lore)** | `lore/card/book.json`, `lore/card/*.md` | Constant (`constant: true`) world overview, rules & main cast; keyword (`constant: false`) NPCs, locations, factions & events. | **Most cards**; main storage for medium/large worlds. |
| **3. Greetings** | `greetings/00-default.md` (first sorted), `01-*.md`… | Opening message & alternates; anchors scene in one beat and hands control to the player. | **Every card** (`ls greetings/` first before editing). |
| **4. MVU Variables** | `[initvar]` + `[mvu_update]` in `lore/card/`, optional `scripts/*.js` Zod schema | Tracks dynamic numbers/state (time, place, affection, items, quests) updated by Liyuan scribe or Tavern MVU. | **Optional**: use for stat-driven cards; skip for pure literary cards. |
| **5. Frontend & Scripts** | `ui/rules.json`, `ui/*.html`, `scripts/manifest.json`, `scripts/*.js` | Display regexes turn placeholders/tags into HTML status bars/cards/openings; prompt regexes hide `<UpdateVariable>`. | **Optional**: requires visual QA via `card_preview`. |

> `panels/` is Liyuan-only (not exported to Tavern PNGs). Keep all Tavern-portable assets in the 5 directories above.

### Quick Archetypes
- **Single-Character Literary Card**: `card.json` + `profile/description.md` & `mes_example.md` + `lore/card/` (constant) + `greetings/00-default.md`.
- **Multi-Character / Large World**: Above + layered `lore/card/` (overview/roster constant; detailed NPCs/places/factions keyword-triggered with crisp `keys`) + alternate greetings.
- **MVU Status-Bar / Interactive Card**: Above + full MVU kit (`[initvar]` + `[mvu_update]` + variable spec) + `ui/rules.json` (`<StatusPlaceHolderImpl/>` display + prompt-hide rules) + `ui/01-status.html` + trailing `<StatusPlaceHolderImpl/>` in default greeting.

## 2. Standard Workflow

### Creating a New Card
1. **Lock blueprint**: Confirm archetype, cast, world scale, MVU needs, and UI style; clarify ambiguous preferences first.
2. **Scaffold**: Call `card_create(name, first_mes, ...)`; switch workspace via `project_control` if needed before populating other dirs.
3. **Read references per module**: Call `skill_read(name="card-authoring", file="references/<file>")` before writing `profile/`, `lore/card/`, `greetings/`, `ui/`, `scripts/`.
4. **Lint & visually inspect**: Run `card_check` (0 errors). For any HTML/CSS/JS UI or regex, **always** run `card_preview` (light theme, dark theme, `390px` mobile width, interactive clicks) and fix all errors/overflows before delivering.
5. **Pack (on demand)**: Call `POST /api/workspaces/pack` via `project_control` to export Tavern PNG/JSON.

### Editing an Existing Card
1. Call `card_overview` to inspect real paths, render chain, variable sources, and lint summary.
2. Read relevant references -> surgical `read`/`edit`/`write` preserving untouched settings -> `card_check` + `card_preview`.

## 3. Topic References (Read On Demand)

### Craft & Templates
| `file` | Topic |
|---|---|
| `references/character-and-world.md` | Anti-resume profiles, lived details, constant/keyword lore splitting, Frontmatter syntax |
| `references/greeting-craft.md` | One-beat grounding, never hijacking `{{user}}`, open hooks, alternate & interactive openings |
| `references/mvu.md` | Liyuan + Tavern dual-compatible MVU checklist & ready-to-adapt YAML/rule/regex/Zod templates |
| `references/frontend-craft.md` | 3 UI wiring patterns, non-generic visual standards, dual-theme/mobile/self-contained QA rules |
| `references/tpl-mvu-status.md` | Self-contained collapsible multi-tab MVU status-bar HTML/CSS/JS skeleton |
| `references/tpl-note-and-opening.md` | Inline prose letter/note card + opening role-selector ritual card skeletons |

### Runtime Specs
| `file` | Topic |
|---|---|
| `references/worldbook.md` | Lore parsing, protocol stripping, and full `lore/` Frontmatter fields |
| `references/greetings.md` | Greeting sorting, macro scope (`{{char}}`/`{{user}}` only), switching |
| `references/ui-regex.md` | `ui/rules.json` schema, display vs. prompt filtering, `$`/`{{match}}` expansion, depth bounds |
| `references/scripts.md` | `scripts/manifest.json`, host shim APIs, and variable scopes |
| `references/preview.md` | `card_preview` parameters, receipt decoding, and render troubleshooting |
| `references/liyuan-runtime.md` | Full roleplay assembly order, async scribe, and EJS runtime |
| `references/export.md` | Tavern PNG/JSON export merge rules and dependency checks |
