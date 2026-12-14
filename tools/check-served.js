// Checks that a plugin's shipped scripts stay the same code when served without their comments:
// node tools/check-served.js <Folder>. build.sh runs it for each plugin it builds and tests, after
// tools/check-organization.js.
//
// Web Client Fixes (FixesController.StripComments) and Server Control Interface (PageScript.StripComments) send their
// device script without the /* */ block it opens with (when nothing follows its */ on that line), the lines whose first
// non-blank characters are //, blank lines, and the white space around each line. Every other line break stays, so
// automatic semicolons fall as written. That is safe only while nothing else in the script spans lines: a string
// continued with a \ at a line's end, a template literal over lines, or another /* */ comment over lines would come out
// changed, or broken. The other plugins are held to it too, ready for the same step (Plugin TODOs
// all-strip-comments-served); a plugin that strips another way changes strip() below first.
//
// For every .js under <Folder>/Jellyfin.Plugin.*/ but its build output (as check-organization.js finds them):
// - Spans: no token (a string, a template literal's text, a regular expression) holds a line break, and no comment but
//   the one the script opens with spans lines. Each is named by the lines it spans.
// - Same code: the script as strip() leaves it has the source's tokens, each with the same text, and a line break
//   before each one (in the gap or in a comment there) exactly where the source has one.
// It prints each finding as <file>:<line>: <what>, and a line for the plugin: its scripts' sizes, whole and stripped.
// Exit 0: every script passes. Exit 1: a finding. Exit 2: can't check (no plugin folder, a script that doesn't parse,
// the tool's own failure).
'use strict';
const fs = require('fs');
const path = require('path');

function loadAcorn() {
    try {
        return require('acorn');
    } catch (e) {
        console.error('check-served.js needs acorn (package.json): run npm ci in the repository root (./build.sh does,'
            + ' unless offline with --refdir)');
        process.exit(2);
    }
}
const acorn = loadAcorn();
const { scripts } = require('./check-organization');

// ---------------------------------------------------------------- the plugins' strip

// .NET's string.Trim() set (char.IsWhiteSpace): JavaScript's \s, less U+FEFF, plus U+0085.
const WHITE = '[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const trimStart = s => s.replace(new RegExp(`^${WHITE}+`), '');
const trimEnd = s => s.replace(new RegExp(`${WHITE}+$`), '');
const trim = s => trimEnd(trimStart(s));

// The script as the plugins' StripComments leaves it, step for step: split at \n; the opening /* */ block's lines go
// when the script's first line starts with /* and the first line holding */ ends with it; each line is trimmed; the
// empty ones and those starting with // go; the rest are joined with \n.
function strip(src) {
    const lines = src.split('\n');
    let from = 0;
    if (trimStart(lines[0]).startsWith('/*')) {
        const close = lines.findIndex(l => l.includes('*/'));
        if (close >= 0 && trimEnd(lines[close]).endsWith('*/')) {
            from = close + 1;
        }
    }
    return lines.slice(from).map(trim).filter(l => l.length > 0 && !l.startsWith('//')).join('\n');
}

// ---------------------------------------------------------------- the checks

// What JavaScript ends a line at.
const LINE_BREAK = /[\n\r\u2028\u2029]/;

// The tokens, each with its text, lines, and whether a line break parts it from the one before; and the comments.
function read(src) {
    const comments = [];
    const tokens = [];
    let end = 0;
    for (const t of acorn.tokenizer(src, { ecmaVersion: 'latest', locations: true, onComment: comments })) {
        tokens.push({
            label: t.type.label,
            text: src.slice(t.start, t.end),
            from: t.loc.start.line,
            to: t.loc.end.line,
            broken: tokens.length > 0 && LINE_BREAK.test(src.slice(end, t.start)),
        });
        end = t.end;
    }
    return { tokens, comments };
}

const KINDS = { string: 'a string continued over lines', template: 'a template literal over lines',
    invalidTemplate: 'a template literal over lines', regexp: 'a regular expression over lines' };

// Tokens and comments that span lines, the comment the script opens with aside.
function spans(src, { tokens, comments }) {
    const found = [];
    for (const t of tokens) {
        if (t.from !== t.to) {
            const kind = KINDS[t.label] || `a ${t.label} token over lines`;
            found.push({ line: t.from, text: `${kind} (lines ${t.from}-${t.to})` });
        }
    }
    const opening = comments.length && comments[0].type === 'Block' && !src.slice(0, comments[0].start).trim();
    comments.forEach((c, i) => {
        if (c.loc.start.line !== c.loc.end.line && !(i === 0 && opening)) {
            found.push({ line: c.loc.start.line, text: `a /* */ comment over lines (lines ${c.loc.start.line}-`
                + `${c.loc.end.line}): only the one the script opens with may span lines` });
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
function check(src) {
    const source = read(src);
    const stripped = strip(src);
    const findings = spans(src, source);
    let served;
    try {
        served = read(stripped).tokens;
    } catch (e) {
        if (!(e instanceof SyntaxError)) {
            throw e;
        }
        findings.push({ line: 1, text: `stripped, it doesn't parse: ${e.message} (at the stripped script's line`
            + ` ${e.loc && e.loc.line})` });
    }
    const differs = served && sameCode(source.tokens, served);
    if (differs) {
        findings.push(differs);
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
        const bytes = s => Buffer.byteLength(s).toLocaleString('en-US');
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
