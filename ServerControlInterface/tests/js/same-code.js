'use strict';
// Whether a script as PageScript.StripComments serves it is what tools/check-served.js expects: the C# suite runs it on
// sci.js and on edge cases.
//   node ServerControlInterface/tests/js/same-code.js <source.js> <served.js> [<source.js> <served.js> ...]
// Prints a JSON array, one entry for each pair: { strip, code }.
// - strip: null when the served script is what tools/check-served.js's strip() makes of the source, byte for byte (the
//   rule build.sh checks every plugin's shipped scripts with), else its first line that differs, counted in the
//   stripped text.
// - code: null when the served script has the source's tokens (acorn's, compared by their text), with a line break
//   before each where the source has one, so automatic semicolons fall alike (check-served.js's sameCode()); else the
//   first difference, or why either doesn't tokenize.
// Exits 0 having compared every pair, whatever they found; non-zero when it can't (a file missing, a bad call).
const fs = require('fs');
// The checks build.sh runs on every plugin's scripts, so this suite's are theirs.
const { strip, read, sameCode } = require('../../../tools/check-served');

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
    return `line ${i + 1} of the stripped text is ${shown(a[i])} from strip(), ${shown(b[i])} served`;
}

// The script's tokens, or why it doesn't tokenize.
function tokensOf(which, text) {
    try {
        return { tokens: read(text).tokens };
    } catch (e) {
        if (!(e instanceof SyntaxError)) {
            throw e;
        }
        return { error: `${which}, it doesn't tokenize: ${e.message}` };
    }
}

// The source as StripComments got it: a byte order mark the plugin's StreamReader drops is already gone.
function compare(source, served) {
    const a = tokensOf('the source', source), b = tokensOf('served', served);
    const failed = a.error || b.error;
    const differs = failed ? null : sameCode(a.tokens, b.tokens);
    return { strip: stripDiffers(source, served), code: failed || (differs && differs.text) };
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
