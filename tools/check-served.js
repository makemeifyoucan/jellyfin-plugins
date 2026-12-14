// Checks that a plugin's shipped scripts stay the same code when served without their comments:
// node tools/check-served.js <Folder>. build.sh runs it for each plugin it builds and tests, after
// tools/check-organization.js.
//
// Web Client Fixes (FixesController.StripComments) and Server Control Interface (PageScript.StripComments) send their
// device script without the /* */ block it opens with, the other lines whose first non-blank characters are // and that
// hold only comments, blank lines, and the white space around each line. Web Client Fixes drops the block when only white space and comments follow its
// */ on that line, as strip() below does; Server Control Interface when the first line holding */ ends with */. The two
// differ only on a block whose last line holds more than its */, or whose first line is /*/, and sci.js's closes on a
// line of its own. Every other line break stays, so automatic semicolons fall as written. That is safe only while
// nothing else in the script spans lines: a string continued with a \ at a line's end, a template literal over lines,
// or another /* */ comment over lines would come out changed, or broken. The other plugins are held to it too, ready
// for the same step (Plugin TODOs all-strip-comments-served); a plugin that strips another way changes strip() below
// first.
//
// For every .js under <Folder>/Jellyfin.Plugin.*/ but its build output (as check-organization.js finds them), a byte
// order mark it starts with left out first (as the plugins' StreamReader does):
// - Spans: no token (a string, a template literal's text; its ${ } parts may span lines) holds a \n, and no comment
//   does but the /* */ block the script opens with, in the lines strip() drops. Each is named by its lines.
// - Same code: the script as strip() leaves it has the source's tokens, each with the same text, and a line break
//   before each one (in the gap or in a comment there) exactly where the source has one.
// It prints each finding as <file>:<line>: <what> (lines counted at \n, as editors do), and a line for the plugin:
// its scripts' sizes, whole and stripped.
// Exit 0: every script passes. Exit 1: a finding. Exit 2: can't check (no plugin folder, a script that doesn't parse,
// the tool's own failure).
'use strict';
const fs = require('fs');
const path = require('path');

// acorn as check-organization.js loads it (exit 2, saying to run npm ci, when it is missing), and its list of scripts.
const { acorn, scripts } = require('./check-organization');

// ---------------------------------------------------------------- the plugins' strip

// .NET's string.Trim() set (char.IsWhiteSpace): JavaScript's \s, less U+FEFF, plus U+0085.
const WHITE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const LEADING = new RegExp(`^${WHITE}+`);
const TRAILING = new RegExp(`${WHITE}+$`);
const trimStart = s => s.replace(LEADING, '');
const trimEnd = s => s.replace(TRAILING, '');
const trim = s => trimEnd(trimStart(s));

// The script as Web Client Fixes' StripComments leaves it, step for step: split at \n; the opening /* */ block's lines go
// when the script's first line starts with /* and nothing but white space and comments follows the block's */ on its
// line; each line is trimmed; the empty ones go, and so do those after the opening block that hold only comments and
// start with //; the rest are joined with \n.
function strip(src) {
    return kept(src).map(k => k.text).join('\n');
}

// The lines strip() keeps, trimmed, each with its line in the source. An opening block that stays keeps its lines
// starting with //: one may hold its */.
function kept(src) {
    const lines = src.split('\n');
    const block = opening(lines);
    const from = block.dropped ? block.lines : 0;
    return lines.slice(from).map((l, i) => ({ text: trim(l), line: from + i + 1 }))
        .filter(k => k.text.length > 0 && !(k.line > block.lines && k.text.startsWith('//') && onlyComments(k.text)));
}

// The opening /* */ block: how many lines it takes (none when the first line doesn't start with /* or the block never
// closes), and whether strip() drops them: only when nothing but white space and comments follows its */ on that line (a
// line ending with */ may hold code between the block's own and a second comment). Its */ is the first one after the /*.
function opening(lines) {
    if (trimStart(lines[0]).startsWith('/*')) {
        for (let i = 0, from = lines[0].indexOf('/*') + 2; i < lines.length; i++, from = 0) {
            const close = lines[i].indexOf('*/', from);
            if (close >= 0) {
                return { lines: i + 1, dropped: onlyComments(lines[i].slice(close + 2)) };
            }
        }
    }
    return { lines: 0, dropped: false };
}

// Whether the rest of a line is only white space and comments: /* */ ones that close on it, and // ones. JavaScript ends
// a // comment at a \r, U+2028 or U+2029 too, which the split at \n leaves inside the line: the rest goes on after it.
function onlyComments(rest) {
    for (;;) {
        rest = trimStart(rest);
        if (rest.length === 0) {
            return true;
        }
        if (rest.startsWith('//')) {
            const end = rest.search(/[\r\u2028\u2029]/);
            if (end < 0) {
                return true;
            }
            rest = rest.slice(end + 1);
            continue;
        }
        const close = rest.startsWith('/*') ? rest.indexOf('*/', 2) : -1;
        if (close < 0) {
            return false;
        }
        rest = rest.slice(close + 2);
    }
}

// ---------------------------------------------------------------- the checks

