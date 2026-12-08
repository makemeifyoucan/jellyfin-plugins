#!/usr/bin/env bash
# Checks that DogEar's plugin code changed only in where code sits, comments, usings and layout since <base>:
#
#   DogEar/tools/check-moves.sh <base> [<head>] [--dll]      (no <head>: the working tree, new files included)
#
# Each changed script in Web/ goes through check-moves.js (the same statements in the same order in every scope), and
# the C# through check-moves-cs.py (the same code lines, serialized member order and static initializers). Changed files
# neither covers (CSS, HTML, the project file) are listed: read those yourself.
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
[ -n "$BASE" ] || { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
git rev-parse --verify -q "$BASE^{commit}" >/dev/null || { echo "no commit $BASE" >&2; exit 2; }
[ -z "$HEAD" ] || git rev-parse --verify -q "$HEAD^{commit}" >/dev/null || { echo "no commit $HEAD" >&2; exit 2; }

TMP=$(mktemp -d) || exit 2
trap 'rm -rf "$TMP"' EXIT

if [ -n "$HEAD" ]; then
    CHANGED=$(git diff --name-only "$BASE" "$HEAD" -- "$SRC")
else
    CHANGED=$( { git diff --name-only "$BASE" -- "$SRC"; git ls-files --others --exclude-standard -- "$SRC"; } | sort -u)
fi
[ -n "$CHANGED" ] || { echo "OK: nothing in $SRC changed"; exit 0; }

STATUS=0 UNCHECKED=() CS=0
while IFS= read -r f; do
    case "$f" in
        "$SRC"/Web/*.js)
            new="$TMP/new.js"
            if [ -n "$HEAD" ]; then git show "$HEAD:$f" > "$new" 2>/dev/null || : > "$new"; else cp "$f" "$new" 2>/dev/null || : > "$new"; fi
            if ! git show "$BASE:$f" > "$TMP/old.js" 2>/dev/null; then echo "DIFFERENT: $f is new"; STATUS=1; continue; fi
            if [ ! -s "$new" ]; then echo "DIFFERENT: $f is gone"; STATUS=1; continue; fi
            out=$(node DogEar/tools/check-moves.js "$TMP/old.js" "$new"); rc=$?
            printf '%s\n' "$out" | sed "s|$TMP/new.js|$f|g; s|$TMP/old.js|$f (base)|g"
            [ $rc = 0 ] || STATUS=$(( rc > STATUS ? rc : STATUS ))
            ;;
        *.cs) CS=1 ;;
        *) UNCHECKED+=("$f") ;;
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
