'use strict';
// Whether two scripts are the same code: the same tokens (acorn's), with a line break between the same neighbours, so
// automatic semicolons fall alike. The C# suite runs it on sci.js and the script devices get (PageScript.StripComments).
//   node ServerControlInterface/tests/js/same-code.js <source.js> <served.js>
// Prints "same: <n> tokens" and exits 0, or prints the first difference and exits 1.
const fs = require('fs');
const acorn = require('acorn');

// Each token as text: its kind, its value, and whether a line break (in the gap or a comment in it) parts it from the
// token before.
function tokens(file) {
    const text = fs.readFileSync(file, 'utf8');
    const out = [];
    let end = 0;
    for (const t of acorn.tokenizer(text, { ecmaVersion: 'latest' })) {
        const broken = out.length > 0 && /[\n\r\u2028\u2029]/.test(text.slice(end, t.start));
        out.push(`${broken ? '\u21b5 ' : ''}${t.type.label} ${JSON.stringify(t.value === undefined ? null : t.value)}`);
        end = t.end;
    }
    return out;
}

const [a, b] = process.argv.slice(2).map(tokens);
const at = a.findIndex((t, i) => t !== b[i]);
if (at === -1 && a.length === b.length) {
    console.log(`same: ${a.length} tokens`);
} else {
    const i = at === -1 ? Math.min(a.length, b.length) : at;
    console.log(`differ at token ${i}: ${a[i]} | ${b[i]}`);
    process.exitCode = 1;
}
