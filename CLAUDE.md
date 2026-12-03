# Notes for Claude sessions in this repository

Several Claude conversations work on this repository, often at the same time (one per plugin, or more), and all of
them land work on `main` through pull requests. Read `README.md` first; this file adds what a Claude session has to do
differently.

## The cloud environment

Start conversations for this repository in the **jellyfin-plugins** cloud environment (chosen when the conversation
starts). Its setup script installs the .NET 10 SDK and the repository's npm packages, puts shallow copies of
`jellyfin-web` and `jellyfin-android` in `../jellyfin/`, for checking a bug against Jellyfin's code, and downloads the
Jellyfin 12.4 server to `/tmp/jellyfin-live` (where `tools/live-server.sh` looks by default). Its network allows
GitHub, `repo.jellyfin.org` and all twelve of Jellyfin's download mirrors, so `tools/live-server.sh` can run a real
Jellyfin. The session's GitHub access reaches other repositories through git (clones of public ones work) but not
their release or archive downloads: jellyfin-web's `npm ci` stops on `classlist.js`, a GitHub tarball for old browsers;
to run jellyfin-web's own tests or build, drop that one package (Node 24 and npm 11 are expected; `npx npm@11 ci
--engine-strict=false` works on Node 22). A conversation in the Default
environment lacks these: say so to the user rather than working around it.

Before a release that changes a settings page or a device script, run the plugins in a real Jellyfin
(`./tools/live-server.sh`, then `node tools/live-pages.js <dir>`; README *Checking the plugins in a real Jellyfin*), and
say in the pull request what was checked live and what still needs a device.

## Releasing a plugin version: the usual process

Follow the steps in `README.md` under *Releasing*, every time and in that order. The GitHub release is created before
the pull request is merged. In a Claude session:

- **Claude sessions can't create GitHub releases**: the API refuses ("Creating, editing, or deleting releases is not
  permitted for this session type"). At step 5, send the user the exact zip and notes file from `artifacts/` (as files
  they can download), with both ways to create the release: the website (*Target*, then the **Branches** tab, then the
  pull request's branch; the *Recent commits* tab lists only `main`'s commits) and the `gh release create` command
  with `--target <the full head SHA>` and `--prerelease`. Then wait for the user to say it is published.
- **Check `main` before each step.** Other conversations push too. Before opening the pull request and again right
  before merging, `git fetch origin main`; if it moved, merge it into the branch, run `./build.sh`, confirm the new
  version still reports `unchanged`, push, and if the release isn't created yet, give the user the new head commit as
  its target.
- **Never merge before the release exists and checks out** (README step 6: tag on the head commit, zip MD5 equal to
  `manifest.json`). Merge through the API with `merge_method=merge` and `sha` set to the head SHA from
  `git rev-parse HEAD`; never type a SHA by hand.
- **Run `./build.sh --manifest` once per version.** After that, rebuild without `--manifest` and expect `unchanged`.
  A published version that reports `CHANGED` is refused by the packager: leave it, and never `--replace` a version
  that has been published.
- **After merging**, verify README step 8, then fast-forward the working branch to `main`.
- In pull request text, put jellyfin issue references in code spans (`` `jellyfin-web #1234` ``), so GitHub doesn't add
  mention notes to jellyfin's public issues.

## Settings pages and other UI: the design system

Every plugin's settings page, new plugins' included, follows the design in `README.md` under *Settings pages*. The
fuller record is the user's design system in Claude, https://claude.ai/artifact/9LLEitRcwWuhbUuxMfvJcE (Artifact tool,
`read` its `project/README.md`; it also covers the plugin images in `tools/plugin-images.html`). Read both before you
build or change a page, start a new plugin's page from that pattern, and give it a jsdom test in `tests/js/page.test.js`.
When a page needs something the design doesn't cover yet, say so to the user and add it to both, so the next
conversation finds it.
