#!/usr/bin/env python3
"""Checks that a plugin's C# changed only in where code sits, comments, usings and layout between two versions:

    python3 tools/check-moves-cs.py --plugin <Folder> <base> [<head>]      (no <head>: the working tree)

The plugin's C# is the folder of <Folder>/Jellyfin.Plugin.*/*.csproj (its tests' C# isn't checked).

1. The same members, each compared whole: a member's attributes, signature and body are one block of lines, so a member
   can move (within its type, or to another file of a partial type) but nothing inside it can, not even the order of
   two statements. Comments, blank lines, usings outside types, namespace lines and a type's own braces aren't code; a
   comment at the end of a code line is part of it. An enum's body is one block (its order sets the values).
2. The same type headers: the words of all of a type's headers together (a split into partial files repeats the
   header, often without the base list), and a positional record's or primary constructor's parameters in order.
3. The same order of serialized members in each type declared in one file: System.Text.Json and XmlSerializer follow
   declaration order (public properties, expression-bodied ones included, and public fields). A type split over several
   files has no order the code can rely on, so only its set of members is compared; a stored shape must stay in one file.
4. The same order of static field and property initializers in each file of a type (they run in that order), and no
   new initializer naming a static field, property or method of the same type declared in another of its files
   (across files the compiler picks the order, and a method can read a static that hasn't been set yet); one base
   already had isn't this change's.

It relies on the code's layout (four spaces a level, as the build's formatting keeps it), and it can't check a string
literal that spans lines (exit 2). Exit 0: nothing changed but layout. Exit 1: each difference is printed. Exit 2: can't
check.
"""
import collections, pathlib, re, subprocess, sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ''   # the plugin's source folder, from --plugin

TYPE = re.compile(r'^(?:\[.*\]\s*)?(?:(?:public|internal|private|protected|file|sealed|static|abstract|readonly|partial'
                  r'|unsafe|new|ref)\s+)*(class|record\s+struct|record|struct|interface|enum)\s+(\w+)')
# A type as a member declaration names it: words, generics, arrays, nullables, and tuples (parentheses only in pairs, so
# a method's parameter list never reads as part of a type).
TYPE_EXPR = r'(?:\((?:[^()]|\([^()]*\))*\)|[\w<>\[\],?.\s])+?'
MEMBER = re.compile(r'^(?:\[.*?\]\s*)*public\s+(?!(?:static|const|class|record|struct|interface|enum|delegate|event)\b)'
                    + TYPE_EXPR + r'\s(\w+)\s*(\{|=>|=(?!>)|;)')
# A static member declared on a line (read on its code, literals blanked): its attributes (brackets one deep inside:
# typeof(int[][])), its modifiers before static (any words: private protected), static, then those that can follow it
# (static readonly, static volatile). A static lambda's static comes after other text.
BRACKETS = r'\[(?:[^\[\]]|\[(?:[^\[\]]|\[[^\[\]]*\])*\])*\]'   # brackets, two deep inside
STATIC = r'^(?:' + BRACKETS + r'\s*)*(?:\w+\s+)*static\b(?!\s+(?:class|record|struct))'
STATIC_INIT = re.compile(STATIC + r'\s+(?:(?:readonly|volatile|new|unsafe)\s+)*' + TYPE_EXPR
                         + r'\s(\w+)\s*(?:\{\s*get;\s*(?:(?:\w+\s+)?(?:set|init);\s*)?\}\s*)?=(?![>=])(.*)$')
STATIC_NAME = re.compile(STATIC + r'\s+' + TYPE_EXPR + r'\s(\w+)\s*(?:\{|=>|=|;)')
STATIC_METHOD = re.compile(STATIC + r'[^=;{]*?\s(\w+)\s*(?:<[^>]*>)?\s*\(')
NAMELESS = re.compile(r'\b(?:const|operator)\s')   # a constant or an operator: no static an initializer can read early
SETTABLE = re.compile(r'\b(?:set|init)\s*;')
# A string literal's start: its prefixes ($ interpolated, @ verbatim) and its run of quotes (three or more: raw).
STRING_START = re.compile(r'([$@]*)("+)')
CHAR = re.compile(r"'(?:\\.[^']*|[^'\\])'")   # a char literal: '"', '\'', '\u0022'
LITERAL_OR_COMMENT = re.compile(r'["\'/]')   # a line with none of these is all code


