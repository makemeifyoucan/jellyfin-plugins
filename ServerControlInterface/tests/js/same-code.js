'use strict';
// Whether a script as PageScript.StripComments serves it is what tools/check-served.js expects: the C# suite runs it on
// sci.js and on edge cases.
//   node ServerControlInterface/tests/js/same-code.js <source.js> <served.js> [<source.js> <served.js> ...]
// Prints a JSON array, one entry for each pair: { strip, code, tokens }.
// - strip: null when the served script is what tools/check-served.js's strip() makes of the source, byte for byte (the
//   rule build.sh checks every plugin's shipped scripts with), else its first line that differs.
// - code: null when the served script has the source's tokens (acorn's), with a line break between the same neighbours,
//   so automatic semicolons fall alike; else the first difference, or why either doesn't tokenize.
// - tokens: the source's token count (0 when it doesn't tokenize).
// Exits 0 having compared every pair, whatever they found; 2 when it can't (a file missing).
const fs = require('fs');
const acorn = require('acorn');
const { strip } = require('../../../tools/check-served');

// Each token as text: its kind, its value, and whether a line break (in the gap or a comment in it) parts it from the
// token before.
function tokens(text) {
    const out = [];
    let end = 0;
    for (const t of acorn.tokenizer(text, { ecmaVersion: 'latest' })) {
        const broken = out.length > 0 && /[\n\r\u2028\u2029]/.test(text.slice(end, t.start));
        out.push(`${broken ? '\u21b5 ' : ''}${t.type.label} ${JSON.stringify(t.value === undefined ? null : t.value)}`);
        end = t.end;
    }
    return out;
}

// The served script's first line that isn't strip()'s, or null when the two are the same bytes.
function stripDiffers(source, served) {
    const expected = strip(source);
    if (expected === served) {
        return null;
    }
    const a = expected.split('\n'), b = served.split('\n');
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) {
        i++;
    }
    // Every character outside printable ASCII escaped, so white space that differs shows.
    const shown = l => (l === undefined ? 'nothing'
        : JSON.stringify(l).replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
    return `line ${i + 1} is ${shown(a[i])} from strip(), ${shown(b[i])} served`;
}

// The first token where the served script stops being the source's code, or null.
function codeDiffers(a, b) {
    const at = a.findIndex((t, i) => t !== b[i]);
    if (at === -1 && a.length === b.length) {
        return null;
    }
    const i = at === -1 ? Math.min(a.length, b.length) : at;
    return `differ at token ${i}: ${a[i]} | ${b[i]}`;
}

function compare(source, served) {
    let code, count = 0;
    try {
        const a = tokens(source);
        count = a.length;
        code = codeDiffers(a, tokens(served));
    } catch (e) {
        if (!(e instanceof SyntaxError)) {
            throw e;
        }
        code = `doesn't tokenize: ${e.message}`;
    }
    return { strip: stripDiffers(source, served), code, tokens: count };
}

const files = process.argv.slice(2);
if (files.length === 0 || files.length % 2 !== 0) {
    console.error('usage: node same-code.js <source.js> <served.js> [<source.js> <served.js> ...]');
    process.exit(2);
}
const results = [];
for (let i = 0; i < files.length; i += 2) {
    results.push(compare(fs.readFileSync(files[i], 'utf8'), fs.readFileSync(files[i + 1], 'utf8')));
}
console.log(JSON.stringify(results));
