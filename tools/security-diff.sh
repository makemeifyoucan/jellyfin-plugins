#!/usr/bin/env bash
# Makes a copy of the repository in which /security-review reads what a release ships: the plugin's server code (C#)
# since the last release's security review. The command reads "git diff origin/HEAD...", what the branch has and main
# doesn't, and most of what a release ships is on main already. So the copy, ../security-review-<Folder>, has two
# commits on top of this HEAD: one with the C# as it was, which its origin/HEAD is, and one with HEAD's again. This
# checkout stays as it is: make the fixes here.
#
#   tools/security-diff.sh <Folder> <from> [<path>...]
#
#   <from>   last: the commit that the last "Security-Reviewed: <Folder> <commit>" line in the history names;
#            a commit or a tag; or none, for all of its C#
#   <path>   folders or files in Jellyfin.Plugin.<Folder>/, to read a part. Over 200 KB, take the diff in parts, one
#            run each: more is too much for one reader. Each run makes the copy anew.
#
# Over about 50 KB the command shows only the start of the diff, and names the file that has it whole: the review reads
# that file to its end.
#
# Exit code 3: none of that C# changed, so there is nothing to review.
set -euo pipefail
CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
fail() { echo "$1" >&2; exit 2; }

[ $# -ge 2 ] || fail "usage: tools/security-diff.sh <Folder> <from> [<path>...]; its header says more"
folder="$1"; given="$2"; shift 2
project="$folder/Jellyfin.Plugin.$folder"
[ -d "$project" ] || fail "no $project"
[ -z "$(git status --porcelain -- "$project")" ] || fail "commit $project first: only commits are read"

if [ "$given" = last ]; then
    line="^Security-Reviewed: $folder "
    from="$(git log --format=%B --grep="$line" | sed -n "s/$line//p" | sed -n 1p)"
    if [ -z "$from" ]; then
        [ "$(git rev-parse --is-shallow-repository)" = false ] ||
            fail "not in this history, which is cut short: git fetch --unshallow first"
        fail "no security review of $folder yet: give the last release's tag, or none before a first release"
    fi
elif [ "$given" = none ]; then
    from="$(git hash-object -t tree /dev/null)"
else
    from="$given"
    git rev-parse -q --verify "$from^{commit}" >/dev/null || git fetch -q origin "refs/tags/$from:refs/tags/$from"
fi

# A part's C#, as git's own pattern: a file, or all in a folder (the whole project's for an empty name).
csharp() { case "$1" in *.cs) echo "$project/$1" ;; *) echo ":(glob)$project/${1:+${1%/}/}**/*.cs" ;; esac; }
paths=()
for p in "${@:-}"; do
    path="$(csharp "$p")"
    [ -n "$(git ls-files -- "$path")$(git diff --name-only "$from" HEAD -- "$path")" ] || fail "no C# in $project/$p"
    paths+=("$path")
done
size() { git diff "$from" HEAD -- "$@" | wc -c; }
total="$(size "${paths[@]}")"
[ "$total" -gt 0 ] || { echo "no C# of $folder changed since $given in: ${*:-the whole project}"; exit 3; }

copy="$(dirname -- "$PWD")/security-review-$folder"
rm -rf -- "$copy"
git init -q -- "$copy"
git rev-parse --path-format=absolute --git-path objects > "$copy/.git/objects/info/alternates"
shallow="$(git rev-parse --git-path shallow)"
[ ! -f "$shallow" ] || cp -- "$shallow" "$copy/.git/shallow"
head="$(git rev-parse HEAD)"
patch="$(mktemp)"
trap 'rm -f -- "$patch"' EXIT
git diff --binary --full-index HEAD "$from" -- "${paths[@]}" > "$patch"
commit() { git -c user.name=security-diff -c user.email=noreply@localhost commit -qm "$1"; }
(
    cd -- "$copy"
    git checkout -q --detach "$head"
    git apply --index "$patch"
    commit "$folder's C# as of $given"
    git update-ref --no-deref refs/remotes/origin/HEAD HEAD
    git apply --index -R "$patch"
    commit "$folder's C# since $given"
    git diff --stat origin/HEAD...
)

if [ "$total" -gt 204800 ]; then
    echo "$((total / 1024)) KB is over 200: take it in parts, by <path>. What changed, in KB:"
    git diff --name-only "$from" HEAD -- "${paths[@]}" | sed "s|^$project/||; s|/.*||" | sort -u |
        while read -r part; do echo "  $(($(size "$(csharp "$part")") / 1024)) $part"; done
fi
echo "1. cd $copy, then /security-review there, then back here, and rm -rf $copy"
echo "2. For the manifest commit's message: Security-Reviewed: $folder $head"