class CantCheck(Exception):
    pass


def git(*args):
    return subprocess.run(['git', *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def sources(rev):
    if rev is None:
        return {str(p.relative_to(ROOT)): p.read_text(encoding='utf-8') for p in (ROOT / SRC).rglob('*.cs')
                if not {'bin', 'obj'} & set(p.relative_to(ROOT / SRC).parts)}
    names = [n for n in git('ls-tree', '-r', '--name-only', rev, '--', SRC).split('\n') if n.endswith('.cs')]
    return {n: git('show', f'{rev}:{n}') for n in names}


def code_end(line, i, hole=False, out=None, keep=False):
    """Where code from i ends: the line's length (a comment ends it too), or, in an interpolated string's hole, past
    the } or the format's : that ends it. None when a string in it, or the hole, doesn't close on this line. out, when
    given, gets the code read: each string or char literal as "" (an interpolated string's holes kept before it), or
    as written with keep, a comment as a space."""
    depth = 0   # parentheses, brackets and braces open within a hole: a : or } there doesn't end it
    while i < len(line):
        c = line[i]
        if line.startswith('//', i):
            break
        if line.startswith('/*', i):
            end = line.find('*/', i + 2)
            if end < 0:
                if out is not None:
                    out.append('/*')   # line_codes reads the next line as in the comment
                break
            i = end + 2
            if out is not None:
                out.append(' ')
        elif (end := literal_end(line, i, None if keep else out)) != i:
            if end is None:
                return None
            if out is not None:
                out.append(line[i:end] if keep else '""')
            i = end
        elif hole and depth == 0 and (c == '}' or c == ':' and '::' not in line[i - 1:i + 2]):
            return i + 1
        else:
            depth += c in '([{'
            depth -= c in ')]}'
            i += 1
            if out is not None:
                out.append(c)
    return None if hole else len(line)


def literal_end(line, i, out=None):
    """Past the string or char literal that starts at i (None when it goes on to the next line), or i when none does.
    out: as code_end's, for an interpolated string's holes."""
    if line[i] == "'" and (m := CHAR.match(line, i)):
        return m.end()
    if line[i] in '$@"' and (m := STRING_START.match(line, i)):
        return string_end(line, m, out)
    return i


def string_end(line, m, out=None):
    """Where the string literal m opens ends, or None when it goes on to the next line. A raw string ends at its own
    run of quotes; a verbatim one at a quote not doubled; a regular one at a quote not escaped by a backslash. An
    interpolated one's holes are code, which can hold strings of their own; a hole's format, after its :, is the
    string's text again. A raw string's hole opens with as many braces as it has $ (braces before those are text)."""
    prefix, quotes = m.group(1), len(m.group(2))
    verbatim, dollars = '@' in prefix, prefix.count('$')
    raw = quotes >= 3 and not verbatim
    close = '"' * quotes if raw else '"'
    i = m.end() if raw else m.start(2) + 1
    while i < len(line):
        c = line[i]
        if not raw and line.startswith(c * 2, i) and (c == '"' and verbatim or c in '{}' and dollars):
            i += 2
        elif line.startswith(close, i):
            return i + len(close)
        elif c == '\\' and not verbatim and not raw:
            i += 2
        elif c == '{' and dollars:
            n = len(line[i:]) - len(line[i:].lstrip('{'))   # the run of braces
            if n < dollars:
                i += n
                continue
            if out is not None:
                out.append(' ')
            i = code_end(line, i + n, hole=True, out=out)
            if i is None:
                return None
        else:
            i += 1
    return None


def line_codes(lines, keep=False):
    """Each line's code (code_end's out: literals as "", or as written with keep, comments as spaces), a /* */ comment
    carried on from line to line; None for a line whose string literal goes on to the next."""
    codes, comment = [], False
    for line in lines:
        if comment:
            end = line.find('*/')
            if end < 0:
                codes.append('')
                continue
            line = line[end + 2:].lstrip()
        if line.startswith('#') or not LITERAL_OR_COMMENT.search(line):   # a #region's text is no comment
            code, comment = line, False
        else:
            out = []
            if code_end(line, 0, out=out, keep=keep) is None:
                codes.append(None)
                comment = False
                continue
            code = ''.join(out)
            comment = code.endswith('/*')
            code = (code[:-2] if comment else code).lstrip()   # a comment the line opens with: the code starts after
        codes.append(code)
    return codes


def statement_ends(code):
    """Whether code (line_codes') holds a ; outside its parentheses, brackets and braces: a lambda's body doesn't end
    the statement it is in."""
    depth = 0
    for c in code:
        depth += c in '([{'
        depth -= c in ')]}'
        if c == ';' and depth <= 0:
            return True
    return False


def header(lines, codes, i):
    """A type header and the lines it continues on while its parentheses are open: (text, index of its last line). The
    text keeps its literals but no comment. lines are stripped; a line of codes' that is None ends it (scan can't check
    it)."""
    j = i
    opens = lambda code: code.count('(') - code.count(')')
    depth = opens(codes[i])
    while depth > 0 and j + 1 < len(lines) and codes[j] is not None:
        j += 1
        depth += opens(codes[j] or '')
    return ' '.join(text or '' for text in line_codes(lines[i:j + 1], keep=True)), j


def header_words(text):
    """What a header declares: its words as a set (partial aside), and its parameter list, if any, in order."""
    words, params = text, None
    m = re.match(r'([^(]*\b(?:class|record|struct)\s+\w+(?:<[^>]*>)?\s*)\(', text)
    if m:
        depth, k = 0, m.end() - 1
        while k < len(text):   # to the ) that closes the list, past its default values' literals
            if (end := literal_end(text, k)) != k:
                k = end or len(text)
                continue
            depth += {'(': 1, ')': -1}.get(text[k], 0)
            if depth == 0:
                break
            k += 1
        params = re.sub(r'\(\s+', '(', re.sub(r'\s+\)', ')', re.sub(r'\s+', ' ', text[m.end() - 1:k + 1])))
        words = text[:m.end() - 1] + ' ' + text[k + 1:]
    found = set(re.findall(r'[\w<>.?\[\]]+|:', words)) - {'partial'}
    return found | ({('parameters', params)} if params else set())


def scan(files):
    """Member blocks, type headers, serialized members in order and statics, from one version's files."""
    blocks = collections.defaultdict(collections.Counter)                      # type ('' outside types) -> blocks
    decls = collections.defaultdict(set)
    members = collections.defaultdict(lambda: collections.defaultdict(list))   # type -> file -> member lines
    statics = collections.defaultdict(lambda: collections.defaultdict(list))   # type -> file -> (name, initializer)
    names = collections.defaultdict(lambda: collections.defaultdict(set))       # type -> static name -> its files
    for path, src in files.items():
        namespace, stack, lines, block = '', [], src.split('\n'), None   # stack: (indent, name, key, kind)
        stripped = [line.strip() for line in lines]
        codes = line_codes(stripped)

        def flush():
            nonlocal block
            if block and block[1]:
                blocks[block[0]][tuple(block[1])] += 1
            block = None

        skip_to = -1
        for i, raw in enumerate(lines):
            if i <= skip_to:
                continue
            line = stripped[i]
            if not line or line.startswith('//') or codes[i] == '':   # blank, or only comment
                continue
            if codes[i] is None:
                raise CantCheck(f'{path}:{i + 1}: a string literal spans lines')
            indent = len(raw) - len(raw.lstrip(' '))
            if line in ('{', '}', '};') and (not stack or indent <= stack[-1][0]):
                # A namespace's or a type's own brace: its closing one ends the type.
                if line != '{':
                    while stack and indent <= stack[-1][0]:
                        flush()
                        stack.pop()
                continue
            while stack and indent <= stack[-1][0]:
                flush()
                stack.pop()
            if not stack and line.startswith('namespace '):
                namespace = line[len('namespace '):].rstrip(';').strip()
                continue
            if not stack and line.startswith('using '):
                continue
            m = TYPE.match(line)
            if m and (not stack or (indent == stack[-1][0] + 4 and stack[-1][3] != 'enum')):
                flush()
                text, skip_to = header(stripped, codes, i)
                if None in codes[i:skip_to + 1]:
                    raise CantCheck(f'{path}:{codes.index(None, i) + 1}: a string literal spans lines')
                key = '.'.join([namespace] + [s[1] for s in stack] + [m.group(2)])
                decls[key] |= header_words(text)
                stack.append((indent, m.group(2), key, m.group(1).split()[-1]))
                continue
            if not stack:
                blocks[''][(line,)] += 1   # outside any type: a #pragma, an assembly attribute
                continue
            top = stack[-1]
            at_member = indent == top[0] + 4
            if top[3] == 'enum':
                starts = block is None
            else:
                # A member starts at its type's member indent; its body, a brace at that indent and lines going on
                # deeper belong to it, and so does the line after attributes on lines of their own.
                attributes_only = block is not None and all(l.startswith('[') and l.endswith(']') for l in block[1])
                starts = block is None or (at_member and line not in ('{', '}', '};') and not attributes_only)
            if starts:
                flush()
                block = [top[2], []]
            block[1].append(line)
            if not at_member:
                continue
            key = top[2]
            if MEMBER.match(line):
                members[key][path].append(re.sub(r'\s+', ' ', line))
            read_statics(codes, i, top[1], names[key], statics[key][path], path)
        flush()
    return blocks, decls, members, statics, names


def read_statics(codes, i, type_name, names, inits, path):
    """A member line's statics: each name into names (name -> files), each initializer's code, read on over the lines
    it continues on, into inits. A static constructor (named as its type), a constant or an operator declares none."""
    code = codes[i]   # the patterns read no literal or comment
    if NAMELESS.search(code):
        return
    s = STATIC_NAME.search(code) or STATIC_METHOD.search(code)
    if s and s.group(1) != type_name:
        names[s.group(1)].add(path)   # an overloaded method can be declared in several files
    s = STATIC_INIT.match(code)
    if s:
        init, j = s.group(2), i
        while not statement_ends(init) and j + 1 < len(codes):   # an initializer over several lines
            j += 1
            init += ' ' + (codes[j] or '')
        for name, value in declarators(s.group(1), init):
            names[name].add(path)
            inits.append((name, value))


def declarators(name, init):
    """A static declaration's names and initializers: static int X = 1, Y = X; is (X, 1) and (Y, X). A comma outside
    parentheses, brackets and braces starts another only where a name and = follow it."""
    found, depth, start = [], 0, 0
    for k, c in enumerate(init + ','):
        depth += c in '([{'
        depth -= c in ')]}'
        if c == ',' and depth <= 0 and (k == len(init) or re.match(r'\s*\w+\s*=(?![>=])', init[k + 1:])):
            found.append(init[start:k])
            start = k + 1
    m = [re.match(r'\s*(\w+)\s*=(.*)$', part, re.S) for part in found[1:]]
    return [(name, found[0])] + [(x.group(1), x.group(2)) for x in m]


def names_in(text, name, key):
    """Whether an initializer's code (line_codes') names a static of its own type (key, its full
    name): alone or after a range's .., or after the type's name, as far qualified as it likes, with type arguments or
    none (not after another object's dot)."""
    parts = [re.escape(p) + r'(?:\s*<(?:[^<>]|<[^<>]*>)*>)?' for p in key.split('.') if p]   # type arguments or none
    names = '|'.join(r'\s*\.\s*'.join(parts[k:]) for k in range(len(parts)))
    for m in re.finditer(rf'\b{re.escape(name)}\b', text):
        before = text[:m.start()].rstrip()
        if not before.endswith('.') or before.endswith('..') or re.search(
                rf'(?<![\w.:])(?:global\s*::\s*)?(?:{names})\s*\.$', before):
            return True
    return False


def static_problems(a, b):
    """What a change does to the statics' initializers (base a, head b scanned): the order of two that share a file,
    an initializer now before a static it names that sat in another file in base, and an initializer newly naming a
    static of another file."""
    for key in sorted(set(a[3]) | set(b[3])):
        # Two initializers that shared a file in base and share one in head keep their order; ones now in different
        # files have none (the cross-file check below covers what that can break).
        where = {n: (f, i) for f, v in a[3].get(key, {}).items() for i, (n, _) in enumerate(v)}
        for path, inits in b[3].get(key, {}).items():
            for i, (x, init) in enumerate(inits):
                for y, _ in inits[i + 1:]:
                    together = x in where and y in where and where[x][0] == where[y][0]
                    if together and where[x][1] > where[y][1]:
                        yield f'DIFFERENT static initializer order in {key}: {x} now runs before {y} ({path})'
                    elif not together and y != x and names_in(init, y, key):
                        yield (f'DIFFERENT {key}.{x} now runs before {y}, which it names, in {path} (they were in '
                               'different files: no order between them)')
        before = {(name, other) for name, _, other, _ in across_files(a, key)}   # base's own: not this change's
        for name, path, other, elsewhere in across_files(b, key):
            if (name, other) not in before:
                yield (f'DIFFERENT {key}.{name} ({path}) names {other}, a static declared in {", ".join(elsewhere)}: '
                       'across partial files the compiler picks which initializer runs first (and a method can read a '
                       'static not set yet)')


def across_files(scanned, key):
    """Each initializer of type key that names a static declared in another of its files: (its name, its file, the
    static's name, the files declaring that static but its own)."""
    for path, inits in scanned[3].get(key, {}).items():
        for name, init in inits:
            for other, files in scanned[4].get(key, {}).items():
                elsewhere = sorted(files - {path})
                if elsewhere and other != name and names_in(init, other, key):
                    yield name, path, other, elsewhere


def source_folder(plugin):
    """The folder of the plugin's project, relative to the repository, or None when there isn't exactly one."""
    projects = list((ROOT / plugin.rstrip('/')).glob('Jellyfin.Plugin.*/*.csproj'))
    return str(projects[0].parent.relative_to(ROOT)) if len(projects) == 1 else None


def main():
    global SRC
    args = sys.argv[1:]
    if args[:1] == ['--plugin'] and len(args) >= 2:
        args = [f'--plugin={args[1]}'] + args[2:]
    if not args or not args[0].startswith('--plugin=') or len(args) not in (2, 3):
        print(__doc__, file=sys.stderr)
        return 2
    plugin = args[0][len('--plugin='):]
    SRC = source_folder(plugin)
    if SRC is None:
        print(f'check-moves-cs.py: no single plugin project in {plugin}/Jellyfin.Plugin.*/', file=sys.stderr)
        return 2
    base, head = args[1], (args[2] if len(args) == 3 else None)
    try:
        a, b = scan(sources(base)), scan(sources(head))
    except subprocess.CalledProcessError as e:
        print('check-moves-cs.py: ' + (e.stderr or str(e)).strip(), file=sys.stderr)
        return 2
    except CantCheck as e:
        print(f"check-moves-cs.py: can't check {e}", file=sys.stderr)
        return 2
    problems = 0

    for key in sorted(set(a[0]) | set(b[0])):
        gone, new = a[0][key] - b[0][key], b[0][key] - a[0][key]
        if not gone and not new:
            continue
        problems += 1
        print(f'DIFFERENT members of {key or "(outside any type)"} (- only in base, + only in head):')
        matched = set()
        for block in sorted(gone):
            # The same member changed: show the first line that differs.
            twin = next((x for x in sorted(new) if x[0] == block[0] and x not in matched), None)
            if twin:
                matched.add(twin)
                k = next(k for k in range(max(len(block), len(twin)))
                         if k >= len(block) or k >= len(twin) or block[k] != twin[k])
                print(f'  ~ {block[0]}\n      line {k + 1}: - {block[k] if k < len(block) else "(none)"}'
                      f'\n               + {twin[k] if k < len(twin) else "(none)"}')
            else:
                print(f'  - {block[0]}' + (f'  ({len(block)} lines)' if len(block) > 1 else ''))
        for block in sorted(set(new) - matched):
            print(f'  + {block[0]}' + (f'  ({len(block)} lines)' if len(block) > 1 else ''))
    for key in sorted(set(a[1]) | set(b[1])):
        if a[1].get(key) != b[1].get(key):
            problems += 1
            show = lambda d: sorted(map(str, d.get(key, [])))
            print(f'DIFFERENT type header of {key}: base {show(a[1])} head {show(b[1])}')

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
            stored = [f for f, v in mb.items() if v and any(SETTABLE.search(x) for x in v)]
            if len(mb) > 1 and stored and len(ma) <= 1:
                problems += 1
                print(f'DIFFERENT {key} now spreads settable properties over {len(mb)} files: its serialized order is '
                      'no longer fixed')

    for problem in static_problems(a, b):
        problems += 1
        print(problem)

    count = lambda s: sum(len(v) for t in s.values() for v in t.values())
    print(('DIFFERENT' if problems else 'OK') + f': C# of {SRC} ({sum(sum(c.values()) for c in b[0].values())} members, '
          f'{len(b[1])} type declarations, {count(b[2])} serialized members, {count(b[3])} static initializers)')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main())
