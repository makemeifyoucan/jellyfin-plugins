// Checks that two versions of a script differ only in where function declarations sit, and in comments and layout:
// node DogEar/tools/check-moves.js <old.js> <new.js>
//
// Function declarations hoist, so one can move anywhere within its scope without changing what runs. Everything else
// (var initializers, top-level calls, listener registrations) runs in order, so in every scope (the program, an
// immediately-called function or arrow function, each function declaration's body) the other statements must keep
// their order, token for token. Comments and whitespace are not tokens, so rewrapped comments and moved blank lines
// pass. The two lists of statements are aligned before they're compared, so one added or moved statement is reported
// once, not with every statement after it.
// Exit 0: the same program. Exit 1: it differs (each difference is printed). Exit 2: can't check.
'use strict';
const fs = require('fs');

function loadAcorn() {
    for (const where of ['acorn', '/opt/node-tools/node_modules/acorn']) {
        try { return require(where); } catch (e) { /* try the next place */ }
    }
    console.error('check-moves.js needs acorn: run `npm install --no-save acorn` in the repository root '
        + '(package.json stays as it is)');
    process.exit(2);
}
const acorn = loadAcorn();

// A script first; a module (import, export, top-level await) when it doesn't parse as one.
function load(file) {
    const src = fs.readFileSync(file, 'utf8');
    let error;
    for (const sourceType of ['script', 'module']) {
        const options = { ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true };
        try {
            return { file, src, options, body: acorn.parse(src, options).body };
        } catch (e) {
            error = error || e;
        }
    }
    throw error;
}

// The tokens of a piece of the source: what the engine sees, without comments or layout.
function tokens(v, start, end) {
    return Array.from(acorn.tokenizer(v.src.slice(start, end), v.options),
        t => t.type.label + ':' + (t.value === undefined ? '' : String(t.value))).join(' ');
}

// (function () { … })(…), (() => { … })(…), (async () => { … })(…), their .call(…) and .apply(…), the same after !,
// void or await, and followed by .then(…), .catch(…) or .finally(…): a scope of its own, checked statement by statement.
function iife(stmt) {
    if (stmt.type !== 'ExpressionStatement') return null;
    let call = stmt.expression;
    if (call.type === 'UnaryExpression' || call.type === 'AwaitExpression') call = call.argument;
    const chained = c => c.type === 'CallExpression' && c.callee.type === 'MemberExpression' && !c.callee.computed
        && /^(then|catch|finally)$/.test(c.callee.property.name) && c.callee.object.type === 'CallExpression';
    while (chained(call)) call = call.callee.object;
    if (call.type !== 'CallExpression') return null;
    let callee = call.callee;
    if (callee.type === 'MemberExpression' && !callee.computed && /^(call|apply)$/.test(callee.property.name)) {
        callee = callee.object;
    }
    if (callee.type === 'FunctionExpression') return callee;
    return callee.type === 'ArrowFunctionExpression' && callee.body.type === 'BlockStatement' ? callee : null;
}

let differences = 0, scopes = 0, statements = 0, functions = 0;

function differ(where, what, a, b, na, nb) {
    differences++;
    if (differences > 30) return;
    const line = (v, n) => n ? v.file + ':' + n.loc.start.line + '  ' + v.src.slice(n.start, n.end).split('\n')[0].slice(0, 90) : '(none)';
    console.log('DIFFERENT in ' + where + ': ' + what + '\n  old ' + line(a, na) + '\n  new ' + line(b, nb));
}

// What a statement must keep, token for token: all of it, or for an immediately-called function everything but its
// body (the call, its arguments), whose statements are compared as a scope of their own.
function key(v, s) {
    const f = iife(s);
    return f ? 'iife ' + tokens(v, s.start, f.body.start) + ' … ' + tokens(v, f.body.end, s.end) : tokens(v, s.start, s.end);
}

// The longest common subsequence of two lists of keys, as pairs of indexes, in order.
function align(ka, kb) {
    const n = ka.length, m = kb.length;
    const len = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            len[i][j] = ka[i] === kb[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
        }
    }
    const pairs = [];
    for (let i = 0, j = 0; i < n && j < m;) {
        if (ka[i] === kb[j]) { pairs.push([i, j]); i++; j++; } else if (len[i + 1][j] >= len[i][j + 1]) { i++; } else { j++; }
    }
    return pairs;
}

