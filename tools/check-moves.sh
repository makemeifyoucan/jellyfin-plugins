#!/usr/bin/env bash
# Checks that a commit (or the working tree) changed only where code sits, comments, usings and layout since <base>:
#
#   tools/check-moves.sh --plugin <Folder> <base> [<head>] [--dll]   (no <head>: the working tree, new files included)
#
# Each changed script in the repository goes through check-moves.js (the same statements in the same order in every
# scope; a renamed one against its old name), one written in parts (tools/strip.js) as the whole script its parts make, so
# code may move between the script and its parts, and the plugin's C# (the folder of <Folder>/Jellyfin.Plugin.*/*.csproj)
# through check-moves-cs.py (the same members, each whole, serialized member order and static initializers). Every other
# changed file (CSS, HTML, the project file, tests' C#, README, other plugins' C#) is listed as not checked: read those
# yourself. Without --plugin, all C# is listed as not checked.
#
# --dll also builds the plugin's two versions without a PDB and expects the same DLL, byte for byte. That holds when only
# usings, comments or layout changed; moving a member changes the metadata order, so a reorganization that moves members
# differs there even when the checks above pass. The builds load the CPU: run it through the lock (CLAUDE.md).
#
# Exit 0: only layout changed. Exit 1: something else changed (printed). Exit 2: can't check.
set -uo pipefail
# No CDPATH: called by a relative path (tools/...), cd would look for that folder there first.
CDPATH= cd -- "$(dirname "$0")/.." || exit 2
usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

BASE="" HEAD="" DLL=0 PLUGIN=""
while [ $# -gt 0 ]; do
    case "$1" in
        --dll) DLL=1 ;;
        --plugin) [ $# -ge 2 ] || usage; PLUGIN="$2"; shift ;;
        --plugin=*) PLUGIN="${1#--plugin=}" ;;
        -*) echo "unknown option: $1" >&2; exit 2 ;;
        *) if [ -z "$BASE" ]; then BASE="$1"; elif [ -z "$HEAD" ]; then HEAD="$1"; else echo "too many arguments" >&2; exit 2; fi ;;
    esac
    shift
