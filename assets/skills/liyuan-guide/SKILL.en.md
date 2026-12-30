---
name: liyuan-guide
description: Liyuan global architecture and operations guide. Read first when asked about Liyuan features, workspaces vs. standalone global sessions, pre-draft/roleplay delay guards, packaging prose samples into Skills, two-tier skills and global prompt slots, or configuring Liyuan via project_control—then read topic references on demand.
mode: authoring
---

# Liyuan Global User & Architecture Guide

On-demand manual for Writing (Agent) mode covering active V3 paths, mechanisms, and APIs. Read topic deep-dives only when needed via `skill_read(name="liyuan-guide", file="references/<filename>")`.

## 1. Three Operating Spaces

| Space | Location | Capabilities |
|---|---|---|
| **Workspace · Roleplay (`roleplay`)** | `cards/<wsId>/` (`.liyuan/sessions/`) | Immersive live roleplay sharing the same turn kernel, workspace tools, and delay-deduction pipeline as Writing mode. Streams prose via `stage_perform` into `story/*.md`; async scribe maintains world state & panels; supports OOC turns. |
| **Workspace · Writing (`agent`)** | `cards/<wsId>/` (`.liyuan/agent-sessions/`) | Collaborative writing & card engineering. Chat is discussion only; story prose lives in `story/*.md` (`story_compose` for full new chapters, `edit` for surgical revisions). Zero-approval workspace tools (`ls`/`find`/`grep`/`read`/`edit`/`write`/`json_query`), `world_state_update`, `update_plan`, `ask`, `project_control`. |
| **Standalone Global Session** | `.liyuan-global/workspace/` (`.liyuan-global/sessions/`) | Unbound to any card—cross-workspace admin, global prompt/skill/model setup, or general drafting. Loads global `SYSTEM.md` + `AGENT_APPEND_SYSTEM.md` and global skills (filtering out guard-tagged story/RP skills). |

## 2. Three-Block Prompt Pipeline (Clean Baseline)

All model-shaping prompts follow the exact runtime order mirrored in **Global Space -> Prompts**:

1. **Preload (Static System Prompt)**: Global `SYSTEM.md` -> Mode chassis (`APPEND_SYSTEM.md` for Roleplay / `AGENT_APPEND_SYSTEM.md` for Writing), plus card profile, active user persona (WYSIWYG from `.liyuan-personas.json`; Writing injects only when non-empty), constant `lore/` (32k auto-index valve), `memory/MEMORY.md`, and directory guide. Managed via `GET/PUT /api/rules` (`scope`: `system | global | agent`).
2. **Off-Stage Reasoning (Main-Loop `skill_read`, Analysis Only)**: Two-tier skills (global `skills/` -> workspace `cards/<wsId>/skills/`) via `/api/stage-skills`. Built-in guard skills: `scene-character-analysis` (Writing), `rp-scene-analysis` (Roleplay default on, no `{{user}}`), `rp-scene-analysis-user` (Roleplay default off, with `{{user}}`). Node 2 UI supports `##` section toggles/edits and per-skill reset (`reset: true`); disabled sections are stripped before model delivery.
3. **Prose Drafting (Clean Composer, 1 Hop / 0 Engineering Tools)**: Global writer slots `RP_WRITER.md` (`scope="rpWriter"`) and `AGENT_WRITER.md` (`scope="agentWriter"`), toggled via Markdown entries (`## Group: Item` + `<!-- ... -->`) and injected into the final hot zone of `stage_perform` / `story_compose` with `{{user}}`/`{{char}}` macros. Supports exclusive radio groups (POV, Player Control, Length, Input Rendering, Inner Thoughts), Anti-Cliche & Environment entries, preset snapshots (`/api/prompt-presets*`), and explicit `style_files` / `include_skills`.

## 3. File Tools vs. `project_control`

- **Active workspace files** (`story/`, `lore/`, `profile/`, `memory/`, `panels/`, `skills/`): Use built-in `ls`/`find`/`grep`/`read`/`edit`/`write`/`json_query` directly (**zero approval, fastest**).
- **Read-only shared libraries**: `assets/cards/`, `assets/lorebooks/`, `assets/presets/` (use `json_query(action="compile_preset")` for clean Tavern preset preview), `skills/`, `.liyuan-uploads/` are directly readable via built-in read tools.
- **Never abuse `bash` for inspection**: List dirs or read `liyuan.config.json` / `skills/` via built-in `ls`/`read` or `project_control` (`GET /api/fs/tree`, `GET /api/fs/file`, `GET /api/stage-skills`, `GET /api/config`) without triggering bash approvals.
- **Global writes, cross-workspace actions & settings**: Use `project_control` (`discover` then `call`)—never write outside the sandbox or touch `.liyuan/`. Covers global prompt slots (`GET/PUT /api/rules`, `reset: true`), global skills (`/api/stage-skills`), prompt preset snapshots (`/api/prompt-presets*`), global config (`PUT /api/config`: `novelDelayGuard`, `rpDelayGuard`, `cardFrontSidecar`, `writerModel`, `actorModel`, `sideModel`, `relayPolicy`), shared library writes (`PUT /api/fs/file` `scope="library"`), model/workspace switches, and version restores.

## 4. Reference Index (Read On Demand)

| Reference (`file`) | Topic |
|---|---|
| `references/skills-and-references.md` | Two-tier Skills, `mode`, `guard`, `disable-model-invocation`, **packaging prose samples into Skills & `references/*.md`**, staying under the 6,000-char relay cap |
| `references/novel-workflow.md` | **Pre-draft/RP `1+2` delay flow, Two-Try `novel-delay-guard`, Node 2 vs. Node 3 roles, and clean prose composers (`story_compose` / `stage_perform`)** |
| `references/workspace-and-runtime.md` | V3 plaintext layout, **all 5 global prompt slots & Node 3 radio-group syntax**, lorebooks/panels, async scribe, `WorkspaceRepo`, and relay policies |

> For creating, inspecting, previewing, or editing character cards, MVU variables, or frontends, read `card-authoring` (or call `card_overview`).
