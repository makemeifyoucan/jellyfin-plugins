// Checks a plugin's shipped scripts against the organization rules in CLAUDE.md (Changing a plugin's code: Organization
// and readability): node tools/check-organization.js <Folder>. build.sh runs it for each plugin it builds and tests.
//
// It reads every script under <Folder>/Jellyfin.Plugin.*/:
// - Headers: a comment line of its own, "// ", then four or more "=" or "-", then a title. They rank by their rule:
//   "=" above "-", and a longer rule above a shorter one (DogEar: "// ====" parts, long "// ----" sections, short
//   "// ---- " sub-sections). A header belongs to the nearest header of a higher rank before it, and its section runs
//   to the next header of its own rank or higher (or the end of the script). Its name is its title up to the first
//   ": " or " (".
// - Map: a script over 500 lines opens with one (a /* */ comment before any code). It names every top-level header and
//   every header in a section of over 300 lines, as whole words, in the headers' order: each after the name before
//   it. Headers of the same rank and name in a row, with only lower ones between them, share one mention (Web Client
//   Fixes' "fix: <id>" sections, one per fix: its server tests hold them to the catalogue's order).
// - Stretches: in a script over 500 lines, no more than 300 lines without a header, from the top to the end.
// - Functions: none over 80 lines, other than one that holds headers (a closure of sections) or the closure a script
//   runs in.
//
// <Folder>/tests/organization.json lists the long stretches and functions the plugin still carries, each with its
// length as a ceiling: {"<script, from the folder>": {"functions": {"<name>": 120}, "stretches": {"<title>": 340}}}.
// A function is listed by the name this prints (one entry covers every long function of that name), a stretch by the
// title of the header it starts at ("(top)" before the first). Without the file, what is found is only printed. With
// it, anything else found fails, and so does a listed one past its ceiling or no longer there: remove it, so the list
// only shrinks. A map is never listed: it is kept in step.
// Exit 0: nothing the list doesn't allow (or no list yet). Exit 1: findings the list doesn't allow. Exit 2: can't check.
'use strict';
const fs = require('fs');
const path = require('path');

const MAP_LINES = 500;
const SECTION_LINES = 300;
const FUNCTION_LINES = 80;
const TOP = '(top)';

function loadAcorn() {
    for (const where of ['acorn', '/opt/node-tools/node_modules/acorn']) {
        try { return require(where); } catch (e) { /* try the next place */ }
    }
    console.error('check-organization.js needs acorn: run `npm install --no-save acorn` in the repository root '
        + '(package.json stays as it is)');
    process.exit(2);
}

// ---------------------------------------------------------------- reading a script

// The program and its comments: a script first, a module when it doesn't parse as one.
function parse(acorn, src) {
    let error;
    for (const sourceType of ['script', 'module']) {
        const comments = [];
        try {
            const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType, locations: true, onComment: comments });
            return { ast, comments };
        } catch (e) {
            error = error || e;
        }
    }
    throw error;
}

function lineCount(src) {
    const lines = src.split('\n').length;
    return src.endsWith('\n') ? lines - 1 : lines;
}

