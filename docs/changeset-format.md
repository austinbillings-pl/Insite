# Creating changesets for Insite

Insite reads `.json` (including `.insite.json`), `.diff`, and `.patch` files from this repository's `changesets/` directory. Files can also be uploaded through the source picker. Standard `.diff` and `.patch` files contain only the lines included in each patch; JSON preserves the complete source and produces the best playback.

Insite detects dependencies by matching filenames and paths in the included before/after contents. Those relationships determine the left-to-right canvas layout. Playback follows the displayed card positions within each commit, starting with the leftmost applicable file and proceeding top to bottom within a column; collapsed changes use the same order. Complete source snapshots preserve imports and other references that a patch excerpt might omit. Only files included in the changeset appear in the graph; ambiguous references are skipped.

Saved patches use a stable ID based on the complete filename, such as `saved:feature.diff`. JSON keeps its declared `id`. Malformed files are skipped with a warning in the server terminal, so other changesets remain available. If multiple files declare the same ID, all conflicting entries are skipped and the warning names the files; give each JSON changeset a unique ID to restore them. Saved JSON files and uploads support up to 200 MB; raw patches retain a 20 MB limit.

## Agent workflow

An agent can write an Insite JSON file before making an implementation. Use `before` for the actual current file and `after` for the proposed file. Put related files in one commit, or split an explanation into several commits. No special skill or integration is required; this format is the interface.

1. Read the relevant source files.
2. Write a `.insite.json` file in `changesets/`, with proposed `after` contents.
3. Open the saved changeset in Insite to review it.
4. Implement the proposal when approved. Insite itself never applies code changes.

For changes that already exist in a git checkout, use the export command:

```sh
# Latest commit
npm run export -- --repo /path/to/project --output changesets/review.insite.json

# A branch or pull-request range, in history order
npm run export -- --repo /path/to/project --range main..feature --output changesets/feature.insite.json

# Every commit reachable from existing local git references
npm run export -- --repo /path/to/project --all --output changesets/history.insite.json

# Staged, unstaged, and untracked changes together, compared with HEAD
npm run export -- --repo /path/to/project --working-tree --output changesets/proposal.insite.json
```

Add `--title "A useful explanation"` to name an export. Existing output files are never overwritten. Merge commits compare with their first parent. Empty commits are skipped. Ignored files are excluded from working-tree exports. The output file is excluded from its own working-tree export.

`--all` reads all references already in the local checkout, including local branches, tags, and previously fetched remote-tracking references. It does not fetch GitHub history. A shallow clone can only export the history it contains, and unreachable or reflog-only commits are excluded. When several branches are included, commits are placed in topological history order; this is a combined history rather than one branch's linear checkout. Each commit still includes its own complete before/after file snapshots.

All JSON exports use the same import limits: 100,000 file changes total and 2 million characters per text field. A large repository's entire history may exceed these limits; split it into smaller `--range` exports. Binary files are listed without source text. Submodule repositories are separate histories and should be exported from their own checkout.

## Version 1 format

```json
{
  "version": 1,
  "id": "add-greeting",
  "title": "Give visitors a warmer welcome",
  "description": "An optional short explanation.",
  "source": { "kind": "file", "label": "Proposed change" },
  "commits": [
    {
      "id": "step-1",
      "hash": "",
      "message": "Add a greeting\n\nThe full message is available as a tooltip.",
      "author": "",
      "date": "",
      "files": [
        {
          "path": "src/greeting.ts",
          "status": "modified",
          "before": "export const greeting = 'Hello';\n",
          "after": "export const greeting = 'Welcome back';\n"
        }
      ]
    }
  ]
}
```

Each changeset and each commit needs a unique `id`. Commits are played in array order and files in each commit are played in array order. If a file appears in multiple commits, its `before` should match its preceding `after`.

Optional top-level `netFiles` provides the overall before/after file changes for collapsed playback. It uses the same file format as `commits[].files`, including renames and byte counts. GitHub imports use the PR's base-to-head comparison here, which avoids including intermediate branch changes. When omitted, Insite combines the available commit snapshots. An empty `netFiles` array means there are no overall changes.

