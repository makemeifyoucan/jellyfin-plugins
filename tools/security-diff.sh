#!/usr/bin/env bash
# Sets this checkout up so that /security-review reads what a release ships: the plugin's server code (C#) since an
# earlier commit. The command reads "git diff origin/HEAD...", what the branch has and main doesn't, and most of what a
# release ships is on main already. So this makes two local commits on top of HEAD: one with the C# as it was there,
# which origin/HEAD is pointed at, and one that puts HEAD's back, which is checked out. No file changes, and nothing
# is pushed.
#
#   tools/security-diff.sh <Folder> <from> [<path>...]
#   tools/security-diff.sh --done    back on the branch, origin/HEAD on origin/main
#
#   <from>   a commit or a tag (docs/reviews.md, *A release's security review*, says which), or "none": all of its C#
#   <path>   a folder or file in Jellyfin.Plugin.<Folder>/, to read one part. Over 200 KB, take the diff in parts, one
#            run each (no --done needed in between): more is too much for one reader.
#
# Over about 50 KB the command shows only the start of the diff, and names the file that has it whole: the review reads
# that file to its end.
#
# Exit code 3: none of that C# changed, so there is nothing to review.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
saved="$(git rev-parse --git-path security-diff-branch)"

back() {
    [ -f "$saved" ] || return 0
    git checkout -q "$(cat "$saved")"
    rm -f -- "$saved"
    git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
}

if [ "${1:-}" = --done ]; then back; exit 0; fi
[ $# -ge 2 ] || { sed -n '2,19s/^# \{0,1\}//p' "$0" >&2; exit 2; }
folder="$1"; given="$2"; shift 2
project="$folder/Jellyfin.Plugin.$folder"
[ -d "$project" ] || { echo "no $project" >&2; exit 2; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "commit first: it reads commits alone" >&2; exit 2; }
if [ "$given" = none ]; then
    from="$(git hash-object -t tree /dev/null)"
else
    git rev-parse -q --verify "$given^{commit}" >/dev/null || git fetch -q origin "refs/tags/$given:refs/tags/$given"
    from="$(git rev-parse --verify "$given^{commit}")"
fi
back

paths=()
for p in "${@:-.}"; do
    case "$p" in
        .) paths+=(":(glob)$project/**/*.cs") ;;
        *.cs) paths+=("$project/$p") ;;
        *) paths+=(":(glob)$project/${p%/}/**/*.cs") ;;
    esac
done
size="$(git diff "$from" HEAD -- "${paths[@]}" | wc -c)"
[ "$size" -gt 0 ] || { echo "no C# of $folder changed since $given in: ${*:-the whole project}"; exit 3; }

index="$(mktemp -u)"
trap 'rm -f -- "$index"' EXIT
GIT_INDEX_FILE="$index" git read-tree HEAD
git diff --binary --full-index HEAD "$from" -- "${paths[@]}" | GIT_INDEX_FILE="$index" git apply --cached
base="$(git commit-tree -p HEAD -m "$folder's C# as of $given" "$(GIT_INDEX_FILE="$index" git write-tree)")"
top="$(git commit-tree -p "$base" -m "$folder's C# since $given" 'HEAD^{tree}')"
git symbolic-ref -q --short HEAD > "$saved" || git rev-parse HEAD > "$saved"
git update-ref --no-deref refs/remotes/origin/HEAD "$base"
git checkout -q --detach "$top"

git diff --stat origin/HEAD...
echo "$((size / 1024)) KB. Now /security-review, then tools/security-diff.sh --done"
[ "$size" -le 204800 ] || echo "Over 200 KB: take it in parts, by <path>."
