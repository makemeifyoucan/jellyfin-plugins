// The rule a plugin's device scripts reach devices by, without their comments: strip() and the helpers
// tools/check-served.js's checks share with it (kept(), opening()), a script written in parts put together (whole()),
// and the lists of a plugin's scripts the checks read (scripts(), and sources() with their parts). The build runs it on
// every script a plugin embeds (tools/strip-scripts.targets: the command at the end), so it needs no npm package:
// ./build.sh --no-tests installs none.
'use strict';
const fs = require('fs');
const { isUtf8 } = require('buffer');
const path = require('path');

// ---------------------------------------------------------------- the rule

// .NET's string.Trim() set (char.IsWhiteSpace): JavaScript's \s, less U+FEFF, plus U+0085. The rule began in the
// plugins' C#.
const WHITE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const LEADING = new RegExp(`^${WHITE}+`);
const TRAILING = new RegExp(`${WHITE}+$`);
const trimStart = s => s.replace(LEADING, '');
const trimEnd = s => s.replace(TRAILING, '');
const trim = s => trimEnd(trimStart(s));

// The script without its comments, step for step: split at \n; the opening /* */ block's lines go
// when the script's first line starts with /* and nothing but white space and comments follows the block's */ on its
// line; each line is trimmed; the empty ones go, and so do those after the opening block that hold only comments and
// start with //; a // comment that follows code on its line goes, where uncommented() is sure it is one; the rest are
// joined with \n.
function strip(src) {
    return kept(src).map(k => k.text).join('\n');
}

// The lines strip() keeps, trimmed, each with its line in the source. An opening block that stays keeps its lines
// starting with //: one may hold its */, so the stripped text still parses. spans() fails every comment over lines but
// a dropped opening block, a kept one included.
function kept(src) {
    const lines = src.split('\n');
    const block = opening(lines);
    return lines.slice(block.dropped).map((l, i) => ({ text: trim(l), line: block.dropped + i + 1 }))
        .filter(k => k.text.length > 0 && !(k.line > block.lines && k.text.startsWith('//') && onlyComments(k.text)))
        .map(k => (k.line > block.lines ? { text: uncommented(k.text), line: k.line } : k));
}

// The opening /* */ block: how many lines it takes (none when the first line doesn't start with /* or the block never
// closes), and how many of them strip() drops: all of them when nothing but white space and comments follows its */ on
// that line, else none (a line ending with */ may hold code between the block's own and a second comment). Its */ is
// the first one after the /*.
function opening(lines) {
    if (!trimStart(lines[0]).startsWith('/*')) {
        return { lines: 0, dropped: 0 };
    }
    for (let i = 0, from = lines[0].indexOf('/*') + 2; i < lines.length; i++, from = 0) {
        const close = lines[i].indexOf('*/', from);
        if (close >= 0) {
            return { lines: i + 1, dropped: onlyComments(lines[i].slice(close + 2)) ? i + 1 : 0 };
        }
    }
    return { lines: 0, dropped: 0 };
}

// Whether the rest of a line is only white space and comments: /* */ ones that close on it, and // ones. JavaScript
// ends a // comment at a \r, U+2028 or U+2029 too, which the split at \n leaves inside the line: the rest goes on
// after it.
function onlyComments(rest) {
    for (;;) {
        rest = trimStart(rest);
        if (rest.length === 0) {
            return true;
        }
        if (rest.startsWith('//')) {
            const end = rest.search(/[\r\u2028\u2029]/);
            rest = end < 0 ? '' : rest.slice(end + 1);
            continue;
        }
        const close = rest.startsWith('/*') ? rest.indexOf('*/', 2) : -1;
        if (close < 0) {
            return false;
        }
        rest = rest.slice(close + 2);
    }
}

// What is before a / that opens a regular expression: an operator (not ++ or --, which may end a value), an opening
// bracket, or a keyword a value follows.
const BEFORE_REGEX = new RegExp('(?:[(\\[{,;=:!?&|~^%*<>]|(?<!\\+)\\+|(?<!-)-'
    + '|(?<![\\p{ID_Continue}$.])(?:return|typeof|case|in|instanceof|delete|void|throw|new|else|do))$', 'u');
// What is before a / that divides: a name, a number or a ]. Not of, yield or await, a name in one place and a keyword in
// another.
const BEFORE_DIVISION = /(?<!(?<![\p{ID_Continue}$.])(?:of|yield|await))(?<=[\w$\]])$/u;

