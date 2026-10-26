---
description: Stage, review, and explicitly approve publication of a journal entry
---

Finish a journal through separate evidence, decision, staging, review, and
publication gates. Never infer task status. Do not use the legacy immediate
`yarn format-journal` formatter or any alternate path to bypass these gates.

## Select the source and gather evidence

1. Determine the intended date. Unless the user names another date, use today's
   Toronto calendar date. Run `journal:prepare` first from the active checkout:

   ```sh
   yarn --cwd <active-checkout> journal:prepare [--date YYYY-MM-DD]
   ```

   Include `--date` only when the user requested a specific date. Read
   `selection.selectedDate`, `selection.fallbackReason`, and `source.file` from
   its JSON. If preparation fails, returns no draft, or `source.file` does not
   end in `.draft.md`, stop: do not run a brief against a published fallback and
   do not stage. If it selected an earlier draft because today's draft is
   missing, disclose that fallback date before continuing. `journal:prepare`
   is local CLI evidence, not MCP evidence; if a relevant read-only MCP route is
   genuinely available, supplement only the needed source once and label its
   provenance. Do not perform broad resource discovery, invoke subagents, or
   read Slack. No compliant Slack reducer is available, so skip Slack rather
   than passing raw content to any agent/model or writing it to files.

2. Only after preparation identifies a draft, run the brief for that exact
   selected date (never omit `--date` here):

   ```sh
   yarn --cwd <active-checkout> journal:brief --date PREPARED_DATE
   ```

   Verify the brief reports `source.date` equal to `PREPARED_DATE` and
   `source.label` as `requested journal draft`. If it reports a published
   journal or another date, stop; do not finish from that result. Use
   `PREPARED_DATE` consistently for all later task-update sidecar contents,
   `journal:stage`, and publication review. The brief reports checkbox facts
   from that draft; prepare may report current GitHub/Jira CLI observations.
   Current status is not proof of status on the historical journal date. An
   unverified route or missing observation is unknown, not evidence of no
   activity or completion. Never infer priority; pass `--priority-task ID` only
   when the user explicitly selected that task.

3. Inspect the selected draft's relevant task lines and source diff. A task's
   checkbox is its stable outcome and status; indented, non-checkbox child
   bullets are progress updates, optionally dated. Keep an outcome open until
   it is achieved. A checked action remains completed even if its note mentions
   a next review; a distinct follow-up checkbox requires explicit user approval
   and must not be synthesized from prose. If any completion, text update,
   progress note, addition, or reconciliation is unclear, ask one consolidated
   question listing the exact task IDs and decision needed. Do not edit the
   draft to record task decisions. The formatter's task-update sidecar is the
   only mechanism for approved task changes. Task status is derived only from
   the task checkbox state after applying an approved sidecar; do not infer it
   from prose, external evidence, or other metadata. Finish writes canonical
   `tasks` frontmatter for all tasks, with stable ID, section, outcome text,
   links, explicit `open` or `completed` status, and optional
   `updates: [{text, date?}]` progress notes. Include a date only when it was
   explicitly present in the note. Preserve parsed metadata and body notes;
   generated prose must distinguish an action already done from what remains
   pending. The body remains prose-only; task metadata belongs in frontmatter,
   not a generated checklist. Read legacy `open_tasks` as open for compatibility
   when canonical `tasks` is absent. If both fields exist, `tasks` is
   authoritative. Write `tasks` only going forward; do not automatically
   migrate historical entries or imply that published entries were migrated.

   If the user requests a Jira status mutation, stop and handle it as a separate
   operation: provide the exact proposed transition, use a supported MCP
   mutation route only after explicit confirmation, then immediately re-read
   and report the result. The local journal scripts never mutate Jira.

## Approve task updates and stage once

