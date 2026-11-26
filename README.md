# jt.houk.space

[![Netlify Status](https://api.netlify.com/api/v1/badges/db1500c5-d307-4fa7-acd0-60543ece4624/deploy-status)](https://app.netlify.com/sites/houkspace/deploys)
[![Playwright](https://github.com/HoukasaurusRex/jt.houk.space/actions/workflows/playwright.yml/badge.svg)](https://github.com/HoukasaurusRex/jt.houk.space/actions/workflows/playwright.yml)
[![Infra Deploy](https://github.com/HoukasaurusRex/jt.houk.space/actions/workflows/infra-deploy.yml/badge.svg)](https://github.com/HoukasaurusRex/jt.houk.space/actions/workflows/infra-deploy.yml)

Personal blog and portfolio for [JT Houk](https://jt.houk.space), built with [VuePress 2](https://v2.vuepress.vuejs.org/) and deployed on Netlify.

## Werkbench (standalone MVP)

[`tools/werkbench`](tools/werkbench/README.md) contains an independent, local-first
CLI for ideas, projects, tasks, and daily Markdown journals. It uses a separately
chosen data workspace, needs no AI or website, and does not migrate or replace
the legacy journal/publication workflow below.

This checkout's working records live in `werkbench/`, separate from site content
and tool code. Bare `wb` commands discover that workspace from the repository
root. Record task-related activity without changing task state with
`wb journal note "Discussed the incident mechanisms" --task T-ID`.

## Tech Stack

- **Framework**: VuePress 2 (rc.26 core, rc.124 ecosystem) with `@vuepress/theme-default`
- **Bundler**: Vite 7 via `@vuepress/bundler-vite`
- **Styling**: Tailwind CSS v4 with CSS-first config, PT Serif typography
- **Animations**: GSAP (lazy-loaded per page)
- **Comments**: Giscus (GitHub Discussions)
- **Newsletter**: Keila email marketing via Netlify serverless function
- **Plugins**: Blog (tags, pagination), PWA (offline), SEO (Open Graph/Twitter), Search
- **Testing**: Playwright structural assertions, Cypress E2E
- **Deployment**: Netlify with security headers, cache control, and 404 detection
- **Infrastructure**: Keila on Google Cloud Run, managed with CDKTF
- **Node.js**: 22+ (LTS/Jod)
- **Package Manager**: Yarn 4 (via Corepack)

## Getting Started

```bash
nvm use lts/jod
corepack enable
yarn install
yarn dev
```

## Scripts

| Command | Description |
| --- | --- |
| `yarn dev` | Start VuePress dev server |
| `yarn build` | Build to `content/.vuepress/dist/` |
| `yarn images:generate` | Generate versioned, self-hosted article images and their metadata manifest |
| `yarn test:images` | Run focused image-processing tests |
| `yarn lint` | Lint and auto-fix with ESLint |
| `yarn lint:md` | Lint markdown files with markdownlint |
| `yarn wrap:md` | Auto-wrap long markdown lines at 150 chars |
| `yarn fetch` | Fetch content from CMS API |
| `yarn new-entry` | Create a new content entry |
| `yarn journal:prepare [--date YYYY-MM-DD] [--offline] [--view full\|decision]` | Gather read-only journal evidence and print JSON; `--morning` enables the bounded start-of-day packet described below |
| `yarn journal:brief [--date YYYY-MM-DD] [--priority-task ID] [--format markdown\|json] [--view full\|decision]` | Print a deterministic, read-only journal task brief (Markdown by default); priority is never inferred |
| `yarn journal:preview --section HEADING [--carry TASK_ID ...] [--move-carries] [TASK ...]` | Strict read-only preview of exact journal changes; prints the diff and approval flags |
| `yarn journal:start --section HEADING [--carry TASK_ID ...] [--move-carries] [TASK ...] --confirm --at ISO --approve-hash HASH` | Apply only the exact previously reviewed preview after explicit approval |
| `yarn journal:add [--date YYYY-MM-DD] [--task-id ID] [--section HEADING] [--context TEXT] [--next-action TEXT] [--complete] [TEXT]` | Preview a new task, activity, or explicit task-context/next-action edits; apply only with exact approval tokens |
| `yarn journal:capture [--section HEADING] [--task-id ID [--complete]] SUMMARY` | Preview an outcome; apply only with exact `--confirm --at ISO --approve-hash HASH` values |
| `yarn journal:stage --date YYYY-MM-DD [--task-updates PATH] [--expect-source-hash SHA256] [--view full\|decision]` | Generate or reuse one staged AI candidate; prints candidate identity and review output |
| `yarn journal:revise --candidate ID --edits PATH` | Create an immutable, model-free summary-only revision of a staged candidate |
| `yarn journal:publish --candidate ID --approve-hash SHA256` | Publish only the exact staged bytes after the user approves that candidate |
| `yarn test:journal` | Run formatter and journal workflow tests with Node's test runner |
| `yarn format-journal [--date YYYY-MM-DD [--task-updates PATH]]` | Legacy immediate AI formatting/publication flow; retained for compatibility, not recommended for `/journal/finish` |
| `yarn pw:test` | Run Playwright tests (requires site on :3000) |
| `yarn pw:update` | Update Playwright snapshots |

Journal carries must match their source section by default. Use `--move-carries`
with selected `--carry` IDs to explicitly place them in the requested section;
repeat the flag for both preview and approved start so the approval hash matches.

### Self-hosted article images

Article image originals belong in `image-sources/`, outside the published site.
The image generator produces WebP and JPEG variants (PNG for transparent images)
under `content/.vuepress/public/images/articles/` and records their URLs and
dimensions in `src/generated/article-images.json`. Commit the generated assets
and manifest together with the article changes; `yarn build` serves those files
without contacting an external image service.

To add an image:

1. Copy the original to `image-sources/IMAGE-SLUG/cover.jpg` (PNG, WebP, and AVIF
   source extensions are also supported). Give each image a unique slug.
2. Add an entry to the `images` array in `image-sources/manifest.json`:

   ```json
   {
     "slug": "article-slug",
     "source": "article-slug/cover.jpg",
     "alt": "A concise, accurate description of the image"
   }
   ```

3. Run `yarn images:generate` and find its canonical `src` in
   `src/generated/article-images.json`.
4. Set article frontmatter `image` to that URL and `image_alt` to the description.
   Preview the article cards and social image before committing.

The source manifest has top-level `version: 1`. Optional `socialPosition` changes
the alignment within the padded social preview; its default is `centre`.

Responsive variants are capped at 480, 960, and 1440 pixels wide, never enlarged
beyond the original. Processing corrects orientation and removes embedded
metadata. Filenames are versioned, so changing an original or processing settings
does not reuse a cached image URL. Social previews are separate 1200 × 630 JPEGs
with padding rather than an automatic crop.

Recovered covers use absolute social-preview URLs in Open Graph and Twitter
cards, with image dimensions, format, and editorial alt text where supported.

Article listings and recommended reads use these variants automatically when
frontmatter `image` matches a generated manifest entry. For an inline image, use
the globally registered component with the canonical URL from that manifest:

```vue
<ArticleImage
  src="/images/articles/GENERATED-FILENAME.jpg"
  alt="Describe what this image contributes to the surrounding text"
  sizes="(min-width: 780px) 740px, calc(100vw - 2rem)"
/>
```

Use `alt=""` for decorative images. Inline images default to lazy loading; use
`eager` for an important image visible on initial load. Plain Markdown image
syntax still works, but does not select responsive variants. Cover images are
not automatically inserted into article bodies.

Alt text, attribution, and licensing remain editorial responsibilities. Check
permission before copying third-party assets and keep original-image backups.
Existing external image references remain unchanged until their originals are
recovered and explicitly migrated.

### Journal workflow

The journal answers **what happened on this day, and what remains to do**.
Task records separate these concepts:

- `text` and `status` describe a specific outcome; draft checkboxes are
  authoritative. An unfinished carry retains its stable task ID.
- `updates: [{text, date?}]` records that entry's daily activity, findings, or
  developments. Updates do not imply completion and are never copied into a
  new day's body or metadata. Explicit older dates remain historical.
- `context` is an optional concise snapshot needed to understand the remaining
  work. It is carried forward, but is not a new daily accomplishment.
- `repo` optionally identifies the repository, such as `monocle` or
  `vend/monocle`. It is explicit metadata, not inferred from task text or a PR
  URL. Repo mentions may also remain in text (for example, "Fix sync on monocle").
  Carries and linked follow-ups preserve it; missing values stay absent and
  existing journals are not migrated.
- `next_action: {text, section?, context?}` is an explicitly accepted pending
  follow-up. Selecting it at the next start creates a separate open task with
  a new ID and `follow_up_of` linking the completed predecessor. It never
  reopens the completed outcome.

For example, completing implementation and recording "submitted for review"
leaves the implementation completed. An explicitly approved next action such
as "Await review of PR #7483" becomes the next day's separate task when selected;
yesterday's implementation notes stay yesterday. Plain progress prose may
support a proposed next action, but never silently creates one.

Existing journals remain readable and are not bulk-migrated. Their inherited or
undated legacy notes must not be retroactively assigned to today. Starting a new
day drops the old activity list, preserves explicitly stored context, and lets
the user approve any relevant remaining-action/context rewording.

Use the staged workflow rather than the legacy `yarn format-journal` command when
finishing a journal. It separates read-only evidence, deterministic task facts,
AI staging, review, and publication:

```sh
# Use the selected source date/hash from prepare; CLI output is not consent.
yarn journal:prepare --date 2026-10-20 --view decision
yarn journal:brief --date 2026-10-20 --format json --view decision
# Require matching requested-draft date/hash; ask separately before generation.
yarn journal:stage --date 2026-10-20 --expect-source-hash SOURCE_SHA256 --view decision
# Review the decision output once; ask separately before publishing these bytes.
yarn journal:publish --candidate CANDIDATE_ID --approve-hash SHA256
```

`journal:prepare` prints JSON evidence to stdout. By default it makes bounded,
deduplicated, read-only `gh`/`acli` reads when those authenticated CLIs are
available; `--offline` skips those reads. It performs no writes, external
mutations, or AI generation. The local script cannot access MCP routes; if an
actually available read-only MCP route is used to supplement its report, label
that result separately. No Slack is read, and raw Slack content must never be
passed to a model or written to files.

For `/journal/start`, use the morning packet once:

```sh
yarn --cwd /Users/jt.houk/code/jt.houk.space journal:prepare --morning
```

Morning mode is read-only and emits one compact JSON packet. It includes
candidate counts and coverage for local checkbox carry-forward candidates,
incoming review requests, assigned Jira tickets, linked pull requests, and ticket evidence. Candidate
summaries are bounded/truncated in the packet; use `--detail CANDIDATE_ID` for
the exact full text of a selectable candidate. Local candidate IDs begin with
`local-`; use the exact `source.taskId` from a selectable local carry candidate
as the `--carry` value when starting a journal. Metadata-only reconciliation
items are not selectable. A PR candidate uses the exact ID
`pr~OWNER~REPO~NUMBER`; its detail read fetches that PR directly without
re-running review-request search. Local detail is isolated and does not call
GitHub. Full PR titles/details are not truncated in detail mode.
The default morning overview also fetches all tickets assigned to the
authenticated Jira user using
`assignee = currentUser() AND statusCategory != Done ORDER BY key ASC` and
`acli jira workitem search --paginate`. Done-category states (including Closed,
Done, or Resolved when in that category) are excluded. This is read-only
discovery, not an instruction to add or complete tasks.

Assigned-ticket discovery has separate coverage and request accounting from
explicit-key ticket hydration. The candidate `--limit` caps the preview, not
assignment discovery; a compact index retains every discovered ticket key and
detail ID. Report display omissions, malformed/partial responses, and unavailable
routes honestly. The CLI's timeout/output-buffer safeguards can make discovery
unavailable; a failed read is not an empty or complete assignment list.
Use `--detail jira~KEY` to retrieve one exact Jira ticket's full summary and
current status without repeating assignment discovery or reading GitHub/local
task sources. Index-only or truncated selected tickets need exact detail before
task wording is proposed. All assigned tickets remain available for explicit
selection; existing linked local tasks are reconciled rather than duplicated
automatically. New selected tasks keep `ticket`/`jira_url` metadata and require
the same preview/confirmation gates. Jira status never determines a checkbox or
priority.
Completed source tasks with an explicit `next_action` can also produce separate
follow-up candidates; select them with `--follow-up SOURCE_TASK_ID`, not the
packet candidate ID. Previous-day updates are historical evidence for selecting
or proposing work, not today's activity.

New review proposals use the PR's author (not its reviewers) and the local
`config/journal-teammates.local.json` map. A case-insensitive match on a non-null
GitHub login supplies the nickname and `Team Reviews` section. A known author
absent from a valid map uses `@login` and `External Reviews`. Missing author/map
evidence or conflicting matches stays unclassified. Review outcome text names
the author; structured `pr_author` metadata stores the GitHub login for later
author-based reporting. Classification never determines task completion.

Options include `--date YYYY-MM-DD`, `--offline`, and `--limit 1..25`
(default 10). `--offline` skips GitHub and Jira reads. `--ticket KEY` supplies
specific ticket keys. `--tickets-only --ticket KEY` requires `--morning` and
fetches only those supplied ticket keys, skipping local journal, GitHub, and
unrelated recollection. Use it only to fetch missing ticket evidence; do not
repeat discovery. Tickets-only skips assigned-ticket discovery as well.
`--detail ID` retrieves one exact local, PR, or Jira candidate and
does not repeat morning candidate discovery. Morning mode does not read Slack
or infer work from session context.

`journal:brief` defaults to deterministic Markdown; pass `--format json` for
machine-readable output. The compatibility default is `--view full`;
`--view decision` is a compact review view that
includes the selected source SHA-256, task provenance, and explicit truncation/
omission counts. It is local/read-only and does not call external services or a
model. It reports source status, not inferred status. Without `--date`, it
selects today's Toronto draft or the latest published entry fallback; report
the selected date and fallback label. Only `--priority-task ID` can designate a
priority. `journal:prepare --view decision` likewise reports the selected draft
date, label, and SHA-256 alongside bounded external-evidence provenance. In the
finish workflow, prepare first, then request the brief for that exact date and
require its requested-draft label and SHA-256 to match; a mismatch requires
stopping and re-evidencing, not silent regeneration.

### Journal backlog

Deferred work has an explicit `on-hold` status alongside `open` and `completed`.
Its canonical active record lives in the tracked operational file
`.opencode/journal/backlog.json`, outside the public journal content. An "On Hold"
heading or waiting note alone does not set status or move anything. Existing
journals are not automatically migrated.

Normal journal commands exclude deferred work. Morning preparation reports
backlog availability/count without listing its outcomes; `/journal/start` offers
to open it. Only after the user agrees, `yarn journal:backlog` lists the local
records for explicit selection. Assigned Jira discovery coverage remains
separate from explicit-backlog suppression, and distinct PR-review outcomes are
not hidden merely because they share a ticket key.
The packet exposes `backlog: { available, count, deferredAssignedCount }` and
marks each `assignedTicketIndex` entry with `deferred: true` or `false`. Retain
all discovered keys in coverage, but do not offer deferred entries as normal
daily choices. The local backlog list labels historical notes and nonselectable
archived move history separately; only current on-hold entries can be selected.

`/journal/finish` offers open tasks under an `On Hold` heading for optional
deferral before activity decisions or generation. The heading is suggestion
evidence only: the user selects exact tasks, then separately approves the
complete draft/backlog move preview. There is no separate backlog slash command.
The existing `journal:backlog` CLI remains the internal local helper. To preview
deferral of exact open tasks from an editable draft, use
`yarn journal:backlog --date YYYY-MM-DD --hold TASK_ID` (repeat `--hold` for each
task). Inspect the complete draft/backlog diff, then approve and repeat the same
command with its printed `--confirm --at ISO --approve-hash HASH` values. Published
journals are never edited by a move. Declining leaves the draft unchanged. After
an approved move, finish repeats preparation and brief for the same explicit
date, verifies the refreshed source SHA-256, and uses that new hash for subsequent
decisions and generation. Pre-move evidence/sidecar/candidate approvals cannot
authorize generation or publication after the source changes.

To activate selected backlog items, use `yarn journal:preview --section
"HEADING" --backlog TASK_ID`, then separately approve its complete multi-file
preview before using `journal:start` with identical options and printed approval
values. Activation moves the selectable entry out of the backlog into today's
draft as `open`; it preserves stable identity, category, links, author, explicit
repo, context, and next action. Historical notes and their source provenance are
retained as history, never copied into today's activity. A move is not completion
or a priority assignment. Do not use a finish sidecar or unchecked checkbox to
bypass activation, and stop on stale-source or recovery guards rather than
silently recomputing approval.
Interrupted moves leave `.opencode/journal/backlog.json.transaction.json` with
recovery paths and hashes; guarded commands stop rather than treating missing
files as an empty backlog. Inspect the exact evidence and obtain separate
approval for recovery—never delete the marker and retry automatically. This is
process-interruption protection, not a power-loss durability guarantee.

### Journal finish reference

The finish command keeps evidence, task decisions, AI generation, candidate
review, and publication as separate approvals. `/journal/finish` and
`/journal/update` both read the single
[shared task-update workflow](.opencode/journal/task-updates.md). It owns the
multi-select task picker (including completed tasks), one-at-a-time manual or
evidence-backed activity prompts, automatic exact linked GitHub reads, and
optional Jira comment/transition proposals. Finish also offers an explicit
"Review all open tasks" choice. No selection, progress note, or external status
implies completion, reopening, or priority.

Both callers reuse existing journal APIs and canonical task records. The shared
reference defines bounded/provenanced evidence, note preservation, context and
pending-next-action semantics, and separate exact-tool-call approval followed by
an immediate re-read for each Jira write. Local journal scripts never mutate
Jira. Declining a Jira action does not discard an approved local update.

Before activity decisions, finish may run the shared optional deferral gate with
its own complete multi-file preview and separate approval. It then re-evidences
the exact same draft/date after any approved move. Finish collects accepted
activity bullets into one sidecar without editing the draft to record those
decisions; update uses the existing local preview/apply adapter described below.
For finish, per-task `updates` replaces the entire progress-note list: preserve
existing notes and explicit dates in order, then append accepted notes without
duplicates. Omit unchanged directives and do not create a sidecar if all tasks
are unchanged. Show the complete exact JSON and obtain approval before creating
it, then request generation approval separately. The published body remains prose-only.

The complete task-update sidecar
passed to `journal:stage` uses this shape (IDs are copied from source tasks;
dates appear only when explicit in the approved note):

Illustrative schema only; runtime IDs and additions must come from the exact
source and explicit user approval:

```json
{
  "date": "2026-10-20",
  "updates": [
    {
      "id": "task-20261020-example",
      "completed": true,
      "text": "Approved replacement outcome text",
      "context": "Approved current-state snapshot",
      "next_action": { "text": "Await the explicitly requested review" },
      "updates": [
        { "text": "Approved progress note", "date": "2026-10-20" }
      ]
    }
  ],
  "additions": [
    {
      "id": "new-task-20261020-example",
      "section": "Projects",
      "text": "Explicitly approved new outcome",
      "completed": false,
      "updates": [{ "text": "Approved note without an explicit date" }]
    }
  ]
}
```

The top-level `updates` array is required, including additions-only sidecars.
Each update requires `id` and `completed`; optional `text` replaces the outcome,
and optional per-task `updates` replaces the entire progress-note list (use `[]`
only with explicit approval to clear it). Each addition requires `id`, `section`,
`text`, and `completed`; its progress notes and `ticket`, `jira_url`, `pr_url`,
and `pr_author` fields are optional. Include only explicitly approved facts and
metadata. New IDs must be safe and unique, and the section must already exist.
Updates and additions may include `context` and strict `next_action` objects
(`text` required, `section`/`context` optional). On task updates only, explicit
`context: null` or `next_action: null` clears that field; omission preserves it.
Additions may include `follow_up_of` for an explicitly linked predecessor.
Both updates and additions accept `repo` as a short repository name or
owner/name (ASCII letters/digits, dots, underscores, and hyphens; at most
200 characters total). On updates, `repo: null` explicitly clears it; omission
preserves it. Repo is retained in the ledger and exposed separately in evidence
and generation input, without removing repository mentions from task text.
Storing a next action does not add a checkbox, create tomorrow's draft, or
change the parent's completed state. Finish writes daily activity as prose,
background context as background, and next actions as pending work.
Never invent additions, IDs, links, or note dates. Show the complete exact JSON
and obtain approval before creating only that sidecar under ignored
`.cache/journal/`; do not edit the draft to record decisions. Do not create an
empty sidecar. On publication, task status comes only from source checkbox state
after applying approved updates. The formatter writes canonical `tasks`
frontmatter for journal tasks (stable IDs, section, outcome text, links, explicit
state, and optional progress notes). Canonical records support `open`, `on-hold`,
and `completed`; deferred backlog work is excluded from daily generation and
cannot be reactivated through a finish sidecar. Generated body content is
prose-only, not a checklist, and must distinguish completed actions from pending
work. Preserve existing metadata and body notes. For compatibility, read legacy
`open_tasks` only when `tasks` is absent; `tasks` wins if both exist. Do not
automatically migrate historical entries.

For generation, ask separately for approval of one attempt, then bind it to the
verified source with `journal:stage --date DATE --expect-source-hash SOURCE_SHA256
--view decision` (and the approved `--task-updates PATH`, if any). Decision view
prints candidate ID and hash, source and sidecar hashes, destination, cache/model
call counts, summary, full prose once, and validated task-decision facts without
the full diff. Review the exact candidate and ask separately for publication
approval. Generation makes at most one model call (SDK retries disabled), uses
compact current facts rather than full prior entries, and writes only a
candidate plus manifest under `.cache/journal/`. The stage script loads `.env`
only for runtime credentials; never print or expose those values. Failed exact
inputs are not automatically retried: stop and ask about remediation or
authorization for changed inputs. A changed pipeline invalidates cached
candidates; do not clean or regenerate automatically.

For a mechanical summary correction only, obtain approval of the exact edits
JSON, then create a file such as `.cache/journal/summary-edits.json` containing
only `{ "summary": "Approved single-line summary" }` and run
`yarn journal:revise --candidate PARENT_CANDIDATE_ID --edits
.cache/journal/summary-edits.json`. Revision makes zero model calls, preserves
the parent candidate, and creates a new candidate ID/hash after the same source,
sidecar, configuration, and content guards. It changes no prose or task data.
Show only the exact summary diff and new candidate identity/hash; the parent
prose and evidence are unchanged, so do not reprint or reread them by default.
Obtain fresh explicit publication approval for the new hash; the parent's
approval never authorizes the revision. Stop if a source, sidecar, or
configuration guard changes. Do not use revision for generated prose changes
or task edits.

Publication does not call the model or network. It publishes only when the
candidate ID and approval hash match and the source draft, task updates, prompt
configuration, and destination still match staging; the destination must not
already exist. The hash binds bytes but is not proof of human consent. Always
inspect the complete staged output, ask for explicit approval, and only then run
the exact publish command. The publisher may remove the unchanged source draft
after publication. Cache artifacts are ignored and are not automatically deleted;
inspect exact paths and obtain approval before any manual cleanup.

`journal:start` does not carry open tasks automatically. Existing headings
and carried-task categories are preserved; carry only selectable open tasks the
user selects, using their exact source task IDs rather than candidate IDs. Carry
outcomes, links, authors, and context, but no previous-day updates. Preserve
today's existing activity when start is run again. Ask one
selection question that groups the proposed carry choices, incoming work, any
waiting/discrepancies, and whether there are extra tasks or priorities. Never
infer task status or priority. For a new PR review, preserve the exact title
rather than a truncated summary, name the author using the morning proposal,
and put the complete canonical GitHub URL in `pr_url` metadata rather than
outcome text. Start does not enrich metadata from the network. For new tasks,
an explicit ticket key deterministically supplies
`https://lightspeedhq.atlassian.net/browse/KEY` as `jira_url`.

For each section/category, run the checkout-pinned `journal:preview` with the
exact `--section`, selected `--carry` IDs, and quoted new task descriptions.
For a completed task's explicit follow-up, use `--follow-up SOURCE_TASK_ID` in
its next-action section (or source section when none is specified). To revise
the remaining action of an open carry, pass
`--carry-updates '[{"id":"SOURCE_TASK_ID","text":"APPROVED OUTCOME","context":"APPROVED CONTEXT"}]'`.
Only selected carry IDs may be edited; omitted fields stay unchanged and
`context: null` explicitly clears context. All changes target today's draft;
source journals remain unchanged.
Show the complete diff and its exact `--at` and `--approve-hash` values, then
request separate explicit confirmation before running the checkout-pinned
`journal:start` with the identical section, carry/follow-up IDs, carry-updates,
metadata, and descriptions plus
`--confirm` and those exact values.
Pass optional new-task metadata with `--task-metadata 'JSON_ARRAY'`: one object
per positional description, in order, using only `ticket`, `jira_url`, `pr_url`,
`pr_author`, `repo`, `context`, `next_action`, and `follow_up_of` (or `{}` when none is
supplied). Repeat the identical JSON on
apply; metadata is included in the approval hash. New-task canonical GitHub PR
and Jira URLs supplied in descriptions are moved into metadata; existing
carries and historical entries are not silently rewritten. Explicit metadata
is preferred, and conflicting ticket/URL evidence must be resolved rather than
silently discarded.
The hash binds local source, options, and pipeline; it is not proof of human
consent or external-evidence freshness. No files are written before confirmation;
start does not create stage/cache files and does not load environment credentials
or make network calls. When applying multiple sections sequentially, each apply
can invalidate later previews: preview the next section after the prior apply,
or re-preview and obtain confirmation again. Never silently recompute a stale
preview. Ask for clarification when category assignment is materially
ambiguous.

`journal:capture` also previews by default; an outcome is a normal bullet unless
an exact `--task-id` is provided. Only `--task-id ID --complete` intentionally
completes that task. A ticket match or PR number never selects a task.

### Journal update

`/journal/update` replaces the `/journal/add` slash command. Invoke it without
arguments to multi-select draft tasks, including completed tasks, then provide
manual progress bullets or accept/edit GitHub-backed suggestions. With text,
it proposes exactly one new addition, suggests and confirms its heading, and
does not ask about other tasks. Both modes suggest the latest open (unpublished)
draft and confirm its date before editing; an earlier date is never silently
substituted. A completed task stays completed when receiving an activity note.
The shared workflow also offers separately approved Jira comments/status
transitions when useful. Heading/task choices are not exact-diff write approval.

The internal `journal:add` CLI is intentionally retained: update and capture
reuse the same targeted mutation code, and finish uses the same canonical task
model through its sidecar. No new mutation engine or formatter is introduced.
For multiple tasks or bullets, preview and apply sequentially with a fresh
exact-preview approval after each source change. No-op tasks produce no writes.
Explicitly requested new outcomes remain supported by the internal new-task
adapter. Multi-ticket work stays one task with the ticket list in context;
the CLI supports one canonical ticket identity, not an arbitrary primary ticket.

For direct CLI use, with no `--task-id`, positional text adds an open task
(`Projects` by default); new-task `--task-metadata 'JSON_OBJECT'` supplies
ticket/link/author fields. With an exact `--task-id`, positional text appends
today's activity. `--context TEXT` replaces current context; `--clear-context`
clears it. `--next-action TEXT` records a pending follow-up, optionally with
`--next-section HEADING` and `--next-context TEXT`; `--clear-next-action` clears
it. Context-only changes need no activity text. Completion requires an exact
task ID and explicit `--complete`. Add and capture reuse the same targeted
mutation logic; both preview first and apply only with the exact
`--confirm --at ISO --approve-hash HASH` values. Neither infers completion from
notes, reads credentials, calls a model/network, or creates stage/cache files.
`journal:add --date YYYY-MM-DD` targets that exact existing unpublished draft;
it never creates a missing dated draft or edits a published entry. Without
`--date`, direct CLI use retains today's default. `--at` remains the current
preview timestamp, not the target journal date. Date/path/source changes require
a fresh preview and approval; Toronto preview-date rollover protection remains.

Use `journal:add --repo monocle 'Fix sync on monocle'` for a new task, or
`journal:add --task-id ID --repo vend/monocle` to set the repository on an
existing task without adding an activity note. `--clear-repo` clears it on an
exact-ID task. New-task `--task-metadata '{"repo":"monocle"}'` is also supported;
conflicting flag/metadata values are rejected. Repo-only edits use the same
preview/apply approval tokens and never change task status. Values must be
repository identifiers, not URLs or arbitrary prose. Other edits preserve repo.

### Standup

Run `/journal/standup` for a read-only, copy-ready summary: usually 2–5 short
bullets covering yesterday's material outcomes, explicitly supported current
work, and blockers only when they need team attention. Optional arguments can
supply a reporting date (`/journal/standup 2026-11-04`) or direct factual
corrections. It reuses exact-date `journal:brief --format json --view decision`
reads; no new script, credentials, external lookups, journal writes, or posting.

Yesterday means the preceding Toronto calendar day, not the last available
entry. A requested previous-workday/since-last-update window is labeled with
its actual dates. Missing journals and incomplete evidence are disclosed,
not replaced with inferred accomplishments, plans, or "no blockers."
Daily activity stays separate from carried context and pending next actions;
historical open tasks are not automatically current work or blockers.

The coordination philosophy is outcomes over busyness, shared delivery over
status theater, and actionable asks over debugging detail. Routine review
waiting is not automatically a blocker; unresolved tests or local environment
issues qualify when they impede work or need help. Surface the impediment,
known impact, and useful ask without inventing urgency, owners, or deadlines.
Keep follow-up diagnosis outside standup. The command drafts text only; all
existing mutation and publication approval gates remain unchanged.

The retained `yarn format-journal` command is a legacy immediate AI formatter;
it is not the recommended `/journal/finish` path and must not be used to bypass
staging or publication approval.

OpenCode command permissions belong in the canonical global configuration,
not this repository. Existing checkout-specific read-only rules for `journal:prepare`
and `journal:brief` remain unchanged. If desired, separately request a narrow
checkout-pinned `journal:preview` permission; it is not presumed configured.
Keep `journal:start` apply prompted for explicit confirmation. Do not allow
generic `yarn`, `node`, `gh`, or arbitrary script invocations. Package scripts
are mutable repository code, not an OS sandbox; do not assume zero prompts
unless the corresponding permission is configured and reloaded.

Run the journal tests without invoking live preparation, model generation, or
publication:

```sh
yarn test:journal
```

## Project Structure

```text
content/
├── .vuepress/
│   ├── config.ts               # VuePress config (defineUserConfig)
│   ├── client.ts               # Client config (layouts, global components)
│   ├── theme/
│   │   ├── components/         # FloatingToc, Notification, RecommendedReads,
│   │   │                       # Card, TerminalOutput, Laser, RightArrow
│   │   ├── composables/        # useLetterAnimation, useTerminal,
│   │   │                       # useRecommendedArticles, useJournalUnlock
│   │   ├── data/               # showerThoughts (404 page content)
│   │   ├── global-components/  # Landing, Cards, Newsletter, Comments, Toast
│   │   ├── layouts/            # Post, BlogArticles, NotFound
│   │   ├── styles/             # Tailwind v4 entry, CSS vars, pills, typewriter
│   │   └── utils/              # formatDate, slugify
│   └── public/                 # Static assets, manifest, icons
├── articles/                   # Blog posts (markdown with frontmatter)
│   └── dev-log/                # Daily dev journal entries
├── projects/                   # Portfolio projects
└── about/                      # About page

src/                            # Build-time scripts (TypeScript via Node 22)
netlify/functions/              # Serverless functions (newsletter subscribe)
infra/                          # GCP infrastructure (CDKTF)
playwright/                     # Structural regression tests
```

## Content

Articles use frontmatter with these fields:

```yaml
title: "Article Title"
created_at: "2026-01-01"
updated_at: "2026-01-15"        # optional, shown if different from created_at
tags: [cloud, tutorial]          # used for /tag/ routes and recommended reads
summary: "Short description"
author: "JT Houk"
location: "Montreal"             # optional
image: "https://..."             # cover image, used in cards and OG meta
```

Draft articles use the `.draft.md` suffix and are excluded from builds.

## Testing

Playwright runs 27 structural assertions across desktop (1280x720) and mobile (iPhone 12) viewports:

```bash
yarn build && npx serve content/.vuepress/dist -l 3000
yarn pw:test
```

## Infrastructure

Self-hosted email marketing via [Keila](https://www.keila.io/) on Google Cloud Run, managed with [CDKTF](infra/README.md).

To deploy infrastructure: merge to `master` with a commit message containing `deploy`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `CMS_API` | `https://cms.houk.space` | External CMS endpoint for `yarn fetch` |
| `PLAYWRIGHT_BASE_URL` | `http://localhost:3000` | Base URL for Playwright tests |
| `ANTHROPIC_API_KEY` | (none) | API key for legacy `yarn format-journal` or one `yarn journal:stage` generation call |

## License

Code is [MIT](LICENSE) licensed. Written content in `content/articles/` and `content/about/` is [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/).
