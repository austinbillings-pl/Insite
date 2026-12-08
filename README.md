# Insite

Insite displays commits and file diffs on a canvas, with animated typing and backspacing, syntax highlighting, and live byte counters.

Consecutive removals of two or more whole lines briefly highlight the section, then delete it in one step. Single-line removals and edits within replacement lines use backspacing.

Indentation appears or disappears instantly. Typed spaces and punctuation have an extra 0.1-second pause before each character. Recognized user-defined function, variable, and type names use 80% of the selected typing speed (for example, 80 characters/sec at a setting of 100). Keywords, recognized built-ins, and text inside strings and comments keep the normal rate.

Symbol detection uses syntax rules for JavaScript/TypeScript (including JSX/TSX), Python, and shell code. It does not resolve project types or imported definitions; unrecognized languages and very large or minified files use the normal rate.

Explore files by dragging and zooming, or navigate through the commit list and directory tree. Playback focuses on one file, pauses for half a second after each changed line, and scrolls to the next change area in long files. It waits about three seconds after finishing a file before moving to the next file. The initial overview shows the code before any changes. Go to start restores that state; Go to end shows every file after all changes. Stop resets playback and returns to the overview.

File cards are arranged from left to right by detected dependencies. Connecting lines run from a referenced file to the files that use it. The layout stays fixed during playback, including across commits. Files that reference each other are grouped together; unrelated groups are packed separately. Playback follows the actual canvas positions within each commit: leftmost applicable file first, then top to bottom within a column. Commits and selected-file histories keep their original chronological order. Collapsed changes follow the same visual ordering for their combined before/after state. Resizing the canvas updates the remaining playback order without resetting progress or interrupting the active file.

Dependency detection matches filenames and paths in before/after contents, including import and include patterns. It resolves relative paths, common extension differences, directory index files, and unambiguous filename matches against the included files. It skips ambiguous matches and does not require a complete repository or language server. Relationships through unchanged files, omitted patch context, computed paths, and project-specific aliases may be missing.

## Run locally

Requires Node.js **22.12 or later**, including Node.js 24, and npm. After cloning or downloading the project, run:

```sh
npm install
npm run dev
```