1. For approved checkbox/status, outcome-text, progress-note, or new-task
    decisions, prepare the exact JSON sidecar contents for `PREPARED_DATE`.
    Include only explicitly user-approved decisions; additions must have an
    explicit approval, a safe unique stable ID, and a section that already
    exists. Never infer a new task from prose or model synthesis. Show the
    complete JSON and ask for explicit approval of those exact contents. After
    approval, create only that file using the patch tool under the ignored
    `.cache/journal/` directory; do not edit the journal draft to implement
    finish decisions. Use the format:

   ```json
   {
      "date": "YYYY-MM-DD",
      "updates": [
        {
          "id": "ci-fixes-2026-04-12",
          "completed": true,
          "updates": [
            { "text": "Resolved CI issues.", "date": "2026-04-12" }
          ]
        }
      ],
      "additions": [
        {
          "id": "review-ci-fixes-2026-04-12",
          "section": "Projects",
          "text": "Review the CI fixes",
          "completed": false
        }
      ]
    }
    ```

    This example records an explicitly approved completion and dated progress
    note, plus a separate explicitly approved open review task. The note's date
    is present only because it was explicitly stated. The top-level `updates`
    array is required even when there are only additions. Per-task `updates`,
    when supplied, replace that task's progress list; use `[]` only when the
    user explicitly approved clearing it. Omit a date unless explicitly
    present in the approved note. Each task update requires `id` and
    `completed`; `text` is an optional approved outcome-text replacement, and
    `updates` is an optional replacement progress list of `{text, date?}` notes.
    Each addition requires `id`, `section`, `text`, and `completed`; its
    `updates` list and `ticket`, `jira_url`, `pr_url`, and `pr_author` metadata
    are optional. Include only supplied, approved metadata; do not infer links,
    IDs, or task additions from prose. If no task changes or additions were
    approved, do not create an empty sidecar.

2. Ask for separate explicit approval to make one AI generation attempt. Only
    after that approval, run `yarn journal:stage --date PREPARED_DATE`, adding
   `--task-updates .cache/journal/FILE.json` only for the approved sidecar.
   This command reads `.env` for runtime credentials; never print, inspect, or
   expose secrets. It makes at most one model call (SDK retries disabled),
   stages only in ignored `.cache/journal/`, and does not publish. Do not include
   full previous journal entries or raw Slack content in the model input.

3. Report the actual stdout: candidate ID, candidate SHA-256 approval hash,
   cache/model-call status, destination, and the complete staged prose (or
   candidate diff where practical). Review against source facts, task decisions,
   and validation limitations; do not claim heuristic checks prove semantic
    correctness. Verify the prose distinguishes what action is done from what
    remains pending, and does not turn a progress note into an unapproved task.
    Ask the user to approve publication of this exact candidate.
   The hash binds bytes; it is not evidence of human consent. Do not publish
   without a separate explicit approval.

   Do not automatically retry a failed generation with the same exact inputs.
   Stop, report the failure, and ask what input/remediation the user wants. If
   inputs change, show the changed facts and obtain authorization for a new
   generation attempt. Do not switch to `yarn format-journal` or another
   formatter to get around a failure.

## Publish only the approved bytes

1. After explicit approval of the displayed candidate, use exactly its values:

   ```sh
   yarn journal:publish --candidate CANDIDATE_ID --approve-hash SHA256
   ```

   Publication makes no model/network call. It verifies the staged candidate,
   source draft, approved task-update file, prompt/configuration fingerprint,
   and absent destination before writing the approved bytes. If any guard
   fails, stop and report the error; do not retry with different flags or a
   legacy formatter. The publish tool may remove the unchanged source draft.

2. Verify and report the result using scoped Git status/diff for the selected
   journal paths. Account for an untracked published file: ordinary `git diff`
   omits untracked files, so inspect the file or use
   `git diff --no-index -- /dev/null content/journal/DATE.md` (its exit status
   of 1 means a difference was found). Do not stage, commit, or delete anything.
   A brief is optional afterward and read-only. Do not assume usage savings or
   other metrics not printed by the tools.

Candidate artifacts and manifests in `.cache/journal/` are ignored and are not
automatically cleaned up. Never delete cache entries as part of this command;
if cleanup is requested, inspect the exact paths and get separate approval.
