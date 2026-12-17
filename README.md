# Hive: Claude, Codex and Gemini as one team

Hive connects the three AI coding CLIs you already pay for. They share **one memory and one task board**, they **take over from each other** when one hits its usage limit or token budget, and they **review each other's work**.

```
          ┌──────────── you: hive CLI or web dashboard ────────────┐
          │                                                        │
          ▼                                                        ▼
   ┌─────────────┐   picks an available AI, hands over on limits   ┌──────────────┐
   │ orchestrator│ ─────────────────────────────────────────────▶ │ claude / codex│
   └─────────────┘ ◀──── HANDOFF block (what's done, what's next) │   / gemini    │
          │                                                        └──────┬───────┘
          ▼                                                               │ MCP tools
   .hive/  tasks.json · memory.json · usage.json · runs/   ◀─────────────┘ (memory, tasks,
           (the single shared brain: plain JSON in your project)             ask a teammate)
```

## How it works

| You asked for | How Hive does it |
|---|---|
| Log in to all three | Each AI runs through its **official CLI**, so it uses your existing subscription login (`claude`, `codex login`, `gemini`). No API keys. |
| Shared memory and tasks | `.hive/` in your project holds the tasks, memory, and each task's history and handoffs. Every prompt includes the memory, and every AI gets MCP tools to read and write it while it works. |
| Pick up where the other stopped | Every AI ends with a `## HANDOFF` block (status, summary, next steps, facts to remember). The next AI receives the task history, the latest handoff, and the partial output if the previous one was cut off. All of them work in the same folder, so the files themselves carry over too. |
| Switch on token use and limits | Hive tracks tokens per AI per day from each CLI's own usage report. When an AI reaches its `dailyTokenBudget`, or its output says it hit a usage limit, Hive puts it on cooldown (using the reset time from the error message when there is one) and moves to the next AI. An AI that isn't logged in is flagged and skipped. |
| Correct each other's work | After an AI finishes, a **different** AI reviews the actual changes and returns `APPROVE` or `CHANGES_REQUESTED` with specifics. The worker fixes them and the reviewer checks again, for up to `maxRounds` rounds. |
| Call on each other | The `hive_ask_agent` MCP tool lets any AI ask another one a question mid-task. Nesting stops at depth 3. |

## Setup

```bash
# 1. The three CLIs (skip any you don't use):
npm install -g @anthropic-ai/claude-code @openai/codex @google/gemini-cli

# 2. Log in to each one once (uses your subscriptions):
claude          # then type /login
codex login
gemini          # choose "Login with Google"

# 3. Install Hive (from this folder):
npm link        # makes the `hive` command available

# 4. In the project you want the team to work on:
cd ~/my-project
hive init       # creates .hive/ and wires the MCP server for all three
hive login      # shows installed / logged in / ready for each AI
hive connect    # optional: adds the shared memory to your normal interactive claude/codex/gemini chats too
```

## Use it

```bash
hive ui                                   # dashboard at http://localhost:4321

hive add "Add input validation to the signup form" --desc "Email + password rules, show errors inline"
hive run t_ab12cd                         # best available AI builds it, another reviews
hive run t_ab12cd --agent codex           # choose who starts
hive next                                 # run the next todo task
hive show t_ab12cd                        # full history: who did what, handoffs, reviews

hive ask "Is our auth flow vulnerable to CSRF?"    # any AI with quota answers
hive remember "We use pnpm, never npm"            # every AI sees this from now on
hive memory auth                                  # search memory
hive status                                       # tokens today, cooldowns, who's free
hive reset-limits                                 # after logging back in or a reset
```

## Configuration (`.hive/config.json`)

```jsonc
{
  "order": ["claude", "codex", "gemini"],   // who gets work first
  "strategy": "order",                      // or "most-budget-left" to spread usage
  "review": { "enabled": true, "maxRounds": 2 },
  "cooldownMinutes": 60,                    // used when a limit message has no reset time
  "timeoutMinutes": 30,
  "agents": {
    "claude": {
      "command": "claude",
      "args": ["-p", "--output-format", "json", "--permission-mode", "acceptEdits",
               "--mcp-config", "{mcpConfig}", "--allowedTools", "mcp__hive"],
      "dailyTokenBudget": 3000000,
      "enabled": true
    }
    // codex, gemini …
  }
}
```

The prompt is always sent on **stdin**. If a CLI changes its flags in a future version, edit `args` here; no code change is needed. To pin a model, add it to `args` (for example `"--model", "opus"`).

### Permissions
By default, the AIs may edit files in your project without asking (`acceptEdits` for Claude, `--full-auto` for Codex, `--yolo` for Gemini), because nobody is there to click "allow" during an automated run. Use Hive on a git-tracked project so you can review and revert. For a stricter setup, change those flags in `config.json`.

## MCP tools every AI gets

`hive_memory_search`, `hive_remember`, `hive_task_list`, `hive_task_get`, `hive_task_add`, `hive_task_note`, `hive_agents`, `hive_ask_agent`

## Tests

```bash
npm test
```
Stand-in CLIs print the real Claude, Codex and Gemini output formats. They cover: Claude hits a limit, Codex takes over, Gemini asks for a fix, Codex fixes it, Gemini approves. Also: skipping an AI that isn't logged in, budget-based switching, every AI out, the MCP server, and the dashboard.

## Notes and limits

- Hive runs one task at a time per command. To work in parallel, run several `hive run` commands on different tasks. The `.hive` files are lock-protected.
- Token counts come from each CLI's JSON output. When a CLI doesn't report usage, Hive estimates (characters ÷ 4).
- Subscription limits aren't published in tokens, so `dailyTokenBudget` is your own soft cap. Hard limits are caught from the error messages themselves.
- Zero dependencies; needs Node 18+.