// The tokens, each with its text, lines, and whether a line break (in the gap, or in a comment there: acorn counts
// every line JavaScript ends) parts it from the one before; and the comments.
function read(src) {
    const comments = [];
    const tokens = [];
    const lineOf = lineFinder(src);
    let lastLine = 0; // acorn's, for the line break before a token: it counts every line JavaScript ends
    for (const t of acorn.tokenizer(src, { ecmaVersion: 'latest', locations: true, onComment: comments })) {
        tokens.push({
            label: t.type.label,
            text: src.slice(t.start, t.end),
            from: lineOf(t.start),
            to: lineOf(t.end),
            broken: tokens.length > 0 && t.loc.start.line > lastLine,
        });
        lastLine = t.loc.end.line;
    }
    for (const c of comments) {
        c.from = lineOf(c.start);
        c.to = lineOf(c.end);
    }
    return { tokens, comments };
}

// A position's line, counted at \n as an editor counts them (acorn also counts \r, U+2028 and U+2029).
function lineFinder(src) {
    const breaks = [];
    for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) {
        breaks.push(i);
    }
    return pos => {
        let lo = 0, hi = breaks.length; // the number of \n before pos
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (breaks[mid] < pos) { lo = mid + 1; } else { hi = mid; }
        }
        return lo + 1;
    };
}

// Tokens and comments that span lines, the comment the script opens with aside.
function spans(src, { tokens, comments }) {
    const found = [];
    for (const t of tokens) {
        // At \n, where the plugins split the script: a U+2028 in a string is served as it is. Only strings and template
        // literals' text can hold one (a regular expression with a line break in it doesn't parse).
        if (t.text.includes('\n')) {
            const kind = t.label === 'string' ? 'a string continued over lines' : 'a template literal over lines';
            found.push({ line: t.from, text: `${kind} (lines ${t.from}-${t.to})` });
        }
    }
    // The comment the lines strip() drops hold whole: the opening block.
    const lines = src.split('\n');
    const block = opening(lines);
    const dropped = block.dropped ? lines.slice(0, block.lines).join('\n').length : 0;
    comments.forEach(c => {
        if (c.end > dropped && src.slice(c.start, c.end).includes('\n')) {
            found.push({ line: c.from, text: `a /* */ comment over lines (lines ${c.from}-${c.to}): only the block the`
                + ' script opens with, which the strip drops, may span lines' });
        }
    });
    return found;
}

// The first token where the stripped script stops being the source's code, as a finding; null when none.
function sameCode(source, served) {
    const shown = t => (t ? `${t.broken ? 'after a line break, ' : ''}${JSON.stringify(t.text)}` : 'nothing');
    const n = Math.max(source.length, served.length);
    for (let i = 0; i < n; i++) {
        const a = source[i], b = served[i];
        if (!a || !b || a.text !== b.text || a.broken !== b.broken) {
            const line = a ? a.from : source.length ? source[source.length - 1].to : 1;
            return { line, text: `stripped, it isn't the same code: token ${i + 1} is ${shown(a)} in the source and`
                + ` ${shown(b)} stripped (its line ${b ? b.from : '-'})` };
        }
    }
    return null;
}

// Every finding for a script, by line, and its stripped text. Throws acorn's SyntaxError when the source doesn't
// tokenize; a stripped script that doesn't is a finding.
function check(whole) {
    // The plugins read the script through a StreamReader, which drops a UTF-8 byte order mark before StripComments.
    const src = whole.replace(/^\uFEFF/, '');
    const source = read(src);
    const stripped = strip(src);
    const findings = spans(src, source);
    try {
        const differs = sameCode(source.tokens, read(stripped).tokens);
        if (differs) {
            findings.push(differs);
        }
    } catch (e) {
        if (!(e instanceof SyntaxError)) {
            throw e;
        }
        // Filed at the source line the stripped one came from; acorn's (line:column) left out of its message, as it
        // counts lines its own way.
        const at = kept(src)[lineFinder(stripped)(e.pos) - 1];
        const message = e.message.replace(/ \(\d+:\d+\)$/, '');
        findings.push({ line: at ? at.line : 1, text: `stripped, it doesn't parse: ${message}` });
    }
    return { findings: findings.sort((a, b) => a.line - b.line), stripped };
}

// ---------------------------------------------------------------- running it

function main(args) {
    if (args.length !== 1 || args[0].startsWith('-')) {
        console.error('usage: node tools/check-served.js <plugin folder>');
        return 2;
    }
    const folder = args[0].replace(/\/+$/, '');
    if (!fs.existsSync(path.join(folder, 'build.yaml'))) {
        console.error(`no plugin folder ${folder} (one with a build.yaml)`);
        return 2;
    }
    const bytes = s => Buffer.byteLength(s).toLocaleString('en-US');
    let found = 0;
    const sizes = [];
    for (const script of scripts(folder)) {
        const file = path.posix.join(folder, script);
        const src = fs.readFileSync(file, 'utf8');
        let result;
        try {
            result = check(src);
        } catch (e) {
            if (!(e instanceof SyntaxError)) {
                throw e; // the tool's own failure: its stack, exit 2
            }
            console.error(`can't parse ${file}: ${e.message}`);
            return 2;
        }
        result.findings.forEach(f => console.log(`${file}:${f.line}: ${f.text}`));
        found += result.findings.length;
        sizes.push(`${path.posix.basename(script)} ${bytes(src)} B, ${bytes(result.stripped)} B stripped`);
    }
    const list = sizes.length ? sizes.join('; ') : 'no scripts';
    console.log(found ? `served: ${found} found (${list})` : `served: the same code stripped (${list})`);
    return found ? 1 : 0;
}

if (require.main === module) {
    let code;
    try {
        code = main(process.argv.slice(2));
    } catch (e) {
        console.error(e.stack); // the tool's own failure: nothing was checked
        code = 2;
    }
    process.exit(code);
}
module.exports = { check, strip, read, sameCode };
