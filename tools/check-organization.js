// Checks a plugin's shipped scripts against the organization rules in CLAUDE.md (Changing a plugin's code: Organization
// and readability): node tools/check-organization.js <Folder>. build.sh runs it for each plugin it builds and tests.
//
// It reads every script under <Folder>/Jellyfin.Plugin.*/:
// - Headers: a comment line of its own, "// ", then four or more "=" or "-", then a title. They rank by their rule:
//   "=" above "-", and a longer rule above a shorter one (DogEar: "// ====" parts, long "// ----" sections, short
//   "// ---- " sub-sections). A header belongs to the nearest header of a higher rank before it, and its section runs
//   to the next header of its own rank or higher (or the end of the script). Its name is its title up to the first
//   ": " or " (" (the whole title when that leaves nothing).
// - Map: a script over 500 lines opens with one (a /* */ comment before any code). It names every top-level header and
//   every header in a section of over 300 lines, as whole words, in the headers' order: each after the name before
//   it. Headers of the same rank and name in a row, with only lower ones between them, share one mention (Web Client
//   Fixes' "fix: <id>" sections, one per fix: its server tests hold them to the catalogue's order), so what follows
//   their name isn't checked. A name is found as words anywhere after the one before it, so the map's other prose
//   can stand in for a name its list leaves out: a map keeps its list together, before any other prose that names
//   the same things.
// - Stretches: in a script over 500 lines, no more than 300 lines without a header, from the top to the end.
// - Functions: none over 80 lines, other than one that holds headers of its own (a closure of sections; a header is
//   the innermost function's around it) or the closure a script runs in (the script's one statement).
//
// <Folder>/tests/organization.json lists the long stretches and functions the plugin still carries, each with its
// length as a ceiling: {"<script, from the folder>": {"functions": {"<name>": 120}, "stretches": {"<title>": 340}}}.
// A function is listed by the name this prints, a stretch by the title of the header it starts at ("(top)" before the
// first); an entry covers one of them, so two long functions of one name can't both be listed. Without the file, what
// is found is only printed. With it, anything else found fails, and so does a listed one past its ceiling or no longer
// there: remove it, so the list only shrinks. A map is never listed: it is kept in step.
// Exit 0: nothing the list doesn't allow (or no list yet). Exit 1: what the list doesn't allow. Exit 2: can't check.
'use strict';
const fs = require('fs');
const path = require('path');

const MAP_LINES = 500;
const SECTION_LINES = 300;
const FUNCTION_LINES = 80;
const TOP = '(top)';

function loadAcorn() {
    try {
        return require('acorn');
    } catch (e) {
        console.error('check-organization.js needs acorn (package.json): run npm ci in the repository root (./build.sh'
            + ' does, unless offline with --refdir)');
        process.exit(2);
    }
}
const acorn = loadAcorn();

// ---------------------------------------------------------------- reading a script

// The program and its comments: a script first, a module when it doesn't parse as one. When neither parses, acorn's
// SyntaxError from the one that read further: a module's real mistake, not a script's complaint about its first
// import, and a script's, not a module's about a rule only strict code has.
function parse(src) {
    let error;
    for (const sourceType of ['script', 'module']) {
        const comments = [];
        try {
            const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType, locations: true, onComment: comments });
            return { ast, comments };
        } catch (e) {
            error = error && error.pos >= e.pos ? error : e;
        }
    }
    throw error;
}

function lineCount(src) {
    const lines = src.split('\n').length;
    return src.endsWith('\n') ? lines - 1 : lines;
}

