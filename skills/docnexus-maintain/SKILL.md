---
name: docnexus-maintain
description: Diagnose DocNexus text, PGLite/Postgres pgvector indexes, graph projections, local model and skill problems; synchronize derived indexes after Git changes, repair projections, and reset a workspace when authorized.
---

# DocNexus Maintain

Use `docnexus` from the bound project. For a project-local npm installation, substitute `./.docnexus/node_modules/.bin/docnexus` in the examples. Use `--project-root <project>` from outside the project.

Use `docnexus status` to find `workspace_path`, `library_path`, and `internal_directory`. In global mode, these point into the registered knowledge checkout. Treat `docnexus/` paths below as examples for the project-local layout and use paths returned by the CLI for the active project.

## Diagnose

```bash
docnexus doctor --json
docnexus protocol
docnexus status
docnexus index status
docnexus graph audit
```

Machine failures carry protocol_version, code, retryable, next_action and verify. Doctor exposes the same contracts in issues[] alongside checks and recommendations; inspect stable codes instead of parsing messages. Follow action suggestions only within existing authorization. A review action never authorizes resealing, adopting text or clearing data. Full contract: packaged `docs/operations/agent-protocol.zh-CN.md`.

Every CLI access takes the local project lock and recovers an existing text transaction before reading memory. Doctor then checks confirmed text, derived index drift, database/vector availability, local embeddings, skills and Git hook health. For Git projects, checks.git_hooks distinguishes ready/missing/outdated/unavailable and checks scripts, permissions, the CLI file and Node on the current PATH; non-Git projects are explicitly skipped. Hook checks do not install or repair scripts. It does not repair missing indexes or invent knowledge. An empty new workspace has no database until the first sync; that is normal. Graph audit requires an existing retrieval schema; if missing, synchronize first.

The default engine is PGLite at `store/brain.pglite` under the reported `internal_directory`. An explicit `DOCNEXUS_DATABASE_URL` selects external Postgres + pgvector; do not save credentials in memory or switch engines to conceal an outage. Verify connectivity and extension/schema permissions if that server is unavailable. Text search, document queries and ordinary text writes remain usable; semantic recall requires a successful index sync. Remote schemas are keyed by the local state path.

## Synchronize

```bash
docnexus index sync
docnexus document render
docnexus skills sync
docnexus skills link --target claude
```

`index sync` refreshes generated fact blocks, indexes new/changed current documents, removes obsolete projections, restores missing graph documents and refreshes `CONCEPTS.md` with the `concepts/` category files. Recall also runs it automatically. It reuses unchanged chunks and vectors; ordinary writes maintain HNSW incrementally. Entity aliases, fact validity and referenced fact changes invalidate affected projections. `document render` refreshes only generated Markdown blocks. These operations never adopt authored edits or append source history. A changed local embedding probe causes all current documents to be re-embedded. Skill linking also supports `codex` and `all`.

Registered projects link the global package's official skills. On a new machine, use `docnexus init --knowledge-dir <directory> --agent <target>` with `--git-remote <url>` for a standalone repository or `--use-host-git` for knowledge tracked by the business repository. On an already registered machine, run `docnexus init --agent <target>` to restore links. Project-local installations copy skills to `.docnexus/skills/`. After cloning a project-local installation, restore `.docnexus/project.json` and its knowledge, then run `npm ci --prefix ./.docnexus` followed by `init --agent <target>`.

## Repair

- A busy project: wait for the active operation and retry. The OS releases the lock when its process exits; do not delete lock files to force access.
- A pending or invalid `.docnexus/.runtime/transaction.json`: preserve it and the memory files. Report the error and inspect/restore the intended journal or text with authorization; deleting it can discard the only recovery intent. Do not Git pull, switch branches, or hand-edit managed files while a CLI write is running or recovery is pending.
- Hand edits: use `docnexus-library` to review and adopt them with authorization.
- Missing/invalid source records: explain the files and restore intended text from Git or backup with authorization. Do not fabricate history or rewrite hashes to hide corruption.
- Graph audit reports stale documents, orphan concepts or a broken vector index: with authorization run `docnexus graph repair --force`, then audit again.
- To reconcile all current document projections: with authorization run `docnexus index rebuild --force`. Unchanged text with the same model signature reuses vectors; a healthy HNSW is retained. Graph repair also retains healthy indexes and only repairs an abnormal index.
- Missing local model: restore packaged assets or install a complete project-local model with `docnexus embeddings install --from <project_dir> [--replace]`. Confirm replacement when needed. Custom models under `store/models/` are not included in Git and must be backed up separately.