// The headers in order, each with its rank, name, parent (the header it belongs to) and span (its section's lines).
function headers(src, comments, lines) {
    const found = [];
    for (const c of comments) {
        const m = c.type === 'Line' && /^ ?(={4,}|-{4,}) +(\S.*?)\s*$/.exec(c.value);
        if (!m || src.slice(src.lastIndexOf('\n', c.start - 1) + 1, c.start).trim()) {
            continue; // not a rule and a title, or after code on its line
        }
        const rank = (m[1][0] === '=' ? 1e6 : 0) + m[1].length;
        const title = m[2].replace(/\s+/g, ' ');
        found.push({ line: c.loc.start.line, rank, title, name: title.split(/: | \(/)[0] });
    }
    found.forEach((h, i) => {
        const next = found.slice(i + 1).find(o => o.rank >= h.rank);
        h.span = (next ? next.line : lines + 1) - h.line;
        h.parent = found.slice(0, i).reverse().find(o => o.rank > h.rank) || null;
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
    let after = { at: 0, name: null };  // the last name found, and where it ends in the map
    const previous = new Map(); // rank -> the header of that rank before, since the last header of a higher rank
    for (const h of heads) {
        const before = previous.get(h.rank);
        for (const rank of previous.keys()) {
            if (rank < h.rank) {
                previous.delete(rank);
            }
        }
        previous.set(h.rank, h);
        if ((before && before.name === h.name) || (h.parent && h.parent.span <= SECTION_LINES)) {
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

// A function's name as a reader looks for it: its own, what it is assigned to, its object and key, or the call it is
// handed to and the function that call is in.
function functionName(node, ancestors, text, names) {
    const parent = ancestors[ancestors.length - 1];
    const owner = () => {
        const enclosing = ancestors.slice().reverse().find(a => names.has(a));
        return enclosing && names.get(enclosing) ? ` in ${names.get(enclosing)}` : '';
    };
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
        return memberName(parent, ancestors.slice(0, -1), text);
    }
    if ((parent.type === 'CallExpression' || parent.type === 'NewExpression') && parent.callee !== node) {
        return `${text(parent.callee)}(…) callback${owner()}`;
    }
    return `anonymous function${owner()}`;
}

// "SCREENS.browser" for a property of an object assigned to a name, "Player.play" for a class's method.
function memberName(member, ancestors, text) {
    const key = member.computed ? `[${text(member.key)}]` : (member.key.name || String(member.key.value));
    const holder = ancestors[ancestors.length - 1];
    const above = ancestors[ancestors.length - 2];
    let ownerName = null;
    if (holder.type === 'ClassBody') {
        ownerName = above.id ? above.id.name : null;
    } else if (above && above.type === 'VariableDeclarator' && above.id.type === 'Identifier') {
        ownerName = above.id.name;
    } else if (above && above.type === 'AssignmentExpression') {
        ownerName = text(above.left);
    } else if (above && above.type === 'Property' && above.value === holder) {
        ownerName = memberName(above, ancestors.slice(0, -2), text);
    }
    return ownerName ? `${ownerName}.${key}` : key;
}

// The closure a script runs in: (function () { … })(), also with .call(this) or a leading "!".
function isScriptClosure(node, ancestors) {
    let i = ancestors.length - 1;
    let child = node;
    if (ancestors[i] && ancestors[i].type === 'MemberExpression' && ancestors[i].object === node) {
        child = ancestors[i--];
    }
    if (!ancestors[i] || ancestors[i].type !== 'CallExpression' || ancestors[i].callee !== child) {
        return false;
    }
    i--;
    if (ancestors[i] && ancestors[i].type === 'UnaryExpression') {
        i--;
    }
    return !!ancestors[i] && ancestors[i].type === 'ExpressionStatement' && i === 1 && ancestors[0].type === 'Program';
}

function checkFunctions(ast, src, heads) {
    const text = n => {
        const t = src.slice(n.start, n.end).replace(/\s+/g, ' ');
        return t.length > 60 ? t.slice(0, 59) + '…' : t;
    };
    const names = new Map(); // function node -> its name ('' for the script's closure)
    const findings = [];
    const visit = (node, ancestors) => {
        if (/Function/.test(node.type)) {
            const start = node.loc.start.line;
            const end = node.loc.end.line;
            const scriptClosure = isScriptClosure(node, ancestors);
            const name = scriptClosure ? '' : functionName(node, ancestors, text, names);
            names.set(node, name);
            const holdsHeaders = heads.some(h => h.line > start && h.line < end);
            if (!scriptClosure && !holdsHeaders && end - start + 1 > FUNCTION_LINES) {
                findings.push({ kind: 'functions', key: name, length: end - start + 1, line: start,
                    text: `function ${name}: ${end - start + 1} lines` });
            }
        }
        ancestors.push(node);
        for (const key of Object.keys(node)) {
            const value = node[key];
            for (const child of Array.isArray(value) ? value : [value]) {
                if (child && typeof child.type === 'string' && key !== 'loc') {
                    visit(child, ancestors);
                }
            }
        }
        ancestors.pop();
    };
    visit(ast, []);
    return findings;
}

// Everything the rules find in one script: {kind: 'map' | 'stretches' | 'functions', key, length, line, text}.
function check(acorn, src) {
    const { ast, comments } = parse(acorn, src);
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

// The list, checked for its shape; null when the plugin has none yet.
function loadList(file) {
    if (!fs.existsSync(file)) {
        return null;
    }
    const bad = what => { throw new Error(`${file}: ${what}`); };
    let list;
    try {
        list = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        bad(e.message);
    }
    if (!list || typeof list !== 'object' || Array.isArray(list)) {
        bad('expected an object of scripts');
    }
    for (const [script, kinds] of Object.entries(list)) {
        if (!kinds || typeof kinds !== 'object' || Array.isArray(kinds)) {
            bad(`"${script}": expected an object with "functions" and/or "stretches"`);
        }
        for (const [kind, entries] of Object.entries(kinds)) {
            if (kind !== 'functions' && kind !== 'stretches') {
                bad(`"${script}": "${kind}" isn't "functions" or "stretches" (a map is kept in step, never listed)`);
            }
            if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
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
                    refused.push({ script, line: 0, text: `${kind} "${key}" is listed in ${listName}, but it isn't over`
                        + ` ${kind === 'functions' ? FUNCTION_LINES : SECTION_LINES} lines any more: remove it` });
                }
            }
        }
    }
    for (const [script, findings] of results) {
        for (const f of findings) {
            const entries = f.kind !== 'map' && list[script] && list[script][f.kind];
            const ceiling = entries && Object.hasOwn(entries, f.key) ? entries[f.key] : 0;
            if (!ceiling) {
                refused.push({ script, line: f.line, text: f.text });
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
    const acorn = loadAcorn();
    const listName = path.posix.join(folder, 'tests', 'organization.json');
    let list;
    const results = new Map();
    try {
        list = loadList(listName);
        for (const script of scripts(folder)) {
            const file = path.posix.join(folder, script);
            try {
                results.set(script, check(acorn, fs.readFileSync(file, 'utf8')));
            } catch (e) {
                throw new Error(`can't parse ${file}: ${e.message}`);
            }
        }
    } catch (e) {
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
} else {
    module.exports = { check, loadAcorn };
}