// The headers in order, each with its rank, name, span (its section's lines), parent (the header it belongs to) and
// before (the header of its own rank before it, when no higher one comes between).
function headers(src, comments, lines) {
    const found = [];
    for (const c of comments) {
        const m = c.type === 'Line' && /^ (={4,}|-{4,}) +(\S.*?)\s*$/.exec(c.value);
        if (!m || src.slice(src.lastIndexOf('\n', c.start - 1) + 1, c.start).trim()) {
            continue; // not a rule and a title, or after code on its line
        }
        const rank = (m[1][0] === '=' ? 1e6 : 0) + m[1].length;
        const title = m[2].replace(/\s+/g, ' ');
        found.push({ line: c.loc.start.line, rank, title, name: title.split(/: | \(/)[0] || title });
    }
    found.forEach((h, i) => {
        const next = found.slice(i + 1).find(o => o.rank >= h.rank);
        h.span = (next ? next.line : lines + 1) - h.line;
        const earlier = found.slice(0, i).reverse();
        h.parent = earlier.find(o => o.rank > h.rank) || null;
        const sibling = earlier.find(o => o.rank >= h.rank);
        h.before = sibling && sibling.rank === h.rank ? sibling : null;
    });
    return found;
}

// The map's text, its lines joined; null when the script doesn't open with a /* */ comment.
function mapText(src, comments) {
    const first = comments[0];
    if (!first || first.type !== 'Block' || src.slice(0, first.start).trim()) {
        return null;
    }
    return first.value.split('\n').map(l => l.replace(/^\s*\* ?/, '')).join(' ').replace(/\s+/g, ' ');
}

// ---------------------------------------------------------------- the checks

// Where the name is next found in the map as whole words, from a place on; -1 when it isn't.
function findName(map, name, from) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(?<![\\p{L}\\p{N}_-])' + escaped + '(?![\\p{L}\\p{N}_-])', 'gu');
    re.lastIndex = from;
    const m = re.exec(map);
    return m ? m.index : -1;
}

function checkMap(map, heads) {
    const findings = [];
    let after = { at: 0, name: null }; // the last name found, and where it ends in the map
    for (const h of heads) {
        if ((h.before && h.before.name === h.name) || (h.parent && h.parent.span <= SECTION_LINES)) {
            continue; // the run's one mention is enough; a short section's sub-sections may go unnamed
        }
        const at = findName(map, h.name, after.at);
        if (at < 0) {
            findings.push({ kind: 'map', line: h.line, text: `map: "${h.name}" isn't named in the map`
                + (after.name ? ` after "${after.name}"` : '') + (h.name === h.title ? '' : ` (header "${h.title}")`) });
        } else {
            after = { at: at + h.name.length, name: h.name };
        }
    }
    return findings;
}

function checkStretches(heads, lines) {
    const starts = [{ line: 1, title: TOP }].concat(heads);
    const findings = [];
    starts.forEach((s, i) => {
        const length = (i + 1 < starts.length ? starts[i + 1].line : lines + 1) - s.line;
        if (length > SECTION_LINES) {
            findings.push({ kind: 'stretches', key: s.title, length, line: s.line,
                text: `${length} lines without a header, from ${s.title === TOP ? 'the top' : `"${s.title}"`}` });
        }
    });
    return findings;
}

// A function's name as a reader looks for it: what valueName gives, or the call it is handed to and the function that
// call is in.
function functionName(node, ancestors, text, names) {
    const parent = ancestors[ancestors.length - 1];
    const owner = () => {
        const enclosing = ancestors.slice().reverse().find(a => names.has(a));
        return enclosing && names.get(enclosing) ? ` in ${names.get(enclosing)}` : '';
    };
    const name = valueName(node, ancestors, text);
    if (name) {
        return name;
    }
    if ((parent.type === 'CallExpression' || parent.type === 'NewExpression') && parent.callee !== node) {
        // A string first argument tells callbacks of one call apart: addEventListener('click', …) and ('keyup', …).
        const first = parent.arguments[0];
        const named = first !== node && first.type === 'Literal' && typeof first.value === 'string';
        const what = named ? `${text(first)}, …` : '…';
        return `${text(parent.callee)}(${what}) callback${owner()}`;
    }
    return `anonymous function${owner()}`;
}

// What a function, object or class is called: its own name, the name it is assigned to, or its key in the object or
// class that holds it ("SCREENS.browser", "Player.play"); null when it has none.
function valueName(node, ancestors, text) {
    const parent = ancestors[ancestors.length - 1];
    if (node.id) {
        return node.id.name;
    }
    if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
        return parent.id.name;
    }
    if (parent.type === 'AssignmentExpression') {
        return text(parent.left);
    }
    if (['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent.type) && parent.value === node) {
        const key = parent.computed ? `[${text(parent.key)}]` : (parent.key.name || String(parent.key.value));
        // The object holding the property, or the class holding the method (its body in between).
        const at = ancestors.length - (parent.type === 'Property' ? 2 : 3);
        const holder = valueName(ancestors[at], ancestors.slice(0, at), text);
        return holder ? `${holder}.${key}` : key;
    }
    return null;
}