## Local usage observation

Only enable local observation when the user requests it. Run `docnexus usage enable`, `usage status`, `usage disable` and `usage export` through the executable above. To make a shareable file, use `docnexus usage export > usage-report.json` in a user-approved location.

Records omit query text, document content, paths and credentials; pseudonyms are project-keyed and the key is not exported. The log is local and bounded at 10 MiB. If full, export it and disable recording. Preserve the `.runtime/` directory because it also contains recovery state. Project-local reset deletes the usage log. Shared reset preserves local state for other bindings.

With recording enabled, record only explicit feedback: `docnexus usage feedback --rating useful|partial|miss [--reason needs_multihop|missing_document|irrelevant|truncated|stale|slow|other] [--event <event_id>]`. Without `--event`, it targets the latest recorded search/recall; use the id from `usage status` or the export when multiple queries are involved. Do not infer successful answers from nonempty candidates or invent ratings. Missing query text limits semantic diagnosis; timings and recorded paths through the system do not establish answer correctness. See packaged `docs/operations/usage-observation.zh-CN.md`.

## Registered knowledge Git and reset

Check `git_mode` in `docnexus status`. In `standalone` mode, run `docnexus sync` only on the user's explicit request to update the separate remote. Use `sync --pull-only` to fetch and fast-forward without committing or pushing. In `host` mode, use the business repository's Git commands with the user's authorization. The business team manages its hooks, and DocNexus keeps `.docnexus/` ignored inside the knowledge directory. For either mode, review divergence or overlapping changes with the user. `reset --force` detaches the business directory and preserves the registration, knowledge, Git history and local state.

## Project-local Git and reset

Optional `init --git-remote <url>` configures a standalone repository inside the configured knowledge output; default initialization does not require Git. It does not commit or synchronize remotely. Host-tracked knowledge must be reviewed and removed from the host index while retaining local files before setup; never untrack files automatically to bypass this refusal. Reset preserves `.git`, origin and committed history, reporting `preserved_git: true`, while clearing current knowledge and internal configuration. Do not delete Git metadata to perform a knowledge reset.

Configured knowledge repositories use one pinned branch (`main` when new, the current branch when adopting an existing repository). A wrong branch, detached HEAD or extra local branches causes `git_branch_mismatch` before recovery or other DocNexus work. Review and restore the intended branch state; do not bypass the guard, delete `.git/docnexus-branch.json`, discard extra branches or repin a new branch automatically. Reset preserves the pin. Clone recipients must rerun `init --git-remote` to install the local guard. This does not intercept terminal Git commands or restrict remote branches; external Git must not run during CLI operations.

For ordinary merge conflicts, follow the library's [Git merge recovery](../docnexus-library/references/git-merge.md) before treating conflicted records as damaged storage. Git hooks installed/updated by the normal npm installation and CLI init capture unresolved/resolve-undo stages and repair reviewed staged content automatically; inspect queued-worker errors in `.docnexus/.runtime/git-merge.log`. Preserve pending text journals and report invalid facts or unstaged edits instead of bypassing checks. Hooks do not pull, commit or push.

Existing format-6 text needs only an index sync for this engine change. There is no migration from formats before 6. Reset removes project knowledge, sources and timelines, derived stores and custom models, skill links and marked agent instructions. It retains workspace-local `package.json`, `package-lock.json` and `node_modules/` so the CLI can initialize again; the result includes `preserved_installation: true` when these entries remain. With a configured Postgres URL, it first drops only this project's remote schema; a failed remote cleanup blocks reset. Only run it when the user has explicitly authorized clearing that workspace:

```bash
docnexus reset --force
docnexus init --agent claude
```

Existing authorization need not be requested again. `--force` and `--replace` record authorization already obtained.
