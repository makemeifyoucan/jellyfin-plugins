#!/usr/bin/env python3
"""Checks that DogEar's C# changed only in where code sits, comments, usings and layout between two versions:

    python3 DogEar/tools/check-moves-cs.py <base> [<head>]      (no <head>: the working tree)

1. The same code lines, counted, apart from comments, usings, namespace lines, lone braces and the extra type headers
   a split into partial files adds (a type declared in several files compares as one set of declarations).
2. The same order of serialized members in each type declared in one file: System.Text.Json and XmlSerializer follow
   declaration order (public properties, expression-bodied ones included, and public fields). A type split over several
   files has no order the code can rely on, so only its set of members is compared; a stored shape must stay in one file.
3. The same order of static field initializers in each file of a type (they run in that order), and no initializer
   reading a static of the same type declared in another of its files (across files the compiler picks the order).

Exit 0: nothing changed but layout. Exit 1: each difference is printed. Exit 2: can't check.
"""
import collections, pathlib, re, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = 'DogEar/Jellyfin.Plugin.DogEar'

TYPE = re.compile(r'^(?:\[.*\]\s*)?(?:(?:public|internal|private|protected|file|sealed|static|abstract|readonly|partial'
                  r'|unsafe|new|ref)\s+)*(class|record|struct|interface|enum)\s+(\w+)')
MEMBER = re.compile(r'^(?:public)\s+(?!(?:static|const|class|record|struct|interface|enum|delegate|event|abstract|override'
                    r'|virtual)\b)[\w<>\[\],?.\s]+?\s(\w+)\s*(\{|=>|=(?!>)|;)')
STATIC_INIT = re.compile(r'^(?:(?:public|internal|private|protected)\s+)?(?:static\s+readonly|readonly\s+static|static)\s+'
                         r'(?!class|record|struct)[\w<>\[\],?.\s]+?\s(\w+)\s*=(?!>)(.*)$')
STATIC_NAME = re.compile(r'\bstatic\b(?!\s+(?:class|record|struct))[^=(;{]*?\s(\w+)\s*(?:\{|=>|=|;)')