When `source.kind` is `github-pr` and `netFiles` is available, it also defines which files appear in commit playback. Insite groups historical snapshots and rename paths into one card per net file, excludes commits with no changes to those files, and uses the net snapshots for the overall start/end states. Each retained commit diff keeps its original source text. Other source kinds keep their complete imported histories.

A collapsed export contains one synthetic commit with an empty `hash`, `author`, and `date`. Its file array can be empty when all changes cancel out. Historical file changes are limited to 100,000 across commits, and `netFiles` has its own 100,000-file limit.

`hash`, `author`, and `date` are strings; use an empty string when unknown. If no commit has a known hash, Insite shows file changes only and disables commit history/navigation. A provided date must be parseable, preferably ISO 8601. `message` contains the full commit message.

File `status` is `added`, `modified`, `deleted`, or `renamed`. Added files use an empty `before`; deleted files use an empty `after`. Renamed files may include `previousPath`. Optional `language` overrides syntax detection, and optional `note` explains an unavailable preview, binary file, or patch excerpt. Optional `stats` contains precomputed nonnegative UTF-8 byte counters (`added` and `removed`); it can be omitted. Source kind is `demo`, `github-pr`, `github-commit`, `file`, or `git`, with a `label` and optional `url`.

## Compact saved format

Large downloads and API responses may use an `insite-packed-v1` envelope. It contains a `contents` array of unique source strings and a `changeset` manifest whose file `before`/`after` values index that array. Optional `netFiles` uses the same shared contents table. Insite decodes this automatically while preserving complete source text. Small files and agent-authored proposals can continue using the standard version 1 format above. File upload size limits apply to the saved file itself, not to repeated contents after decoding.

## GitHub imports

Paste an HTTPS `github.com/owner/repo/pull/123` or `github.com/owner/repo/commit/abc123` URL into the source picker. [Sign in to the GitHub CLI](../README.md#configure-github-access) with an account that can read the repository. No SSH keys are required. Insite does not request or store a token. It removes inherited `GH_TOKEN` and `GH_TOKEN_*` variables before invoking `gh`. An inherited `GITHUB_TOKEN` can override the saved sign-in.

Insite imports pull requests as individual commits, with each file's full source before and after its commit. It uses a paginated commit comparison for metadata and checks the full commit count, including merge commits, before reading code. A reusable local Git cache holds history and file contents, avoiding separate API calls per commit and file. Insite leaves working repositories unchanged and shows progress in the source picker.

Insite downloads Git data over HTTPS with `gh` credentials by default. If `gh config get git_protocol --host github.com` returns `ssh`, Insite tries SSH first and retries over HTTPS if SSH can't connect or authenticate.

Commit URLs use the GitHub API, with limits of 500 files per commit and 1 MB per file. Binary files are listed without text playback. The Git-backed importer also lists oversized files with a preview note rather than failing the entire pull request, and accepts up to 200 MB of unique text content. Repeated snapshots are shared in large transfers, so repeated changes to a file do not multiply the payload size. Empty commits are skipped. Saved JSON imports allow at most 100,000 file changes, 10,000 commits, and 2 million characters per text field. JSON uploads have a 200 MB limit and raw patches have a 20 MB limit.

GitHub API calls use one shared queue with at least one second between requests. Insite checks `GET /rate_limit` when the API client starts, then follows the response rate-limit headers. It waits for the reset before using an exhausted quota and shows countdown progress. HTTP 403/429 rate-limit responses are retried after `Retry-After` or an increasing delay, while ordinary authentication/permission failures are reported directly. GitHub does not expose every secondary limit, so unexpected throttling can still require backoff. Reopening a recent changeset reads its cached snapshot without API calls.

The app is local software: the server binds to `127.0.0.1`, and the API accepts same-origin localhost requests only. Loading a changeset does not change the source repository.