// The closure a script runs in: its one statement (directives aside) calls it, as (function () { … })(), with
// .call(this) or .apply, or after a "!". The ancestors run from the Program down, and none of these nodes is the root.
function isScriptClosure(node, ancestors) {
    let i = ancestors.length - 1;
    let child = node;
    const member = ancestors[i];
    if (member.type === 'MemberExpression' && member.object === node && !member.computed
        && (member.property.name === 'call' || member.property.name === 'apply')) {
        child = ancestors[i--];
    }
    if (ancestors[i].type !== 'CallExpression' || ancestors[i].callee !== child) {
        return false;
    }
    if (ancestors[--i].type === 'UnaryExpression') {
        i--;
    }
    return i === 1 && ancestors[1].type === 'ExpressionStatement' && ancestors[0].body.filter(s => !s.directive).length === 1;
}

function checkFunctions(ast, src, heads) {
    const text = n => {
        const t = src.slice(n.start, n.end).replace(/\s+/g, ' ');
        return t.length > 60 ? t.slice(0, 59) + '…' : t;
    };
    const names = new Map(); // function node -> its name ('' for the script's closure)
    const functions = [];
    const visit = (node, ancestors) => {
        if (/Function/.test(node.type)) {
            const scriptClosure = isScriptClosure(node, ancestors);
            const name = scriptClosure ? '' : functionName(node, ancestors, text, names);
            names.set(node, name);
            functions.push({ name, scriptClosure, start: node.loc.start.line, end: node.loc.end.line });
        }
        ancestors.push(node);
        for (const key of Object.keys(node)) {
            const value = node[key];
            for (const child of Array.isArray(value) ? value : [value]) {
                if (child && typeof child.type === 'string') {
                    visit(child, ancestors);
                }
            }
        }
        ancestors.pop();
    };
    visit(ast, []);
    // A closure of sections holds headers of its own: a header belongs to the innermost function around it (functions
    // nest, so that is the last one, in the order they start, that holds its line), not to the ones around that.
    const holders = new Set(heads.map(h => functions.filter(f => f.start < h.line && f.end > h.line).pop()));
    return functions.filter(f => !f.scriptClosure && !holders.has(f) && f.end - f.start + 1 > FUNCTION_LINES)
        .map(f => ({ kind: 'functions', key: f.name, length: f.end - f.start + 1, line: f.start,
            text: `function ${f.name}: ${f.end - f.start + 1} lines` }));
}

// Everything the rules find in one script: {kind: 'map' | 'stretches' | 'functions', key, length, line, text}.
function check(src) {
    const { ast, comments } = parse(src);
    const lines = lineCount(src);
    const heads = headers(src, comments, lines);
    const findings = [];
    if (lines > MAP_LINES) {
        const map = mapText(src, comments);
        if (map === null) {
            findings.push({ kind: 'map', line: 1, text: `no map: a script over ${MAP_LINES} lines opens with a map of`
                + ' its sections (a /* */ comment before any code)' });
        } else {
            findings.push(...checkMap(map, heads));
        }
        findings.push(...checkStretches(heads, lines));
    }
    findings.push(...checkFunctions(ast, src, heads));
    return findings.sort((a, b) => a.line - b.line);
}

// ---------------------------------------------------------------- the plugin's list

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

// What stops a check with exit 2: a list that isn't right, a script that doesn't parse.
function cantCheck(message) {
    return Object.assign(new Error(message), { cantCheck: true });
}

// The list, checked for its shape; null when the plugin has none yet.
function loadList(file) {
    if (!fs.existsSync(file)) {
        return null;
    }
    const bad = what => { throw cantCheck(`${file}: ${what}`); };
    const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
    let list;
    try {
        list = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        bad(e.message);
    }
    if (!isObject(list)) {
        bad('expected an object of scripts');
    }
    for (const [script, kinds] of Object.entries(list)) {
        if (!isObject(kinds)) {
            bad(`"${script}": expected an object with "functions" and/or "stretches"`);
        }
        for (const [kind, entries] of Object.entries(kinds)) {
            if (kind !== 'functions' && kind !== 'stretches') {
                bad(`"${script}": "${kind}" isn't "functions" or "stretches" (a map is kept in step, never listed)`);
            }
            if (!isObject(entries)) {
                bad(`"${script}" ${kind}: expected an object of names and lengths`);
            }
            for (const [key, ceiling] of Object.entries(entries)) {
                if (!Number.isInteger(ceiling) || ceiling < 1) {
                    bad(`"${script}" ${kind} "${key}": the ceiling is a length in lines`);
                }
            }
        }
    }
    return list;
}