def git(*args):
    return subprocess.run(['git', *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def sources(rev):
    if rev is None:
        return {str(p.relative_to(ROOT)): p.read_text(encoding='utf-8') for p in (ROOT / SRC).rglob('*.cs')
                if not {'bin', 'obj'} & set(p.relative_to(ROOT / SRC).parts)}
    names = [n for n in git('ls-tree', '-r', '--name-only', rev, '--', SRC).split('\n') if n.endswith('.cs')]
    return {n: git('show', f'{rev}:{n}') for n in names}


def scan(files):
    """Code lines, type declarations, members in order and static initializers, from one version's files."""
    code, decls = collections.Counter(), collections.defaultdict(set)
    members = collections.defaultdict(lambda: collections.defaultdict(list))   # type -> file -> member lines
    statics = collections.defaultdict(lambda: collections.defaultdict(list))   # type -> file -> (name, initializer)
    names = collections.defaultdict(dict)                                       # type -> static name -> file
    for path, src in files.items():
        namespace, stack, lines = '', [], src.split('\n')
        for i, raw in enumerate(lines):
            line = raw.strip()
            if not line or line.startswith('//'):
                continue
            if line == '{':
                continue
            indent = len(raw) - len(raw.lstrip(' '))
            while stack and indent <= stack[-1][0]:
                stack.pop()
            if line.startswith('namespace '):
                namespace = line[len('namespace '):].rstrip(';').strip()
                continue
            if line.startswith('using ') or line in ('}', '};'):
                continue
            m = TYPE.match(line)
            if m:
                key = '.'.join([namespace] + [s[1] for s in stack] + [m.group(2)])
                # A type split over files repeats its header, often without the base list: compare the words of all
                # its headers together, partial aside.
                decls[key] |= set(re.findall(r'[\w<>.?\[\]]+|:', line)) - {'partial'}
                stack.append((indent, m.group(2), key))
                continue
            code[line] += 1
            if not stack or indent != stack[-1][0] + 4:
                continue
            key = stack[-1][2]
            if MEMBER.match(line):
                members[key][path].append(re.sub(r'\s+', ' ', line))
            s = STATIC_NAME.search(line)
            if s and 'const ' not in line:
                names[key][s.group(1)] = path
            s = STATIC_INIT.match(line)
            if s:
                init, j = s.group(2), i
                while ';' not in init and j + 1 < len(lines):   # an initializer over several lines
                    j += 1
                    init += ' ' + lines[j].strip()
                statics[key][path].append((s.group(1), init))
    return code, decls, members, statics, names


def main():
    if len(sys.argv) not in (2, 3):
        print(__doc__, file=sys.stderr)
        return 2
    base, head = sys.argv[1], (sys.argv[2] if len(sys.argv) == 3 else None)
    try:
        a, b = scan(sources(base)), scan(sources(head))
    except subprocess.CalledProcessError as e:
        print('check-moves-cs.py: ' + (e.stderr or str(e)).strip(), file=sys.stderr)
        return 2
    problems = 0

    gone, new = a[0] - b[0], b[0] - a[0]
    if gone or new:
        problems += 1
        print('DIFFERENT code lines (- only in base, + only in head):')
        for sign, lines in (('-', gone), ('+', new)):
            for line, n in sorted(lines.items())[:40]:
                print(f'  {sign} {line}' + (f'   (x{n})' if n > 1 else ''))
    for key in sorted(set(a[1]) | set(b[1])):
        if a[1].get(key) != b[1].get(key):
            problems += 1
            print(f'DIFFERENT type header of {key}: base {sorted(a[1].get(key, []))} head {sorted(b[1].get(key, []))}')

    for key in sorted(set(a[2]) | set(b[2])):
        ma, mb = a[2].get(key, {}), b[2].get(key, {})
        if len(ma) <= 1 and len(mb) <= 1:
            la, lb = (next(iter(m.values()), []) for m in (ma, mb))
            if la != lb:
                problems += 1
                i = next(i for i in range(max(len(la), len(lb))) if i >= len(la) or i >= len(lb) or la[i] != lb[i])
                print(f'DIFFERENT member order in {key}, from member {i + 1}:\n  base: {la[i:i + 3]}\n  head: {lb[i:i + 3]}')
        else:
            sa, sb = (collections.Counter(x for v in m.values() for x in v) for m in (ma, mb))
            if sa != sb:
                problems += 1
                print(f'DIFFERENT members of {key} (declared in several files): {sorted((sa - sb) | (sb - sa))}')
            stored = [f for f, v in mb.items() if v and any('{ get; set; }' in x for x in v)]
            if len(mb) > 1 and stored and len(ma) <= 1:
                problems += 1
                print(f'DIFFERENT {key} now spreads settable properties over {len(mb)} files: its serialized order is '
                      'no longer fixed')

    for key in sorted(set(a[3]) | set(b[3])):
        # Two initializers that shared a file in base and share one in head keep their order; ones now in different
        # files have none (the cross-file check below covers what that can break).
        where = {n: (f, i) for f, v in a[3].get(key, {}).items() for i, (n, _) in enumerate(v)}
        for path, inits in b[3].get(key, {}).items():
            for i, (x, _) in enumerate(inits):
                for y, _ in inits[i + 1:]:
                    if x in where and y in where and where[x][0] == where[y][0] and where[x][1] > where[y][1]:
                        problems += 1
                        print(f'DIFFERENT static initializer order in {key}: {x} now runs before {y} ({path})')
        for path, inits in b[3].get(key, {}).items():
            for name, init in inits:
                for other, where in b[4].get(key, {}).items():
                    if where != path and other != name and re.search(rf'\b{re.escape(other)}\b', init):
                        problems += 1
                        print(f'DIFFERENT {key}.{name} ({path}) reads {other}, a static in {where}: '
                              'across partial files the compiler picks which initializer runs first')

    count = lambda s: sum(len(v) for t in s.values() for v in t.values())
    print(('DIFFERENT' if problems else 'OK') + f': C# ({sum(b[0].values())} code lines, {len(b[1])} type declarations, '
          f'{count(b[2])} serialized members, {count(b[3])} static initializers)')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
