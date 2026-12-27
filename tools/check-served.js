// Checks that a plugin's shipped scripts stay the same code when served without their comments:
// node tools/check-served.js <Folder>. build.sh runs it for each plugin it builds and tests, after
// tools/check-organization.js.
//
// A plugin's device scripts reach devices without the /* */ block each opens with, // comments, blank
// lines, and the white space around each line, by the rule of strip() in tools/strip.js: the build strips each
// (tools/strip-scripts.targets; tools/check-embedded.js checks the DLL). Every other line break stays, so automatic
// semicolons fall as written. That is safe only while nothing else in the script spans lines: a string continued with a
// \ at a line's end, a template literal over lines, or another /* */ comment over lines would come out changed, or
// broken.
//
// For every .js under <Folder>/Jellyfin.Plugin.*/ but its build output, its parts in place (scripts() and whole() in
// tools/strip.js), a byte order mark it starts with left out first (as the build's strip does, and a plugin reading the
// script as text):
// - Spans: no token (a string, a template literal's text; its ${ } parts may span lines) holds a \n, and no comment
//   does but the /* */ block the script opens with, in the lines strip() drops. Each is named by its lines.
// - Same code: the script as strip() leaves it has the source's tokens, each with the same text, and a line break
//   before each one (in the gap or in a comment there) exactly where the source has one.
// - Stripped once: strip() of the stripped script is the stripped script (a script is sent as the build
//   embedded it, never stripped again).
// - Parts: no statement goes on past the edge of one.
// - Names: none is declared twice in one function (or at the script's top) by a var, a function or a parameter. Parts
//   share the function they are included in, and the browser takes a second function of a name in silence, for what
//   called the first too. (Two of a name where one is a let, const or class don't parse.) ESLint's no-redeclare, which
//   reads one file at a time, on the script whole.
// It prints each finding as <file>:<line>: <what> (lines counted at \n, as editors do; in the part's own
// file, for one in a part), and a line for the plugin: its scripts' sizes, whole and stripped, and how many //
// comments the strip leaves in each (after code only a parser could read: uncommented() in tools/strip.js).
// Exit 0: every script passes. Exit 1: a finding. Exit 2: can't check (no plugin folder, a script that doesn't parse,
// the tool's own failure).
'use strict';
const fs = require('fs');
const path = require('path');

// acorn as check-organization.js loads it (exit 2, saying to run npm ci, when it is missing).
const { acorn } = require('./check-organization');
// The strip and the list of a plugin's scripts, after acorn: a copy of the tool without npm ci's packages stops above,
// as it says.
const { strip, kept, opening, withoutBom, scripts, whole } = require('./strip');

// ---------------------------------------------------------------- the checks