done
[ -n "$BASE" ] || usage
SRC="" PROJ=""
if [ -n "$PLUGIN" ]; then
    PLUGIN="${PLUGIN%/}"
    projects=( "$PLUGIN"/Jellyfin.Plugin.*/*.csproj )
    [ ${#projects[@]} = 1 ] && [ -f "${projects[0]}" ] || { echo "no single plugin project in $PLUGIN/Jellyfin.Plugin.*/" >&2; exit 2; }
    PROJ="${projects[0]}" SRC="$(dirname "$PROJ")"
fi
[ $DLL = 0 ] || [ -n "$PLUGIN" ] || { echo "--dll needs --plugin <Folder>" >&2; exit 2; }
git rev-parse --verify -q "$BASE^{commit}" >/dev/null || { echo "no commit $BASE" >&2; exit 2; }
[ -z "$HEAD" ] || git rev-parse --verify -q "$HEAD^{commit}" >/dev/null || { echo "no commit $HEAD" >&2; exit 2; }

TMP=$(mktemp -d) || exit 2
trap 'rm -rf "$TMP"' EXIT

# One line per changed file: its status, and its path (a renamed or copied file: its old path, then its new one).
if [ -n "$HEAD" ]; then
    CHANGED=$(git diff --name-status -M "$BASE" "$HEAD")
else
    CHANGED=$( { git diff --name-status -M "$BASE"; git ls-files --others --exclude-standard | sed 's/^/A\t/'; } | sort -u -k2)
fi
[ -n "$CHANGED" ] || { echo "OK: nothing changed"; exit 0; }

show() {   # one version of a file, or nothing when it isn't there
    if [ -n "$1" ]; then git show "$1:$2" 2>/dev/null; else cat "$2" 2>/dev/null; fi
}

there() {   # whether a path is in one version
    if [ -n "$1" ]; then git cat-file -e "$1:$2" 2>/dev/null; else [ -e "$2" ]; fi
}

# The script written in parts a .js file belongs to, in either version: x.js for a file under x/, and for x.js itself when
# there is an x/. Nothing for any other file.
parted() {
    local at=${1%.js}
    while [ "$at" != . ] && [ "$at" != / ]; do
        if { there "$BASE" "$at.js" || there "$HEAD" "$at.js"; } && { there "$BASE" "$at" || there "$HEAD" "$at"; }; then
            printf '%s\n' "$at.js"
            return
        fi
        at=$(dirname "$at")
    done
}

compare() {   # $TMP/old.js and $TMP/new.js, under these names
    local out rc
    out=$(node tools/check-moves.js "$TMP/old.js" "$TMP/new.js"); rc=$?
    printf '%s\n' "$out" | sed "s|$TMP/new.js|$2|g; s|$TMP/old.js|$1 (base)|g"
    [ $rc = 0 ] || STATUS=$(( rc > STATUS ? rc : STATUS ))
}

STATUS=0 UNCHECKED=() CS=0
PARTED=()   # the scripts written in parts that changed: each is compared whole, once, below
while IFS=$'\t' read -r status old new; do
    [ -n "$new" ] || new=$old
    case "$new" in
        node_modules/*|*/node_modules/*) UNCHECKED+=("$new") ;;
        *.js)
            oldwhole=$(parted "$old") newwhole=$(parted "$new")
            if [ -n "$oldwhole$newwhole" ]; then
                [ -z "$oldwhole" ] || PARTED+=("$oldwhole")
                [ -z "$newwhole" ] || PARTED+=("$newwhole")
                if [ -z "$oldwhole" ] && [ "${status:0:1}" = R ]; then echo "DIFFERENT: $old is gone"; STATUS=1; fi
                if [ -z "$newwhole" ]; then echo "DIFFERENT: $new is new"; STATUS=1; fi
                continue
            fi
            if [ "${status:0:1}" = A ]; then echo "DIFFERENT: $new is new"; STATUS=1; continue; fi
            if [ "${status:0:1}" = D ]; then echo "DIFFERENT: $new is gone"; STATUS=1; continue; fi
            show "$BASE" "$old" > "$TMP/old.js"
            show "$HEAD" "$new" > "$TMP/new.js"
            label=$new; [ "$old" = "$new" ] || label="$new (renamed from $old)"
            compare "$old" "$label"
            ;;
        *.cs) if [ -n "$SRC" ] && [ "${new#"$SRC"/}" != "$new" ]; then CS=1; else UNCHECKED+=("$new"); fi ;;
        *) if [ "$old" = "$new" ]; then UNCHECKED+=("$new"); else UNCHECKED+=("$new (renamed from $old)"); fi ;;
    esac
done <<< "$CHANGED"
while IFS= read -r script; do
    [ -n "$script" ] || continue
    if ! there "$BASE" "$script"; then echo "DIFFERENT: $script is new"; STATUS=1; continue; fi
    if ! there "$HEAD" "$script"; then echo "DIFFERENT: $script is gone"; STATUS=1; continue; fi
    if node tools/join.js "$script" "$BASE" > "$TMP/old.js" && node tools/join.js "$script" ${HEAD:+"$HEAD"} > "$TMP/new.js"; then
        compare "$script, whole" "$script, whole"
    else
        STATUS=2
    fi
done < <(printf '%s\n' "${PARTED[@]:-}" | sort -u)

if [ $CS = 1 ]; then
    python3 tools/check-moves-cs.py --plugin "$PLUGIN" "$BASE" ${HEAD:+"$HEAD"}; rc=$?
    [ $rc = 0 ] || STATUS=$(( rc > STATUS ? rc : STATUS ))
fi

if [ $DLL = 1 ]; then
    # The repository's build files outside the plugin's project, those a version has (Directory.Build.targets and
    # .editorconfig came later, and the strip step in tools/ after them), each at its path in the repository; the
    # plugin's build.yaml too, as tools/strip.js strips only a plugin's scripts.
    ROOTFILES="Directory.Build.props Directory.Build.targets .editorconfig tools/strip.js tools/strip-scripts.targets
        $PLUGIN/build.yaml"
    tree() {   # the sources of one version, laid out as in the repository, so the root build files apply
        mkdir -p "$TMP/$1"
        if [ -n "$2" ]; then
            # shellcheck disable=SC2086
            git archive "$2" $(git ls-tree --name-only "$2" $ROOTFILES) "$SRC" | tar -x -C "$TMP/$1"
        else
            # shellcheck disable=SC2046
            tar -c --exclude=bin --exclude=obj $(for f in $ROOTFILES; do [ -f "$f" ] && echo "$f"; done) "$SRC" \
                | tar -x -C "$TMP/$1"
        fi
    }
    build() {
        # Warnings don't fail it: a base with an unused using must build to be compared with the commit that removes it.
        dotnet build "$TMP/$1/$PROJ" -c Release -nologo -v quiet -p:DebugType=none -p:TreatWarningsAsErrors=false \
            -o "$TMP/$1/out" > "$TMP/$1.log" 2>&1 || { echo "build of $1 failed:"; tail -20 "$TMP/$1.log"; return 1; }
    }
    if tree base "$BASE" && tree head "$HEAD" && build base && build head; then
        dll="$(basename "$PROJ" .csproj).dll"
        if cmp -s "$TMP/base/out/$dll" "$TMP/head/out/$dll"; then
            echo "OK: the DLL is byte-identical (built without a PDB)"
        else
            echo "DIFFERENT: the DLL differs (expected only if members moved; see the top of this script)"
            STATUS=1
        fi
    else
        STATUS=2
    fi
fi

for f in "${UNCHECKED[@]}"; do echo "NOT CHECKED (read it yourself): $f"; done
exit $STATUS
