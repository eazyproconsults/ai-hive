# Hive: Claude, Codex and Gemini as one team

Hive is an app on your own computer that connects your **Claude**, **ChatGPT (Codex)** and **Google (Gemini)** accounts so they work as one team:

- **Sign in once, in the browser.** Click "Sign in" on each card. No terminal and no API keys: your existing subscriptions are used.
- **One shared memory and task board.** Every AI sees the same tasks, notes and project files, so any of them can pick up where another stopped.
- **Automatic switching.** When one AI hits its usage limit or your daily budget for it, the next one takes over with a handoff note.
- **They check each other.** After one AI finishes a task, a different one reviews it and asks for fixes if needed.

## Get started (no terminal needed)

1. **Install Node.js** (free) from <https://nodejs.org>: choose the **LTS** version.
2. **Download Hive:** on the GitHub page click **Code → Download ZIP**, then unzip it anywhere (for example in Documents).
3. **Start Hive** by double-clicking in the unzipped folder:
   - Windows: **`Start Hive.bat`**
   - Mac: **`Start Hive.command`** (the first time, right-click it → **Open** → **Open**)
   - Linux: `start-hive.sh`

   Your browser opens at **http://localhost:4321**. Keep the small black window open while you use Hive. Closing it stops Hive.
4. On the **Accounts** page, for each AI:
   - **Install** if it says "Not installed" (one click, no admin rights needed).
   - **Sign in.** Click "Open sign-in page", log in, approve. For Gemini (and sometimes Claude), copy the code the page shows and paste it into the card. The card turns green when you're in.
5. Click **+ Project** to create a project (a new folder, or an existing one with your code), then **+ New task**.

### What each sign-in needs

| | Account | How it works |
|---|---|---|
| **Claude** | Claude Pro or Max | Opens claude.ai. Approve, and it finishes by itself. If the page shows a code, paste it into the card. |
| **Codex** | ChatGPT Plus, Pro, Team or Enterprise | Opens chatgpt.com sign-in. Approve, and it finishes by itself. |
| **Gemini** | Any Google account (free tier included) | Opens Google sign-in. After approving, Google shows a code: paste it into the card. |

Don't have a subscription? Each card also has **"Use an API key instead"** (billed per use by that company).

## Using Hive

- **Board:** tasks in To do → Working → In review → Done columns. Click a task to start it, see who did what, read the handoff notes and reviews, or pick which AI starts.
- **Ask the team:** quick questions from the Board. Whichever AI has quota left answers.
- **Memory:** facts every AI gets on every run ("We use Tailwind", "Never touch /legacy"). The AIs add to it themselves too.
- **Watching it work:** while a task runs, its card on the Board shows what the AI is doing right now ("Reading index.html", "Running: npm test", "Editing app.js") and a timer. Click the card, or the green "working" chip at the top, for the full step-by-step feed with a **Stop** button. The **Activity** tab shows the same feed for everything that's running, plus a history of every run and the tokens it used.
- **Settings:** the order AIs are tried in, daily token budgets, and whether reviews are on.

The AIs edit files in the project folder directly, because nobody is there to click "allow" during an automated run. Keep your code in git (or a backup) so you can review and undo changes.

## How it works

```
 Browser (Hive app) ──▶ Hive server on your computer (127.0.0.1 only)
                          │  picks an available AI, hands over on limits, runs reviews
                          ▼
             claude / codex / gemini  (their official CLIs, using your sign-ins)
                          │  shared MCP tools: memory, tasks, ask a teammate
                          ▼
   your-project/.hive/   tasks.json · memory.json · runs/     ← shared brain per project
   ~/.ai-hive/           projects, usage & limits, installed tools, API keys (if any)
```

- **Sign-in** runs each tool's own login (`claude auth login`, `codex login`, Gemini's Google sign-in) in the background. Hive shows you its link and passes your code to it. Your credentials are stored by those tools exactly as if you'd used them yourself. Hive never sees your password.
- **Handoffs:** every AI ends its turn with a `HANDOFF` note (status, summary, next steps, facts to remember). The next AI gets that note, the task history, and any partial output if the previous one was cut off.
- **Limits:** Hive counts each AI's tokens per day from its own usage reports. When an AI reports a usage limit, Hive pauses it until the reset time it gives (or 60 minutes) and moves on.
- **MCP tools** every AI gets: `hive_memory_search`, `hive_remember`, `hive_task_list`, `hive_task_get`, `hive_task_add`, `hive_task_note`, `hive_agents`, `hive_ask_agent`.

## For terminal users

```bash
npm install            # optional: only needed on Windows, for sign-in
npm link               # adds the `hive` command
hive                   # open the app
hive init              # make the current folder a project
hive add "Fix the login bug" && hive next
hive status | tasks | show <id> | ask "..." | remember "..." | memory
```

Advanced settings (command-line flags per AI, timeouts) are in `your-project/.hive/config.json`.

## Development

```bash
npm test
```
The tests use stand-in CLIs that reproduce the real Claude, Codex and Gemini output formats and sign-in flows. They cover failover, reviews, budgets, the MCP server, the web app, and sign-in by link plus pasted code for all three.

Needs Node 18+. The only dependency is `node-pty`, optional and used on Windows for sign-in. It ships ready-built.
