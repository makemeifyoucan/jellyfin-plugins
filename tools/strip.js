// The rule a plugin's device scripts reach devices by, without their comments: strip() and the helpers
// tools/check-served.js's checks share with it (kept(), opening()), and the list of a plugin's scripts those checks
// read (scripts(), which tools/check-organization.js reads too). The build runs it on every script marked
// Strip="true" (tools/strip-scripts.targets: the command at the end), so it needs no npm package: ./build.sh
// --no-tests installs none.
'use strict';
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- the rule

// .NET's string.Trim() set (char.IsWhiteSpace): JavaScript's \s, less U+FEFF, plus U+0085. The rule began in the
// plugins' C#, and a plugin that strips in its own code still trims with it.
const WHITE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const LEADING = new RegExp(`^${WHITE}+`);
const TRAILING = new RegExp(`${WHITE}+$`);
const trimStart = s => s.replace(LEADING, '');
const trimEnd = s => s.replace(TRAILING, '');
const trim = s => trimEnd(trimStart(s));

// The script without its comments, step for step: split at \n; the opening /* */ block's lines go
// when the script's first line starts with /* and nothing but white space and comments follows the block's */ on its
// line; each line is trimmed; the empty ones go, and so do those after the opening block that hold only comments and
// start with //; the rest are joined with \n.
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
        .filter(k => k.text.length > 0 && !(k.line > block.lines && k.text.startsWith('//') && onlyComments(k.text)));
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

// A script's text as the strip takes it: a UTF-8 byte order mark it starts with left out, as a .NET StreamReader also
// drops one.
function withoutBom(text) {
    return text.replace(/^\uFEFF/, '');
}

// ---------------------------------------------------------------- the plugin's scripts

// The plugin's shipped scripts, from its folder: every .js under Jellyfin.Plugin.*/ but its build output.
function scripts(folder) {
    const found = [];
    const walk = dir => {
        for (const entry of fs.readdirSync(path.join(folder, dir), { withFileTypes: true })) {
            const rel = path.posix.join(dir, entry.name);
            if (entry.isDirectory() && !['bin', 'obj', 'node_modules'].includes(entry.name)) {
                walk(rel);
            } else if (entry.isFile() && entry.name.endsWith('.js')) {
                found.push(rel);
            }
        }
    };
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('Jellyfin.Plugin.')) {
            walk(entry.name);
        }
    }
    return found.sort();
}

module.exports = { strip, kept, opening, withoutBom, scripts };

// Whether <file> is one of the scripts tools/check-served.js checks: scripts() of a plugin's folder (one with a
// build.yaml, beside tools/), so a marked script that check passes over is refused rather than stripped unchecked.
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

// STRIP_IN=<in> STRIP_OUT=<out> node tools/strip.js: writes strip() of <in> to <out>, as the build runs it for each
// script marked Strip="true" (tools/strip-scripts.targets; the paths go through the environment so that no shell reads
// them). <in> must be one checked() lists, and UTF-8, a byte order mark left out (one in UTF-16 stops it, where a
// StreamReader would have read it). It writes a temporary file beside <out>, named by its process, and renames it, so a
// run cut short leaves no partial <out> for a later build to take as up to date; a failed one removes it. A failure is
// one line on stderr in MSBuild's form for an error, "tools/strip.js : error : <in> <reason>" (an origin with no colon:
// MSBuild would not read a path holding one as an origin), which the build shows at any verbosity, build.sh's quiet
// included. It sets the exit code rather than exit, so the line is written first wherever stderr is written
// asynchronously. It needs Node.js 18.14 or later, 19.4 or later in 19, which has buffer.isUtf8, and says so on another
// one.
function main() {
    const { isUtf8 } = require('buffer');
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
        const bytes = fs.readFileSync(input);
        if (!checked(input)) {
            return fail(`${input} isn't a script tools/check-served.js checks (a .js file under a plugin's `
                + 'Jellyfin.Plugin.*/ folder, outside bin/, obj/ and node_modules/, found walking no link)');
        }
        if (!isUtf8(bytes)) {
            return fail(`${input} isn't UTF-8: save it as UTF-8 to strip it`);
        }
        fs.writeFileSync(partial, strip(withoutBom(bytes.toString('utf8'))));
        fs.renameSync(partial, output);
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
