#!/usr/bin/env bash
# Checks that a commit (or the working tree) changed only where code sits, comments, usings and layout since <base>:
#
#   DogEar/tools/check-moves.sh <base> [<head>] [--dll]      (no <head>: the working tree, new files included)
#
# Each changed script goes through check-moves.js (the same statements in the same order in every scope; a renamed one
# against its old name), and DogEar's plugin C# through check-moves-cs.py (the same members, each whole, serialized
# member order and static initializers). Every other changed file in the repository (CSS, HTML, the project file, the
# integration tests, README, other plugins' C#) is listed as not checked: read those yourself.
#
# --dll also builds both versions without a PDB and expects the same DLL, byte for byte. That holds when only usings,
# comments or layout changed; moving a member changes the metadata order, so a reorganization that moves members
# differs there even when the checks above pass. The builds load the CPU: run it through the lock (CLAUDE.md).
#
# Exit 0: only layout changed. Exit 1: something else changed (printed). Exit 2: can't check.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 2
SRC=DogEar/Jellyfin.Plugin.DogEar

BASE="" HEAD="" DLL=0
for arg in "$@"; do
    case "$arg" in
        --dll) DLL=1 ;;
        -*) echo "unknown option: $arg" >&2; exit 2 ;;
        *) if [ -z "$BASE" ]; then BASE="$arg"; elif [ -z "$HEAD" ]; then HEAD="$arg"; else echo "too many arguments" >&2; exit 2; fi ;;
    esac
done
[ -n "$BASE" ] || { sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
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

STATUS=0 UNCHECKED=() CS=0
while IFS=$'\t' read -r status old new; do
    [ -n "$new" ] || new=$old
    case "$new" in
        node_modules/*|*/node_modules/*) UNCHECKED+=("$new") ;;
        *.js)
            if [ "${status:0:1}" = A ]; then echo "DIFFERENT: $new is new"; STATUS=1; continue; fi
            if [ "${status:0:1}" = D ]; then echo "DIFFERENT: $new is gone"; STATUS=1; continue; fi
            show "$BASE" "$old" > "$TMP/old.js"
            show "$HEAD" "$new" > "$TMP/new.js"
            label=$new; [ "$old" = "$new" ] || label="$new (renamed from $old)"
            out=$(node DogEar/tools/check-moves.js "$TMP/old.js" "$TMP/new.js"); rc=$?
            printf '%s\n' "$out" | sed "s|$TMP/new.js|$label|g; s|$TMP/old.js|$old (base)|g"
            [ $rc = 0 ] || STATUS=$(( rc > STATUS ? rc : STATUS ))
            ;;
        "$SRC"/*.cs) CS=1 ;;
        *) if [ "$old" = "$new" ]; then UNCHECKED+=("$new"); else UNCHECKED+=("$new (renamed from $old)"); fi ;;
    esac
done <<< "$CHANGED"

if [ $CS = 1 ]; then
    python3 DogEar/tools/check-moves-cs.py "$BASE" ${HEAD:+"$HEAD"}; rc=$?
    [ $rc = 0 ] || STATUS=$(( rc > STATUS ? rc : STATUS ))
fi

if [ $DLL = 1 ]; then
    tree() {   # the sources of one version, laid out as in the repository, so Directory.Build.props applies
        mkdir -p "$TMP/$1"
        if [ -n "$2" ]; then
            git archive "$2" Directory.Build.props "$SRC" | tar -x -C "$TMP/$1"
        else
            cp Directory.Build.props "$TMP/$1/" && tar -c --exclude=bin --exclude=obj "$SRC" | tar -x -C "$TMP/$1"
        fi
    }
    build() {
        dotnet build "$TMP/$1/$SRC/Jellyfin.Plugin.DogEar.csproj" -c Release -nologo -v quiet -p:DebugType=none \
            -o "$TMP/$1/out" > "$TMP/$1.log" 2>&1 || { echo "build of $1 failed:"; tail -20 "$TMP/$1.log"; return 1; }
    }
    if tree base "$BASE" && tree head "$HEAD" && build base && build head; then
        if cmp -s "$TMP/base/out/Jellyfin.Plugin.DogEar.dll" "$TMP/head/out/Jellyfin.Plugin.DogEar.dll"; then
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