// What an error of acorn's says, without the place it ends with: acorn counts lines its own way (lineFinder).
const reason = error => error.message.replace(/ \(\d+:\d+\)$/, '');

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
function spans(src, { tokens, comments }, lineOf) {
    const found = [];
    for (const t of tokens) {
        // At \n, where the strip splits the script: a U+2028 in a string is served as it is. Only strings and template
        // literals' text can hold one (a regular expression with a line break in it doesn't parse).
        if (t.text.includes('\n')) {
            const kind = t.label === 'string' ? 'a string continued over lines' : 'a template literal over lines';
            found.push({ line: t.from, text: `${kind} (lines ${lineOf(t.from)}-${lineOf(t.to)})` });
        }
    }
    // The comment the lines strip() drops hold whole: the opening block.
    const lines = src.split('\n');
    const dropped = lines.slice(0, opening(lines).dropped).join('\n').length;
    comments.forEach(c => {
        if (c.end > dropped && src.slice(c.start, c.end).includes('\n')) {
            found.push({ line: c.from, text: `a /* */ comment over lines (lines ${lineOf(c.from)}-${lineOf(c.to)}): only the block the`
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

// Every finding for a script, by line, its stripped text, and how many // comments that still holds. Throws acorn's SyntaxError when the source doesn't
// tokenize; a stripped script that doesn't is a finding. A finding's line is the text's; lineOf gives the one to print
// where its own text names lines.
function check(text, lineOf = line => line) {
    // As the build's strip takes it, and a plugin reading the script as text (a StreamReader).
    const src = withoutBom(text);
    const source = read(src);
    const stripped = strip(src);
    const findings = spans(src, source, lineOf);
    // Sent as stripped once: a plugin's server sends what the build embedded, never stripping it again (README),
    // so that text must be what the rule leaves. One whose stripped text opens with a /* */ block loses more stripped
    // again: '/* a */\n/* b */\nc;' strips to '/* b */\nc;', and that to 'c;'.
    let left = 0; // the // comments the strip leaves
    const again = strip(stripped);
    if (again !== stripped) {
        const lost = stripped.split('\n').length - (again ? again.split('\n').length : 0);
        findings.push({ line: kept(src)[0].line, text: `stripped twice, it loses more: its first ${lost === 1 ? 'line'
            : `${lost} lines`}, a /* */ block it opens with once stripped (it is sent stripped once)` });
    }
    try {
        const sent = read(stripped);
        left = sent.comments.filter(c => c.type === 'Line').length;
        const differs = sameCode(source.tokens, sent.tokens);
        if (differs) {
            findings.push(differs);
        }
    } catch (e) {
        if (!(e instanceof SyntaxError)) {
            throw e;
        }
        // Filed at the source line the stripped one came from.
        const at = kept(src)[lineFinder(stripped)(e.pos) - 1];
        findings.push({ line: at ? at.line : 1, text: `stripped, it doesn't parse: ${reason(e)}` });
    }
    return { findings: findings.sort((a, b) => a.line - b.line), stripped, left };
}

// Where a statement goes on past the edge of a part of the script: one with no semicolon goes on with what comes next, a
// bracket as a call, though each file parses by itself. A part is whole statements when the innermost block around it (or
// the script) has none that is both in it and out. src: whole()'s; a finding for each such statement.
function overEdges(src, ast) {
    const blocks = [];
    const visit = node => {
        if (node && typeof node === 'object') {
            if (node.type === 'Program' || node.type === 'BlockStatement') {
                blocks.push(node);
            }
            Object.values(node).forEach(visit); // an array of nodes too
        }
    };
    visit(ast);
    const parts = new Map(); // each part's file: where its lines start and end in the text
    let start = 0;
    src.text.split('\n').forEach((text, i) => {
        const { file } = src.at(i + 1), end = start + text.length;
        parts.set(file, { start: parts.has(file) ? parts.get(file).start : start, end });
        start = end + 1;
    });
    parts.delete(src.script);
    const found = new Map(); // by statement: past two edges, it is one finding
    for (const [file, part] of parts) {
        const around = blocks.filter(b => b.start <= part.start && b.end >= part.end).pop() || ast; // outer blocks first
        around.body.filter(s => s.start < part.end && s.end > part.start && (s.start < part.start || s.end > part.end))
            .filter(s => !found.has(s)).forEach(s => found.set(s, { line: lineFinder(src.text)(s.start), text: 'a statement'
                + ` goes on past the edge of the part ${path.posix.relative(path.dirname(src.script), file)}: end it with a`
                + ' semicolon' }));
    }
    return [...found.values()];
}

// The nodes right under a node, in the script's order.
const children = node => Object.values(node).flat().filter(child => child && typeof child.type === 'string');

// The identifiers a declared name or pattern holds: a, { b, c: d = 1 }, [e, ...f].
function declared(pattern) {
    switch (pattern && pattern.type) {
    case 'Identifier':
        return [pattern];
    case 'ObjectPattern':
        return pattern.properties.flatMap(p => declared(p.type === 'Property' ? p.value : p));
    case 'ArrayPattern':
        return pattern.elements.flatMap(declared); // a gap is null
    case 'AssignmentPattern':
        return declared(pattern.left);
    case 'RestElement':
        return declared(pattern.argument);
    default:
        return []; // null
    }
}

// Names declared twice in one function, or at the script's top: a finding at each declaration after the first, which it
// names. A function in a block isn't counted: strict code keeps it to the block, and a second one there doesn't parse.
// src: whole()'s.
function declaredTwice(src, ast) {
    const lineOf = lineFinder(src.text);
    const found = [];
    const checkScope = scope => {
        const names = scope.type === 'Program' || scope.type === 'StaticBlock' ? [] : scope.params.flatMap(declared);
        const inner = [];
        const visit = (node, parent) => {
            if (/Function/.test(node.type) || node.type === 'StaticBlock') {
                inner.push(node);
                if (node.type === 'FunctionDeclaration' && (parent === scope || parent === scope.body)) {
                    names.push(node.id);
                }
                return;
            }
            if (node.type === 'VariableDeclaration' && node.kind === 'var') {
                names.push(...node.declarations.flatMap(d => declared(d.id)));
            }
            children(node).forEach(child => visit(child, node));
        };
        children(scope).forEach(child => visit(child, scope));
        const first = new Map(); // name -> its first declaration
        for (const id of names) {
            if (!first.has(id.name)) {
                first.set(id.name, id);
                continue;
            }
            const { file, line } = src.at(lineOf(first.get(id.name).start));
            found.push({ line: lineOf(id.start), text: `"${id.name}" is declared a second time in one function, first at`
                + ` ${file}:${line}: rename one` });
        }
        inner.forEach(checkScope);
    };
    checkScope(ast);
    return found;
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
        let src, result;
        try {
            src = whole(file);
        } catch (e) {
            console.error(`can't read ${file}: ${e.message}`);
            return 2;
        }
        try {
            // Whole, as devices run it: check-organization.js parses each part by itself, which passes two that declare
            // one name (for a let, const or class, a SyntaxError here).
            const ast = acorn.parse(src.text, { ecmaVersion: 'latest' });
            result = check(src.text, line => src.at(line).line);
            result.findings.push(...overEdges(src, ast), ...declaredTwice(src, ast));
        } catch (e) {
            if (!(e instanceof SyntaxError)) {
                throw e; // the tool's own failure: its stack, exit 2
            }
            const at = src.at(lineFinder(src.text)(e.pos));
            console.error(`can't parse ${at.file}:${at.line}: ${reason(e)}`);
            return 2;
        }
        result.findings.forEach(f => {
            const { file: from, line } = src.at(f.line);
            console.log(`${from}:${line}: ${f.text}`);
        });
        found += result.findings.length;
        const left = result.left ? ` with ${result.left} // comment${result.left > 1 ? 's' : ''} left` : '';
        sizes.push(`${path.posix.basename(script)} ${bytes(src.text)} B, ${bytes(result.stripped)} B stripped${left}`);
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