// A trimmed line of code without the // comment it ends with, and the white space before that. Reads the line alone,
// from its start, past its strings, template literals, /* */ comments and regular expressions, to the first // outside
// them. A build has no JavaScript parser (this file needs no npm package), so where only one could tell, the line stays
// as it is, comment and all: a / after a ), a } or anything BEFORE_REGEX and BEFORE_DIVISION don't name; a template
// literal with a ${ } part before the comment; a string or a regular expression that doesn't end on the line. So does a
// comment with a \r, U+2028 or U+2029 in it, which ends there, or with a ` or a ${: a line may start inside the ${ } part
// of a template literal begun above it, and a // in that literal's text after the } has one of the two after it, since
// the text can't span lines either (check-served.js).
function uncommented(line) {
    for (let i = 0; i < line.length;) {
        if (line.startsWith('//', i)) {
            return /[\r\u2028\u2029`]|\$\{/.test(line.slice(i)) ? line : trimEnd(line.slice(0, i));
        }
        const end = pastToken(line, i);
        if (end < 0) {
            return line;
        }
        i = end;
    }
    return line;
}

// Where the string, template literal, /* */ comment or regular expression that starts at i in a line of code ends, or
// the next character when none does; -1 when the line alone doesn't tell.
function pastToken(line, i) {
    const past = pattern => {
        pattern.lastIndex = i;
        return pattern.test(line) ? pattern.lastIndex : -1;
    };
    switch (line[i]) {
        case '\'': return past(/'(?:[^'\\]|\\.)*'/y);
        case '"': return past(/"(?:[^"\\]|\\.)*"/y);
        case '`': return past(/`(?:[^`\\$]|\\.|\$(?!\{))*`/y);
        case '/': break;
        default: return i + 1;
    }
    if (line[i + 1] === '*') {
        return past(/\/\*.*?\*\//y);
    }
    const before = trimEnd(line.slice(0, i));
    if (BEFORE_REGEX.test(before)) {
        return past(/\/(?:[^/\\[]|\\.|\[(?:[^\]\\]|\\.)*\])+\//y);
    }
    return BEFORE_DIVISION.test(before) ? i + 1 : -1;
}

// A script's text as the strip takes it: a UTF-8 byte order mark it starts with left out, as a .NET StreamReader also
// drops one.
function withoutBom(text) {
    return text.replace(/^\uFEFF/, '');
}

// ---------------------------------------------------------------- a script in parts

// A script may be written in parts: x.js holds a line "// @include x/<path>.js" for each .js file in the folder x/
// beside it, and stands for them all: only x.js is embedded, stripped, checked and sent, with each of those lines
// replaced by its file. A part is written from the first column and takes the indentation of the line that includes it.
// It is whole statements (tools/check-organization.js parses each alone), holds no such line itself, and may open with a
// /* */ block over lines (its map), as a script may: whole() leaves the block out.
const INCLUDE = /^([ \t]*)\/\/ @include (\S+)$/;

// Whether a path is in a folder of a build's output or npm's, which git ignores: no script or part is.
const IGNORED = /(^|\/)(bin|obj|node_modules)\//;

// The .js files under a folder, by their paths from it, links left out.
function jsFiles(folder) {
    const walk = dir => fs.readdirSync(path.join(folder, dir), { withFileTypes: true }).flatMap(entry => {
        const rel = path.posix.join(dir, entry.name);
        return entry.isDirectory() ? walk(rel) : entry.isFile() && entry.name.endsWith('.js') ? [rel] : [];
    });
    return walk('');
}

// Where whole() reads a script's files from: here, the disk. read(file) is its text, and throws when it isn't UTF-8;
// list(folder) the .js files under it (jsFiles), none when there is no such folder. tools/join.js has a commit's.
const DISK = {
    read: file => {
        const bytes = fs.readFileSync(file);
        if (!isUtf8(bytes)) {
            throw new Error(`not UTF-8, save it as UTF-8: ${file}`);
        }
        return bytes.toString('utf8');
    },
    list: folder => (fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() ? jsFiles(folder) : []),
};

// A script's text, its parts in place: { script, text, at }, script as given, and at(line) the file and the line in it,
// { file, line }, that a line of the text comes from (both counted at \n, from 1; file as script is given). Throws when
// an include line names no part, or one again, and when a part holds an include line, is never included or is in a
// folder git ignores.
function whole(script, files = DISK) {
    const folder = path.dirname(script), own = path.basename(script, '.js');
    const parts = files.list(path.join(folder, own)).map(rel => `${own}/${rel}`).sort();
    const lost = parts.find(part => IGNORED.test(part));
    if (lost) {
        throw new Error(`its part ${lost} is in a folder git ignores: move it to another`);
    }
    const left = new Set(parts);
    const out = [], from = [];
    withoutBom(files.read(script)).split('\n').forEach((line, i) => {
        const [, indent, name] = INCLUDE.exec(line) || [];
        if (name === undefined) {
            out.push(line);
            from.push({ file: script, line: i + 1 });
            return;
        }
        if (!left.delete(name)) {
            const why = parts.includes(name) ? 'an earlier line includes' : `isn't a .js file in the folder ${own}/ beside it`;
            throw new Error(`line ${i + 1} includes ${name}, which ${why}`);
        }
        const file = path.join(folder, name);
        const lines = withoutBom(files.read(file)).replace(/\n$/, '').split('\n');
        for (let j = opening(lines).dropped; j < lines.length; j++) {
            if (INCLUDE.test(lines[j])) {
                throw new Error(`${name} is a part, and line ${j + 1} of it includes another`);
            }
            out.push(lines[j] && indent + lines[j]);
            from.push({ file, line: j + 1 });
        }
    });
    if (left.size) {
        throw new Error(`no line includes its part${left.size > 1 ? 's' : ''} ${[...left].join(', ')}`);
    }
    return { script, text: out.join('\n'), at: line => from[line - 1] };
}

// Whether a path is in a plugin's Jellyfin.Plugin.*/ folder: only a shipped script is written in parts, and a test, say,
// may sit beside a folder of its name.
function shipped(file) {
    return /(^|\/)Jellyfin\.Plugin\.[^/]*\//.test(file);
}

// The script a .js file is a part of, among files (a Set of paths with /, the file's too): the outermost x.js with the
// file under x/, or the file itself.
function owner(file, files) {
    if (!shipped(file)) {
        return file;
    }
    const folders = file.split('/').slice(0, -1);
    return folders.map((_, i) => `${folders.slice(0, i + 1).join('/')}.js`).find(script => files.has(script)) || file;
}

// ---------------------------------------------------------------- the plugin's scripts

// The .js files of a plugin's shipped scripts, parts too, from its folder: all under Jellyfin.Plugin.*/ but its build
// output.
function sources(folder) {
    return fs.readdirSync(folder, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name.startsWith('Jellyfin.Plugin.'))
        .flatMap(({ name }) => jsFiles(path.join(folder, name)).map(rel => `${name}/${rel}`))
        .filter(file => !IGNORED.test(file)).sort();
}

// The scripts themselves: sources() but the parts.
function scripts(folder) {
    const all = new Set(sources(folder));
    return [...all].filter(file => owner(file, all) === file);
}

module.exports = { strip, kept, opening, withoutBom, DISK, whole, shipped, owner, sources, scripts };

// Whether <file> is one of the scripts tools/check-served.js checks: scripts() of a plugin's folder (one with a
// build.yaml, beside tools/), so an embedded script that check passes over is refused rather than stripped unchecked.
// Folders and files are matched as the same file on disk (device and inode), not by name: MSBuild's path keeps the case
// it was written in, which a filesystem that ignores case (macOS's, Windows') still finds. <file> itself is taken as
// it is (lstat), so a link to a script isn't the script; scripts() walks no link, so a file under a linked folder is
// one only when it is a listed file itself, reached another way.
function checked(file) {
    // As BigInts: a 64-bit file id (Windows') may not fit a Number.
    const BIG = { bigint: true };
    const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
    const root = fs.statSync(path.dirname(__dirname), BIG);
    const script = fs.lstatSync(file, BIG);
    for (let at = path.resolve(file); path.dirname(at) !== at; at = path.dirname(at)) {
        if (same(fs.statSync(path.dirname(at), BIG), root)) {
            return fs.existsSync(path.join(at, 'build.yaml'))
                && scripts(at).some(listed => same(fs.lstatSync(path.join(at, listed), BIG), script));
        }
    }
    return false;
}

// STRIP_IN=<in> STRIP_OUT=<out> node tools/strip.js: writes strip() of <in>, its parts in place, to <out>, as the build
// runs it for each script a plugin embeds (tools/strip-scripts.targets; the paths go through the environment so that no
// shell reads them). <in> must be one checked() lists, and it and its parts UTF-8, a byte order mark left out (one in
// UTF-16 stops it, where a StreamReader would have read it). An <out> that holds the text already is left alone, so the
// compiler finds nothing newer. It writes a temporary file beside <out>, named by its process, and renames it, so a run
// cut short leaves no partial <out>; a failed one removes it. A failure is one line on stderr in MSBuild's form for an error, "tools/strip.js : error : <in>
// <reason>" (an origin with no colon: MSBuild would not read a path holding one as an origin), which the build shows at
// any verbosity, build.sh's quiet included. It sets the exit code rather than exit, so the line is written first
// wherever stderr is written asynchronously. It needs Node.js 18.14 or later, 19.4 or later in 19, which has
// buffer.isUtf8, and says so on another one.
function main() {
    const fail = (text, code = 1) => {
        console.error(`tools/strip.js : error : ${text}`);
        return code;
    };
    if (typeof isUtf8 !== 'function') {
        return fail('needs Node.js 18.14 or later, 19.4 or later in 19 (for buffer.isUtf8): '
            + `this is ${process.version}`, 2);
    }
    const { STRIP_IN: input, STRIP_OUT: output } = process.env;
    if (!input || !output) {
        return fail('usage: STRIP_IN=<in> STRIP_OUT=<out> node tools/strip.js', 2);
    }
    const partial = `${output}.${process.pid}.partial`;
    try {
        if (!checked(input)) {
            return fail(`${input} isn't a script tools/check-served.js checks (a .js file under a plugin's `
                + 'Jellyfin.Plugin.*/ folder, outside bin/, obj/ and node_modules/, no part of another script, found '
                + 'walking no link)');
        }
        const text = strip(whole(input).text);
        if (!fs.existsSync(output) || fs.readFileSync(output, 'utf8') !== text) {
            fs.writeFileSync(partial, text);
            fs.renameSync(partial, output);
        }
        return 0;
    } catch (e) {
        return fail(`${input}: ${e.message}`);
    } finally {
        fs.rmSync(partial, { force: true });
    }
}

if (require.main === module) {
    process.exitCode = main();
}
