# Mavis-Terminal

A desktop app that **loads Mavis on launch**. It embeds a real coding-agent CLI
(Claude Code or Codex) in a terminal, auto-runs that harness's Mavis command, and
shows a sidebar of your projects. **Click a project** to open a Mavis session
`cd`'d into its directory — each runs in its own **tab**, several at once.

It uses the real CLI on purpose — that's the only thing licensed to use your
Claude **subscription** login. The Agent SDK can't; it needs a pay-per-token API
key.

## Where the sidebar gets its projects

From `<brain root>/projects/_index.md` — one line per project, with each project's
own directory under `projects/<name>/`.

**That whole directory is gitignored, so a fresh clone does not have it**, and the
sidebar will be empty on first launch. That is the expected state, not a bug: your
projects, memories and preferences are yours and never ship with the repo. Run the
setup wizard first (open the brain folder in Claude Code and say `setup mavis` —
see the repo root `README.md`), which seeds `projects/_index.md`. After that the
sidebar fills in, and Mavis adds a row every time you start tracking a new project.

The app only ever **reads** the index to build the sidebar; it does not invent
projects to fill the empty state.

## Prerequisites

- **Node.js** (18+)
- **At least one harness installed and logged in** — Claude Code (`claude login`,
  subscription) and/or Codex. Whichever is on your PATH is what you can select.
- **No C++ build tools needed** — `node-pty` 1.1.0 ships N-API prebuilds that load
  directly in Electron (verified under Electron 33). Visual Studio is *not* required.

## Run (dev)

```sh
cd terminal-app
npm install
npm start
```

Open a project from Projects or Open Folder to create a workspace and start the
selected agent in its directory. The terminal runs the project-aware Mavis skill
command once the CLI is ready. Reopening a project reuses its live agent terminal;
switching tabs preserves files and terminals. Restored workspaces wait for an
explicit open/start before launching an agent.

## Configuration

Effective config is `defaults` <- `MAVIS_*` env vars <- `settings.json` in the
app's userData dir (the file wins, so anything you change in Settings sticks).

| Var | Default | Purpose |
|-----|---------|---------|
| `MAVIS_BRAIN_ROOT` | the parent repo | Brain root; `projects/_index.md` is read from here |
| `MAVIS_HARNESS` | `claude` | Which CLI new sessions launch (`claude` / `codex`) |
| `MAVIS_CWD` | brain root | Working dir the CLI is spawned in |
| `MAVIS_AUTORUN_COMMAND` | per-harness | Command auto-typed on launch; each harness has its own built-in default, so leave it unset unless you genuinely want a custom one |
| `MAVIS_AUTORUN_DELAY` | `1500` | ms to wait after the CLI's first output before auto-typing |
| `MAVIS_PROJECTS_ROOT` | brain root's parent | Where "New project -> create folder" puts new folders |
| `MAVIS_APP_THEME` | `light` | `light` / `dark` |

## WhatsApp

On macOS, the WhatsApp connector adds on-demand reading, monitoring and owner-approved replies for selected chats. Install and register the [WhatsApp connector](../packages/mavis-whatsapp-mcp/README.md), then pair it from **Settings → WhatsApp**.

## Test

```sh
npm test
```

On Windows, `node --test <directory>` does not work; if you invoke the runner
directly, use the quoted glob form: `node --test "test/*.test.js"`.

## Package

```sh
npm run dist       # Windows installer and portable executable in dist/
npm run dist:mac   # Apple Silicon Mac DMG + ZIP, then install and pin to Dock
```

On macOS, `dist:mac` installs the app at `~/Applications/Mavis-Terminal.app` and
adds it to the Dock on first installation. Later builds replace the same app and
keep the existing Dock shortcut. Close Mavis before updating; if installation
finds it running, close it and run `npm run install:mac` to install the completed
build. These are local, unsigned builds, not notarized distribution releases.

Dock launches recover your login-shell PATH so Homebrew, Node version managers,
Claude and Codex are available. The app reads the registered code and memory
roots from Mavis brain-sync configuration, including split-root installations.

## Coding workspace (0.8)

