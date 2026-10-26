# jt.houk.space

[![Netlify Status](https://api.netlify.com/api/v1/badges/db1500c5-d307-4fa7-acd0-60543ece4624/deploy-status)](https://app.netlify.com/sites/houkspace/deploys)
[![Playwright](https://github.com/HoukasaurusRex/jt.houk.space/actions/workflows/playwright.yml/badge.svg)](https://github.com/HoukasaurusRex/jt.houk.space/actions/workflows/playwright.yml)
[![Infra Deploy](https://github.com/HoukasaurusRex/jt.houk.space/actions/workflows/infra-deploy.yml/badge.svg)](https://github.com/HoukasaurusRex/jt.houk.space/actions/workflows/infra-deploy.yml)

Personal blog and portfolio for [JT Houk](https://jt.houk.space), built with [VuePress 2](https://v2.vuepress.vuejs.org/) and deployed on Netlify.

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
| `yarn lint` | Lint and auto-fix with ESLint |
| `yarn lint:md` | Lint markdown files with markdownlint |
| `yarn wrap:md` | Auto-wrap long markdown lines at 150 chars |
| `yarn fetch` | Fetch content from CMS API |
| `yarn new-entry` | Create a new content entry |
| `yarn journal:prepare [--date YYYY-MM-DD] [--offline]` | Gather read-only journal evidence and print JSON; `--morning` enables the bounded start-of-day packet described below |
| `yarn journal:brief [--date YYYY-MM-DD] [--priority-task ID] [--format markdown\|json]` | Print a deterministic, read-only journal task brief (Markdown by default); priority is never inferred |
| `yarn journal:preview --section HEADING [--carry TASK_ID ...] [TASK ...]` | Strict read-only preview of exact journal changes; prints the diff and approval flags |
| `yarn journal:start --section HEADING [--carry TASK_ID ...] [TASK ...] --confirm --at ISO --approve-hash HASH` | Apply only the exact previously reviewed preview after explicit approval |
| `yarn journal:capture [--section HEADING] [--task-id ID [--complete]] SUMMARY` | Preview an outcome; it does not complete a task unless explicitly targeted and `--complete` is supplied |
| `yarn journal:stage --date YYYY-MM-DD [--task-updates PATH]` | Generate or reuse one staged AI candidate; prints its exact contents, candidate ID, and approval hash |
| `yarn journal:publish --candidate ID --approve-hash SHA256` | Publish only the exact staged bytes after the user approves that candidate |
| `yarn test:journal` | Run formatter and journal workflow tests with Node's test runner |
| `yarn format-journal [--date YYYY-MM-DD [--task-updates PATH]]` | Legacy immediate AI formatting/publication flow; retained for compatibility, not recommended for `/journal/finish` |
| `yarn pw:test` | Run Playwright tests (requires site on :3000) |
| `yarn pw:update` | Update Playwright snapshots |

### Journal workflow

Use the staged workflow rather than the legacy `yarn format-journal` command when
finishing a journal. It separates read-only evidence, deterministic task facts,
AI staging, review, and publication:

```sh
yarn journal:prepare --date 2026-10-20
yarn journal:brief --date 2026-10-20
yarn journal:stage --date 2026-10-20 --task-updates .cache/journal/2026-10-20.task-updates.json
# Review the exact staged candidate, then—only after explicit approval:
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
incoming review requests, linked pull requests, and ticket evidence. Candidate
summaries are bounded/truncated in the packet; use `--detail CANDIDATE_ID` for
the exact full text of a selectable candidate. Local candidate IDs begin with
`local-`; use the exact `source.taskId` from a selectable local carry candidate
as the `--carry` value when starting a journal. Metadata-only reconciliation
items are not selectable. A PR candidate uses the exact ID
`pr~OWNER~REPO~NUMBER`; its detail read fetches that PR directly without
re-running review-request search. Local detail is isolated and does not call
GitHub. Full PR titles/details are not truncated in detail mode.

Options include `--date YYYY-MM-DD`, `--offline`, and `--limit 1..25`
(default 10). `--offline` skips GitHub and Jira reads. `--ticket KEY` supplies
specific ticket keys. `--tickets-only --ticket KEY` requires `--morning` and
fetches only those supplied ticket keys, skipping local journal, GitHub, and
unrelated recollection. Use it only to fetch missing ticket evidence; do not
repeat discovery. `--detail ID` retrieves one exact local or PR candidate and
does not repeat morning candidate discovery. Morning mode does not read Slack
or infer work from session context.

`journal:brief` defaults to deterministic Markdown; pass `--format json` for
machine-readable output. It is local/read-only and does not call external
services or a model. It reports checkbox facts from the selected journal, not
inferred status. Without `--date`, it selects today's Toronto draft or the
latest published entry fallback; report the selected date and fallback label.
Only `--priority-task ID` can designate a priority.

The task-update JSON passed to `journal:stage` must match this shape (task IDs
are copied from the draft):

```json
{
  "date": "2026-10-20",
  "updates": [
    { "id": "task-20261020-example", "completed": true },
    { "id": "task-20261020-other", "completed": false, "text": "Updated single-line task text" }
  ]
}
```

Create or edit a sidecar only after the user has reviewed and explicitly approved
its exact JSON contents. Keep it under the ignored `.cache/journal/` directory;
do not edit the draft to record task decisions. Updates are validated and applied
in memory. Staging makes at most one AI generation call (SDK retries disabled),
uses compact current facts rather than full prior entries, and writes only a
candidate plus manifest under `.cache/journal/`. It prints the staged prose/diff,
candidate ID, SHA-256 approval hash, and publish command. A cache hit reuses the
same candidate without another model call. The stage script loads `.env` only
for runtime credentials; never print or expose those values. Failed exact inputs
are not to be automatically retried: remediate the inputs first and review the
changed candidate.

Publication does not call the model or network. It publishes only when the
candidate ID and approval hash match and the source draft, task updates, prompt
configuration, and destination still match staging; the destination must not
already exist. The hash binds bytes but is not proof of human consent. Always
inspect the complete staged output, ask for explicit approval, and only then run
the exact publish command. The publisher may remove the unchanged source draft
after publication. Cache artifacts are ignored and are not automatically deleted;
inspect exact paths and obtain approval before any manual cleanup.

`journal:start` no longer carries open tasks automatically. Existing headings
and carried-task categories are preserved; carry only checkbox tasks the user
selects, using their exact source task IDs rather than candidate IDs. Ask one
selection question that groups the proposed carry choices, incoming work, any
waiting/discrepancies, and whether there are extra tasks or priorities. Never
infer task status or priority. If a new task concerns a PR, include its complete
canonical GitHub URL in the description because start does not enrich metadata
from the network; preserve the exact title/detail rather than a truncated
summary.

For each section/category, run the checkout-pinned `journal:preview` with the
exact `--section`, selected `--carry` IDs, and quoted new task descriptions.
Show the complete diff and its exact `--at` and `--approve-hash` values, then
request separate explicit confirmation before running the checkout-pinned
`journal:start` with the identical section, carry IDs, and descriptions plus
`--confirm` and those exact values.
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