function compareScope(a, b, bodyA, bodyB, where) {
    scopes++;
    const split = body => {
        const fns = new Map(), rest = [], twice = [];
        for (const s of body) {
            if (s.type !== 'FunctionDeclaration') { rest.push(s); continue; }
            if (fns.has(s.id.name)) twice.push(fns.get(s.id.name));
            fns.set(s.id.name, s); // the later declaration is the one that runs
        }
        return { fns, rest, twice };
    };
    const x = split(bodyA), y = split(bodyB);
    // Two declarations of one name in a scope: the later one wins, so their order matters and moving them isn't safe.
    for (const s of x.twice) differ(where, 'function ' + s.id.name + ' is declared twice in the old version', a, b, s, null);
    for (const s of y.twice) differ(where, 'function ' + s.id.name + ' is declared twice in the new version', a, b, null, s);

    const ka = x.rest.map(s => key(a, s)), kb = y.rest.map(s => key(b, s));
    const pairs = align(ka, kb);
    statements += Math.max(ka.length, kb.length);
    const inner = (sa, sb, n) => {
        const fa = iife(sa), fb = iife(sb);
        if (fa && fb) compareScope(a, b, fa.body.body, fb.body.body, where + ' > statement ' + (n + 1) + ' (function)');
    };
    // What the alignment left over: a statement whose tokens turn up among the other version's leftovers moved.
    const matchedA = new Set(pairs.map(p => p[0])), matchedB = new Set(pairs.map(p => p[1]));
    const spare = new Map(), moved = new Map(); // key -> unmatched new indexes; old index -> new index
    kb.forEach((k, n) => { if (!matchedB.has(n)) spare.set(k, (spare.get(k) || []).concat(n)); });
    ka.forEach((k, o) => {
        if (!matchedA.has(o) && (spare.get(k) || []).length) moved.set(o, spare.get(k).shift());
    });
    const movedTo = new Set(moved.values());
    let o = 0, n = 0;
    for (const [po, pn] of [...pairs, [ka.length, kb.length]]) {
        // Between two matched statements: what only one version has. A statement on both sides of the gap at once
        // is one that changed.
        const gone = [], added = [];
        for (; o < po; o++) if (!moved.has(o)) gone.push(o);
        for (; n < pn; n++) if (!movedTo.has(n)) added.push(n);
        while (gone.length || added.length) {
            const g = gone.shift(), d = added.shift();
            if (g !== undefined && d !== undefined) {
                const call = iife(x.rest[g]) && iife(y.rest[d]);
                differ(where, 'statement ' + (d + 1) + (call ? ' (an immediately-called function) is called differently' : ' differs'),
                    a, b, x.rest[g], y.rest[d]);
                inner(x.rest[g], y.rest[d], d);
            } else if (g !== undefined) {
                differ(where, 'statement ' + (g + 1) + ' is only in the old version', a, b, x.rest[g], null);
            } else {
                differ(where, 'statement ' + (d + 1) + ' is only in the new version', a, b, null, y.rest[d]);
            }
        }
        if (po < ka.length) inner(x.rest[po], y.rest[pn], pn);
        o = po + 1;
        n = pn + 1;
    }
    for (const [from, to] of moved) {
        differ(where, 'statement ' + (from + 1) + ' moved (to statement ' + (to + 1) + ')', a, b, x.rest[from], y.rest[to]);
        inner(x.rest[from], y.rest[to], to);
    }

    for (const [name, fa] of x.fns) {
        const fb = y.fns.get(name);
        if (!fb) { differ(where, 'function ' + name + ' is gone', a, b, fa, null); continue; }
        functions++;
        if (tokens(a, fa.start, fa.body.start) !== tokens(b, fb.start, fb.body.start)) {
            differ(where, 'function ' + name + "'s parameters differ", a, b, fa, fb);
        }
        compareScope(a, b, fa.body.body, fb.body.body, where + ' > ' + name);
    }
    for (const [name, fb] of y.fns) {
        if (!x.fns.has(name)) differ(where, 'function ' + name + ' is new', a, b, null, fb);
    }
}

if (process.argv.length !== 4) {
    console.error('usage: node DogEar/tools/check-moves.js <old.js> <new.js>');
    process.exit(2);
}
let a, b;
try {
    a = load(process.argv[2]);
    b = load(process.argv[3]);
} catch (e) {
    console.error('check-moves.js: ' + e.message);
    process.exit(2);
}
compareScope(a, b, a.body, b.body, 'the program');
if (differences > 30) console.log('… and ' + (differences - 30) + ' more');
console.log((differences ? 'DIFFERENT' : 'OK') + ': ' + b.file + ' (' + scopes + ' scopes, ' + statements + ' statements, '
    + functions + ' functions)');
process.exit(differences ? 1 : 0);
