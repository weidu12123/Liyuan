**English** · [简体中文](README_zh.md)

# Liyuan (梨园)

**An Agent-native Role-Play & Creative Writing workspace, bringing coding-agent superpowers to interactive fiction.**

📖 **[Documentation](https://docs.liyuan.pro)** · 🚀 **[Releases](https://github.com/weidu12123/Liyuan/releases)** · 🌐 **[Website](https://docs.liyuan.pro)**

![Liyuan Main Interface](docs/images/home.png)

---

## What is Liyuan?

**Liyuan** (梨园) is an Agent-native Role-Play and Long-Form Writing platform. By reimagining coding-agent primitives—transparent plaintext workspaces, unified turn kernels, scoped version history, on-demand skills, and sandboxed tools—for creative storytelling, Liyuan eliminates context bloat, setting drift, black-box card blobs, and vendor lock-in.

---

## The RP Paradigm: Coding Agent Primitives Reimagined

Liyuan's core architecture translates proven software engineering agent paradigms directly into roleplay mechanics:

| Coding Agent Primitive | Liyuan RP Equivalent | Description |
|---|---|---|
| **Workspace / cwd** | **Isolated Card Space** | One directory per character card, isolating assets, sessions, memory, and state |
| **Code** | **Story Prose** | The narrative text treated as living creative output |
| **Edit / Patch** | **In-Place Targeted Revisions** | Surgical prose edits and adjustments without regenerating entire paragraphs |
| **Grep / Search** | **Text & Lore Retrieval** | On-demand search across lorebooks and past chapters without bloating context |
| **Rewind / Checkpoint** | **Branch Rollback & Revision** | Non-destructive story branching and checkpoint restore for alternate storylines |
| **Context Compaction** | **Narrative Compaction (Story Recap)** | Summarizing past chapters into faithful story recaps while keeping recent prose pristine |
| **Cross-Session Memory** | **Card-Level Memory & Forgetting** | Per-card consolidation across sessions with synchronized physical forgetting |
| **Permission Gate** | **Narrative Fork Decision Cards** | Interactive decision prompts (`ask` tool) at crucial plot junctures for user choice |
| **SYSTEM / Prompts** | **Three-Block Prompt Pipeline** | Transparent 3-node prompt architecture (Preload → Reasoning Skills → Clean Prose Drafting) with preset snapshots |

---

## Key Capabilities

### 1. Advanced Memory Architecture
- **Pristine Context & Narrative Compaction**: The harness deterministically filters intermediate thought processes and noise, compiling lengthy dialogues into coherent story recaps.
- **Real-Time State Ledger & Cast Roster**: A sidecar ledger automatically tracks in-universe time, locations, items, and character presence to prevent setting drift across turns.
- **On-Demand Lorebook Retrieval**: Worldbooks and knowledge bases remain outside the active prompt window until the model explicitly queries them, keeping the context window light and focused.
- **Card-Level Cross-Session Memory & Physical Forgetting**: Session debriefs automatically merge into persistent card memory; deleting a conversation physically triggers true forgetting of associated facts.

![Character Profile & Cast Roster](docs/images/character-detail-roster.png)

### 2. High Customizability & Co-Creation
- **V3 Plaintext Workspaces & Dual Modes**: Each imported character card unpacks into a clean plaintext project (`profile/`, `greetings/`, `lore/`, `story/`, `memory/`, `panels/`, `ui/`, `scripts/`, `skills/`). Switch seamlessly between **Roleplay** and **Writing (Agent)** modes in the same workspace—or launch **Standalone Global Sessions** unbound to any workspace.
- **Three-Block Prompt Pipeline & Preset Snapshots**: Transparent 3-node prompt architecture (**1. Preload** `SYSTEM.md` + mode slot → **2. Off-Stage Reasoning** `skill_read` → **3. Clean Prose Drafting** `RP_WRITER.md` / `AGENT_WRITER.md`) with named preset snapshots (`~/.liyuan/agent/prompt-presets/`), 32k auto-indexing safety valve for large constant lorebooks, and neutral SillyTavern preset reference compilation (`assets/presets/`).
- **Collaborative Card Studio & Sandbox**: Built-in form view, live HTML/regex sandbox preview, and CLI/Web control allow you and the Agent to co-author, debug, and export cards losslessly.

![Split-view Card Studio](docs/images/card-studio.png)

### 3. Portability & Zero Vendor Lock-In
- **Physically Portable Card Spaces**: Each card is an independent workspace containing its own sessions, state, and memory. Simply copy the card folder across machines and pick up right where you left off.
- **Universal Format Support**: Full interoperability with standard Tavern / Character Card V2 & V3 formats, lorebooks, and chat histories without platform restrictions.
- **Transparent Local File Storage**: All data is saved as plain text JSON and Markdown. Zero black-box databases—effortless backup, versioning, and inspection.

### 4. Deep User Immersion
- **Interactive Plot Junctions**: At pivotal narrative moments, the Agent uses the `ask` tool to present branching choices and free-form inputs, co-authoring the story with you.
- **Intent-Driven Prose Editing**: Request subtle adjustments or line replacements directly, eliminating the need to discard and regenerate entire paragraphs.

---

## Quick Start

> For complete visual guides and interface walkthroughs, see the **[Liyuan Documentation (docs.liyuan.pro)](https://docs.liyuan.pro)**.

### Requirements
- **Node.js ≥ 22**
- Any OpenAI-compatible API key (e.g., DeepSeek, OpenAI, Claude via proxy, etc.)

### Running Locally

```bash
# Copy example configuration files
cp liyuan.agent.example.json liyuan.agent.json
cp liyuan.config.example.json liyuan.config.json

# Edit liyuan.agent.json to set your apiKey, baseURL, and model ID

# Install dependencies and start
npm install
npm run web:build    # Build frontend (can be skipped if web/dist already exists)
npm run web          # Launch server
```

- **Windows**: Double-click `start.bat`
- **Linux / macOS**: Run `chmod +x start.sh && ./start.sh`
- Open `http://127.0.0.1:7620` in your browser.

> **Security Note**: Port 7620 does not enforce authentication by default. Do not expose it directly to the public internet without a reverse proxy and authentication layer.

---

## Deployment

### Docker Compose

```bash
git clone --depth 1 https://github.com/weidu12123/Liyuan.git && cd Liyuan
docker compose up -d --build
```
Data and configurations persist in local mapped volumes.

You can also use prebuilt multi-arch images directly from GHCR without building from source:

```bash
mkdir -p liyuan && cd liyuan
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/weidu12123/Liyuan/master/deploy/compose.ghcr.yml
docker compose up -d
```

---

## Architecture & Development

```
Kernel Layer    src/kernel/                 Unified turn loop, plugins, ledger, sandboxed native tools
Domain Layer    src/                        V3 workspaces, 3-block prompt presets, lore, memory, worldlines, workspace-store
Web & CLI Layer server/ + web/              HTTP/WS orchestration, in-process control bus, CLI REPL & React Web UI
Runtime Core    packages/@liyuan/*          Vendored agent runtime, provider streams, and tool primitives (MIT)
```

Running unit tests:
```bash
node --test test/*.test.ts
```

---

## License

- The main project is licensed under the **[PolyForm Noncommercial 1.0.0](LICENSE)** license: Free for personal and non-commercial use, modification, and distribution. Any commercial use requires prior authorization from the author.
- Core agent modules are derived from [pi](https://github.com/earendil-works/pi) (MIT License), maintaining all original copyright notices.

---

## Community & Links

- **Documentation**: [docs.liyuan.pro](https://docs.liyuan.pro)
- **Community Forum**: [linux.do](https://linux.do)
