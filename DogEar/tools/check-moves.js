// Checks that two versions of a script differ only in where function declarations sit, and in comments and layout:
// node DogEar/tools/check-moves.js <old.js> <new.js>
//
// Function declarations hoist, so one can move anywhere within its scope without changing what runs. Everything else
// (var initializers, top-level calls, listener registrations) runs in order, so in every scope (the program, an
// immediately-called function, each function declaration's body) the other statements must keep their order, token
// for token. Comments and whitespace are not tokens, so rewrapped comments and moved blank lines pass.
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
const OPTIONS = { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: true };

function load(file) {
    const src = fs.readFileSync(file, 'utf8');
    return { file, src, body: acorn.parse(src, OPTIONS).body };
}

// The tokens of a piece of the source: what the engine sees, without comments or layout.
function tokens(v, start, end) {
    return Array.from(acorn.tokenizer(v.src.slice(start, end), OPTIONS),
        t => t.type.label + ':' + (t.value === undefined ? '' : String(t.value))).join(' ');
}

// (function () { … })(…) and (function () { … }).call(…): a scope of its own, checked statement by statement.
function iife(stmt) {
    if (stmt.type !== 'ExpressionStatement') return null;
    let call = stmt.expression;
    if (call.type === 'UnaryExpression') call = call.argument;
    if (call.type !== 'CallExpression') return null;
    let callee = call.callee;
    if (callee.type === 'MemberExpression' && !callee.computed && /^(call|apply)$/.test(callee.property.name)) {
        callee = callee.object;
    }
    return callee.type === 'FunctionExpression' ? callee : null;
}

let differences = 0, scopes = 0, statements = 0, functions = 0;

function differ(where, what, a, b, na, nb) {
    differences++;
    if (differences > 30) return;
    const line = (v, n) => n ? v.file + ':' + n.loc.start.line + '  ' + v.src.slice(n.start, n.end).split('\n')[0].slice(0, 90) : '(none)';
    console.log('DIFFERENT in ' + where + ': ' + what + '\n  old ' + line(a, na) + '\n  new ' + line(b, nb));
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

    const n = Math.max(x.rest.length, y.rest.length);
    for (let i = 0; i < n; i++) {
        const sa = x.rest[i], sb = y.rest[i];
        statements++;
        if (!sa || !sb) { differ(where, 'statement ' + (i + 1) + ' is only in one version', a, b, sa, sb); break; }
        const fa = iife(sa), fb = iife(sb);
        if (fa && fb) {
            // Everything but the function's body (the call, its arguments) must match; the body is a scope of its own.
            if (tokens(a, sa.start, fa.body.start) + tokens(a, fa.body.end, sa.end)
                !== tokens(b, sb.start, fb.body.start) + tokens(b, fb.body.end, sb.end)) {
                differ(where, 'statement ' + (i + 1) + ' (an immediately-called function) is called differently', a, b, sa, sb);
            }
            compareScope(a, b, fa.body.body, fb.body.body, where + ' > statement ' + (i + 1) + ' (function)');
        } else if (tokens(a, sa.start, sa.end) !== tokens(b, sb.start, sb.end)) {
            differ(where, 'statement ' + (i + 1) + ' differs (or moved)', a, b, sa, sb);
        }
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