Open folders as project tabs with a Mavis agent terminal. Each project owns its open
Monaco documents, editor groups, file/search/Git views and terminal sessions.
Use Cmd+P for files, Cmd+Shift+P for commands, Cmd+S to save and the terminal +
button to choose Shell, Claude or Codex. Terminal splits can sit below or beside
the editor. The full Mavis navigation remains available.

Unsaved edits are backed up locally. Saves detect disk changes instead of silently
overwriting an agent's edits. Workspace state migrates existing session tabs and
retains their launch directories. Restored terminal definitions wait for an
explicit start; restarting the app does not resume an old live process.

Project tabs match saved Projects colours. File, folder and project menus provide
Reveal in Finder and Copy Full Path; file menus also offer Copy Relative Path,
Rename and Move to Trash. Projects without a local folder ask you to choose one.

Run `node_modules/.bin/electron scripts/workspace-smoke.js` for an isolated
two-project editor/real-PTY/render check. Set MAVIS_SMOKE_MAIN to the packaged
app.asar/src/main.js path to check packaged assets. Generated screenshots are in
design-proposals/build-verification. These checks do not modify user projects. Use `MAVIS_WORKSPACE_PERF=1
MAVIS_SMOKE_QUIT=1 node_modules/.bin/electron scripts/workspace-smoke.js` on one
line for five projects, fifty documents, ten real terminals, twenty project
open/close cycles and the normal quit path.

The Mac installer retains the previous bundle at the printed backup path for
rollback, keeps the same bundle identity and preserves one Dock shortcut.

## Notes / known rough edges

- **First launch in a new folder**: the CLI may show a "trust this folder?"
  prompt. Autorun waits for a ready CLI prompt; answer the trust question
  before continuing.
- A project with no local folder opens a folder picker and remembers the choice
  on this machine.
- The Mac workspace uses bundled editor workers and supports offline startup.
  Windows retains its path/shortcut adapters; its packaged build needs a separate
  platform walkthrough before claiming Windows visual parity.

## Freelance workspace

Freelance includes Leads, Quotations, Invoices, Receipts, Clients, Tasks and Money.
Client records support duplicate checks for Discover, and imported Leads retain
source evidence with validation pending. Billing documents and record backups
stay local unless you export them.

Isolated unpackaged fixtures using `MAVIS_TEST_USER_DATA` run hidden by default,
without a Dock/taskbar entry, test toast popups or audio. They can paint and
capture screenshots in the background; native focus and visible dialogs require
a separately requested foreground check.

## Lead hunter — Discover

Freelance opens the pixel office. Click Discover, enter a goal and state/region,
choose industry, city, website/contact observations and source preferences, then
submit. Tasks run one at a time. Review the saved observations and select **Add to
Leads**; imported records start as New with validation pending. Existing Leads and
Clients are checked for duplicates. Possible matches require acknowledgment.

Discover uses the installed Codex CLI and its ChatGPT login, with a separate
read-only search worker. The verified native-search path for this CLI build uses
`gpt-5.5` and `standalone_web_search`; incompatible CLI builds fail explicitly.
It does not switch to API-key billing. Account usage limits still apply.
The agent menu includes a Model field and remembers the selection locally.
Each submitted task keeps its own model through retries, pause/resume and app
restart; older tasks retain GPT-5.5. Unavailable choices are disabled and never
silently replaced. With the currently verified CLI/login, GPT-5.5 and GPT-6.1 Sol
can run Discover. GPT-6.1 Sol uses a verified direct-web namespace setting while
Code Mode host and shell stay disabled. Other catalog models remain unavailable
until search-only compatibility is checked; GPT-5.4 was rejected for ChatGPT
authentication.
Public pages are independently fetched to corroborate observations; missing or
ambiguous contacts stay empty. Industry and location filters require matching
source wording; stricter source preferences reject unclassified sources.
Targeted email or no-website filters can return zero results when public sources
do not provide enough evidence. A website marked not observed means it was not
seen in the searched sources; it does not prove that no website exists.

Jobs, completed batches, candidates and import provenance remain in this Mac's
app data; the Freelance backup includes them. Navigation and closing the Mac
window keep tasks alive while the app remains running, awake and online. Quit
and sleep pause unfinished work; Resume continues from saved batches. Pausing
office animation affects only presentation. Discover currently fails closed on
Windows until process-tree isolation is verified.