Open [localhost:5173](http://localhost:5173). The server listens on `127.0.0.1`; this setup runs locally and includes no deployment.

Local files work immediately. To import from GitHub, complete the one-time setup below.

To run a production build locally:

```sh
npm run build
npm start
```

To check the project:

```sh
npm test
npm run typecheck
```

## Configure GitHub access

Each person uses their own GitHub account on their computer. Install [Git](https://git-scm.com/downloads), an SSH client, and the [GitHub CLI](https://cli.github.com/), then sign in:

```sh
gh auth login --hostname github.com --git-protocol ssh --web
gh auth status --hostname github.com
```

Follow the prompts to sign in through your browser and add or create an SSH key. If you already use the GitHub CLI, check your existing sign-in with `gh auth status --hostname github.com` first. By default, Insite uses the active GitHub CLI account for API requests and your SSH key to download pull request history. Both need access to the repositories you want to open.

Test SSH access once from your terminal:

```sh
ssh -T git@github.com
```

Look for GitHub's successful-authentication message with your username. This command exits with status 1 even on success. Follow [GitHub's SSH connection guide](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/testing-your-ssh-connection) for first-connection checks or troubleshooting. Keys with a passphrase must be available through your SSH agent so Insite can use them without an interactive prompt.

Insite does not request or save a GitHub token. The [GitHub CLI manages credentials](https://cli.github.com/manual/gh_auth_login) in your system credential store when available, with a configuration-file fallback; `gh auth status` shows the storage location. Insite ignores inherited `GH_TOKEN` and `GH_TOKEN_*` variables. An inherited [`GITHUB_TOKEN`](https://cli.github.com/manual/gh_help_environment) is still passed to `gh` and can override its saved sign-in. No credentials or personal configuration files need to be added to the project.

## Configuration and local storage

Server settings come from the environment of the process starting Insite. There is no Insite configuration file, and `.env` files are not loaded automatically.

| Setting | Default | Purpose |
| --- | --- | --- |
| `PORT` | `5173` | Local HTTP port. |
| `INSITE_RECENTS_DIR` | `.insite-cache/recent-changesets/` in the project | Last 10 changesets, including full source snapshots. |
| `INSITE_GIT_CACHE_DIR` | `.insite-cache/github/` in the project | Reusable GitHub repository downloads. |
| `NODE_ENV` | Development with `npm run dev`; production with `npm start` | Selects the development server or built frontend. |

For example, in a macOS or Linux terminal:

```sh
PORT=5180 npm run dev
```

Cache paths can also be set in your shell environment. Use absolute paths to keep their location independent of the working directory. The macOS background service uses port 5173 and reads your login-shell environment for cache-path overrides.

The typing-speed preference is stored separately in this browser's local storage under `insite.typing-speed`. The background service and its logs use the per-user paths described below.

When sharing through Git, `.gitignore` excludes `.insite-cache/`, `.env` files, dependencies, and build output. Saved files in `changesets/` are included, so keep only changesets you intend to share there. When copying the project folder directly, leave out `.insite-cache/` and any personal `.env` files; cached changesets and Git downloads can contain private repository source.

## Run in the background on macOS

Install the background service with:

```sh
npm run service:install
```

This builds the app, starts it at [localhost:5173](http://localhost:5173), and installs the per-user LaunchAgent `com.insite.server`. It starts when you log in and restarts automatically if the server exits. The service runs the production build and uses your login-shell environment for Node and the GitHub CLI.

Stop any manually started Insite server before installing. To manage the service:

```sh
npm run service:status
npm run service:restart
npm run service:uninstall
```

Logs are written to `~/Library/Logs/Insite/server.log`; the installed agent is `~/Library/LaunchAgents/com.insite.server.plist`. Uninstalling removes the background service and preserves changesets and logs.

After frontend changes, run `npm run build` and reload the page. After server changes, run `npm run service:restart`. Re-run `npm run service:install` if the project directory moves. Use `npm run dev` for live frontend updates after uninstalling the background service to free port 5173.

## Open a changeset

Insite starts blank until you select or import a changeset.

Use the source picker at the top of the app:

- **Recent changesets:** Reopen any of the last 10 changesets, including GitHub imports and uploaded diffs. Insite keeps their full snapshots locally, so reopening works after a refresh or server restart without downloading them again. Completed GitHub imports are remembered even if their tab was closed.
- **GitHub:** Paste a pull request or commit URL after [configuring GitHub access](#configure-github-access). Insite uses your GitHub CLI sign-in, including access to private repositories, without requesting or storing tokens. Pull requests load their history and code using GitHub SSH access and a reusable local cache, with only a few API calls for metadata and commit lists. The source picker shows progress.
- **Saved files:** Put `.insite.json`, `.json`, `.diff`, or `.patch` files in `changesets/`, then select one from the saved list.
- **Uploads:** Import a file directly from your computer. Export the current changeset from the same picker to save its JSON.

JSON contains complete before/after file contents. Standard patches contain excerpts, which the app labels. Loading a changeset does not apply changes to its source repository.

GitHub imports can run simultaneously across tabs. After refreshing during an import, submit the same URL again to reconnect to its progress and result. Different URLs import independently.

API requests share a paced queue across imports. Insite checks the available quota before starting, observes GitHub's rate-limit headers, and waits for a reset when the quota is exhausted. The source picker shows the wait and imports resume automatically. GitHub's additional throttling is handled by respecting `Retry-After` and backing off between retries. Recent changesets reopen locally without using the API.

## Create changesets with an agent

Agents can write proposed changes directly into the [versioned changeset format](docs/changeset-format.md): use the current source as `before` and the proposal as `after`, then save it in `changesets/`. A separate skill is optional; the documented JSON format is the interface.

For changes already in a Git checkout:

```sh
# Latest commit
npm run export -- --repo /path/to/project --output changesets/review.insite.json

# A commit range
npm run export -- --repo /path/to/project --range main..feature --output changesets/feature.insite.json

# All history reachable from existing local references
npm run export -- --repo /path/to/project --all --output changesets/history.insite.json

# Staged, unstaged, and untracked changes compared with HEAD
npm run export -- --repo /path/to/project --working-tree --output changesets/proposal.insite.json
```

Add `--title "Review title"` to name an export. Existing output files are preserved. Large histories may need separate ranges; see the format documentation for limits and details about merges, branches, and binary files.

## Controls

The **Collapse changes** checkbox in the top bar combines the loaded history into one before/after change per file. GitHub pull requests use their overall base-to-head diff, excluding intermediate edits and reverted changes. Turn it off to restore individual commits. Switching modes resets playback; exporting saves the current view.

For GitHub pull requests, both views show one box per file in the overall PR diff. Commit playback follows those files through their history, including earlier names. Unrelated files brought in by upstream merges are excluded. The file count and byte totals describe the overall PR diff, and Go to start / Go to end show its actual before/after source.

| Action | Shortcut |
| --- | --- |
| Play / pause | Space |
| Previous / next file | ← / → |
| Previous / next commit | Shift + ← / → |
| Go to start / end | Home / End |
| Stop and reset | S |
| Pause and fit all files / close a panel | Esc |
| Show shortcuts | ? |

Drag the canvas to pan and use the zoom controls. The typing-speed slider ranges from **1 to 100 characters per second**, with 12 as the default. It controls both typing and backspacing and can be adjusted during playback. Your selected speed is remembered in this browser when you refresh or reopen Insite.

Click a file box to select it. Play continues that file’s remaining changes across commits, preserving progress in other files. A fully changed selected file disables Play. Click the canvas or clear the file selection in the player to resume all remaining files. Sidebar navigation can explicitly seek to an earlier file change or commit.

Diffs without known commit hashes show only the file tree; the commit panel and commit navigation are disabled. The interface uses neutral charcoal and red accents, with syntax colors adapted from [Killer Dark](docs/theme.md).

## Dependency status

As of November 18, 2026, `npm audit` reports **four high-severity entries** in Vite's development-tool dependency chain, all from one [unpatched picomatch advisory](https://github.com/advisories/GHSA-fc5q-39xc-vjpf). It concerns specially crafted glob patterns. Insite's server binds to loopback, and the app does not expose user-supplied glob patterns. Recheck with `npm audit` as upstream fixes become available.