// What the list doesn't allow: findings it doesn't name or that are past their ceiling, and entries no longer needed.
function judge(results, list, listName) {
    const refused = [];
    for (const [script, kinds] of Object.entries(list)) {
        if (!results.has(script)) {
            refused.push({ script, line: 0, text: `listed in ${listName}, but there's no such script: remove it` });
            continue;
        }
        for (const [kind, entries] of Object.entries(kinds)) {
            for (const key of Object.keys(entries)) {
                if (!results.get(script).some(f => f.kind === kind && f.key === key)) {
                    refused.push({ script, line: 0, text: kind === 'functions'
                        ? `function "${key}" is listed in ${listName}, but no function of that name is over`
                            + ` ${FUNCTION_LINES} lines any more: remove it`
                        : `stretch "${key}" is listed in ${listName}, but none from a header of that title is over`
                            + ` ${SECTION_LINES} lines any more (or the script is ${MAP_LINES} lines or less): remove it` });
                }
            }
        }
    }
    for (const [script, findings] of results) {
        const seen = new Set();
        for (const f of findings) {
            const entries = list[script] && list[script][f.kind]; // never a map: the list can't name one
            const ceiling = entries && Object.hasOwn(entries, f.key) ? entries[f.key] : 0;
            const again = seen.has(f.kind + ' ' + f.key);
            seen.add(f.kind + ' ' + f.key);
            if (!ceiling) {
                refused.push({ script, line: f.line, text: f.text });
            } else if (again) {
                refused.push({ script, line: f.line, text: `${f.text}: another of that name is the one listed in`
                    + ` ${listName}, and an entry covers one (give this one a name of its own)` });
            } else if (f.length > ceiling) {
                refused.push({ script, line: f.line, text: `${f.text}, past its ceiling of ${ceiling} in ${listName}` });
            }
        }
    }
    return refused;
}

function main(args) {
    if (args.length !== 1 || args[0].startsWith('-')) {
        console.error('usage: node tools/check-organization.js <plugin folder>');
        return 2;
    }
    const folder = args[0].replace(/\/+$/, '');
    if (!fs.existsSync(path.join(folder, 'build.yaml'))) {
        console.error(`no plugin folder ${folder} (one with a build.yaml)`);
        return 2;
    }
    const listName = path.posix.join(folder, 'tests', 'organization.json');
    let list;
    const results = new Map();
    try {
        list = loadList(listName);
        for (const script of scripts(folder)) {
            const file = path.posix.join(folder, script);
            try {
                results.set(script, check(fs.readFileSync(file, 'utf8')));
            } catch (e) {
                // acorn's, from parse(); anything else is this tool's own failure, and stops it with its stack.
                throw e instanceof SyntaxError ? cantCheck(`can't parse ${file}: ${e.message}`) : e;
            }
        }
    } catch (e) {
        if (!e.cantCheck) {
            throw e;
        }
        console.error(e.message);
        return 2;
    }
    const where = (script, line) => path.posix.join(folder, script) + (line ? `:${line}` : '');
    const found = [...results.values()].reduce((n, f) => n + f.length, 0);
    const scriptCount = `${results.size} script${results.size === 1 ? '' : 's'}`;
    if (list === null) {
        for (const [script, findings] of results) {
            findings.forEach(f => console.log(`${where(script, f.line)}: ${f.text}`));
        }
        console.log(`organization: not checked yet (no ${listName}): ${found} found in ${scriptCount}`);
        return 0;
    }
    const refused = judge(results, list, listName);
    refused.forEach(r => console.log(`${where(r.script, r.line)}: ${r.text}`));
    if (refused.length) {
        console.log(`organization: ${refused.length} not allowed by ${listName}`);
        return 1;
    }
    console.log(`organization: ${scriptCount} pass (${found} allowed by ${listName})`);
    return 0;
}

if (require.main === module) {
    process.exit(main(process.argv.slice(2)));
}
module.exports = { check };
