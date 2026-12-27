// The look the plugin's pages share: Jellyfin's own, from one block of styles that is the same in every page. A page is
// one file that Jellyfin serves by itself, so the block is written in each, and this suite keeps the copies alike.
// Run: node pages-look.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const { checks } = require('../../../tools/checks');

const { check, run } = checks();
const project = path.join(__dirname, '../../Jellyfin.Plugin.ServerControlInterface');
const OWN = '/* This page\'s own. */';

// A page's name, its shared styles with the page's id as `#Page`, and the HTML and script after its styles.
function read(file) {
    const html = fs.readFileSync(path.join(project, 'Configuration', file), 'utf8');
    const id = html.match(/<div id="(\w+)" data-role="page"/)[1];
    const styles = html.split('<style>')[1].split('</style>')[0];
    return { file, shared: styles.split(OWN)[0].split('#' + id + ' ').join('#Page '), parts: styles.split(OWN).length, rest: html.split('</style>')[1] };
}

// The first line where the two differ, or ''.
function differs(a, b) {
    const x = a.split('\n'), y = b.split('\n');
    const i = x.findIndex((line, n) => line !== y[n]);
    return i < 0 ? (x.length === y.length ? '' : 'line ' + x.length) : 'line ' + i + ': ' + x[i].trim() + ' / ' + (y[i] || '').trim();
}

run(async () => {
    const pages = fs.readdirSync(path.join(project, 'Configuration')).filter(f => f.endsWith('Page.html')).map(read);
    check('the plugin\'s six pages', pages.length === 6, pages.map(p => p.file).join());
    for (const page of pages) {
        check(page.file + ': the shared styles, then its own', page.parts === 2);
        check(page.file + ': the shared styles as in ' + pages[0].file, differs(pages[0].shared, page.shared) === '', differs(pages[0].shared, page.shared));
        check(page.file + ': its parts in Jellyfin\'s panels', /class="[^"]*\bpaperList sciPanel\b/.test(page.rest));
        const titles = page.rest.match(/<h2 [^>]*>/g) || [];
        check(page.file + ': one title, in the head row every page has', titles.length === 1 && /<div class="sectionTitleContainer flex align-items-center sciHead">\s*<h2 class="sectionTitle">/.test(page.rest));
    }
    // The page script's styles aren't scoped: they reach the dashboard's pages too, and one that lays out a class of a
    // page's moves its parts.
    const script = fs.readFileSync(path.join(project, 'Web/sci.js'), 'utf8');
    const both = ['sciGroup', 'sciPanel', 'sciIntro', 'sciRowButtons', 'sciVerdict', 'sciFindings', 'sciIcon', 'sciBar', 'sciTwo', 'sciTile', 'sciTable', 'sciFacts']
        .filter(name => new RegExp('\\.' + name + '\\b').test(script));
    check('the names of the shared styles aren\'t ones the page script styles for the whole document', both.length === 0, both.join());
});
