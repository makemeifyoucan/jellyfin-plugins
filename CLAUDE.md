# Notes for Claude sessions in this repository

Several Claude conversations work on this repository, often at the same time (one per plugin, or more), and all of
them land work on `main` through pull requests. Read `README.md` first; this file adds what a Claude session has to do
differently.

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