Requests are bounded: 1–500 businesses requested (default 50), ten candidates
per batch, at most ten batches or fifteen minutes per task, and two minutes per
batch. A task may finish with fewer results. Authentication/quota waits require
Resume after recovery; transient network failures have bounded retries.

Verification without provider calls:

```sh
node --test test/lead-hunter-*.test.js test/leads-store.test.js
node_modules/.bin/electron scripts/workspace-hunter-smoke.js
node_modules/.bin/electron scripts/workspace-hunter-lifecycle-smoke.js
```

A separately authorized live one-batch check writes only temporary fixture
records and can retain its evidence at the specified output path:

```sh
MAVIS_HUNTER_LIVE=1 MAVIS_HUNTER_LIVE_OUTPUT=/tmp/hunter-live.json node scripts/lead-hunter-live-smoke.js
```

Pixel Office artwork is 2dPig's original CC0 pack. Licence, source provenance and
original pixels are bundled under `src/renderer/assets/lead-hunter/`. Motion is
implemented with translations, mirrored poses and small bobs; the pack does not
contain authored walking frames.



## Lead hunter — Validate

Click Validate in the office to choose existing Discover candidates, a goal,
model and industry/location/website/public-contact criteria. Candidate search
and result queries return25 rows per page; selections persist across pages and
searches. Each task accepts1–100 distinct candidates and joins the same saved
FIFO as Discover. Tasks never run overlapping model workers.

Checks save historical Passed / Needs review / Failed results with acquired
public evidence. Missing or ambiguous evidence stays Unknown. No observed
website does not prove website absence; public email association does not prove
deliverability. Current local duplicate checks exclude the candidate's own
imported Lead. Validation does not update original candidates, Leads or Clients.
Partial/cancelled tasks retain checked results and identify unfinished targets.

Existing version1 hunter files migrate in memory and retain their IDs/models;
the next store write retains the old backup. Version2 tasks require an explicit
saved model and fail closed if it is missing. Freelance backups include the
validation task inputs and result history. Storage/task limits still apply;
pagination does not promise unlimited storage or discovery throughput.

Source verification includes controlled runner transcripts,2000-candidate
paging/selection,100-target queue batching, mixed-task cancellation/recovery and
hidden Electron UI fixtures. No fresh live Validate provider run or packaged
installation has been performed.

```sh
node --test test/lead-hunter-validation*.test.js test/lead-hunter-pages.test.js
node_modules/.bin/electron scripts/workspace-validation-smoke.js
```


## Lead hunter — Enrich

Click Enrich to research businesses whose latest submitted Validate task has a
Passed result. Search/pick25 rows per page, retain selections across pages and
submit up to100 businesses with a saved model and field groups. Enrich joins
the same FIFO as Discover and Validate; no automatic next-stage submission.

Research profiles retain source-backed services/products, public contacts,
observed name/tagline and literal website observations. Unsupported fields stay
blank/Unknown. Website absence, missing extraction, deliverability, inferred
brand colours and copied assets are not established by this stage. Optional
mockup briefs are labelled drafts: proposals derived from observed fields plus
explicit details that need confirmation. They do not build a website or claim
existing capabilities.

Inputs retain the submitted candidate/validation reference and observation
digests. Import metadata alone does not invalidate a validated business.
Newer unfinished/non-passing checks block older Passed eligibility; later checks
flag historical profiles without rewriting them. Candidates, original Validate
results, Leads and Clients are preserved. Version1/2 files migrate to3 in
memory; next legitimate writes keep backups. Enrich and Validate share reserved
result capacity within existing20MiB/100-job bounds. Paging bounds query/DOM
rows; the compatible status transport still carries a full bounded snapshot.

Source verification:719 tests passed/four skipped, editor build, hidden
2000-eligible Enrich fixture with100-selection cap, original stage/lifecycle
fixtures and fresh scoped reviews. The390 CSS-pixel drawer branch was tested
through an isolated fixture override; production desktop minimum is unchanged.
No fresh live Enrich provider trial or packaged installation was performed.

```sh
node --test test/lead-hunter-enrichment*.test.js
node_modules/.bin/electron scripts/workspace-enrichment-smoke.js
```
