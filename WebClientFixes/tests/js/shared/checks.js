// ================================================================ shared: what a page did, and cases
'use strict';

// Whether a page's Events.trigger is nowplaying-stop's guard: changed from jellyfin-web's own (jellyfinTrigger), and a
// failing playbackstop listener contained.
const stopGuarded = (events, jellyfinTrigger) => {
    const player = {};
    events.on(player, 'playbackstop', () => { throw new Error('a listener failed'); });
    try { events.trigger(player, 'playbackstop', [{ NextMediaType: 'Audio' }]); } catch (e) { return false; }
    return events.trigger !== jellyfinTrigger;
};
// The check results a page sent, as "<fix>:<result>".
const checks = posts => posts.filter(p => p.url === 'http://srv/WebClientFixes/Checked').map(p => p.body.Fix + ':' + p.body.Result);
// The fix reports a page sent, every request's in order: { Fix, Detail, Count } (one request a minute holds every fix's).
const reported = posts => posts.filter(p => /WebClientFixes\/AppliedAll$/.test(p.url)).flatMap(p => p.body);
// The same, joined, for a page or harness r (its posts): what most checks compare.
const checksOf = r => checks(r.posts).join();
// The mode a page runs a fix in: 'fix', 'watch', or undefined (off).
const modeOf = (w, fix) => w.__webClientFixes.modes[fix];
// What the page's nth log entry (any fix) said; undefined when there is none, so no check passes on a missing entry.
const logDetail = (w, n) => (w.__webClientFixes.log[n] || {}).detail;
// Whether fn throws.
const throws = fn => { try { fn(); return false; } catch (e) { return true; } };
// One scenario on several set-ups at once: rows of [check name, make's arguments, ok(run)]. play(run) acts on each run,
// then its row is checked, a failure showing detail(run) (the run's check results unless given). A row that throws
// fails as itself, and the others still run to the end before the block does.
const cases = (check, make, play, rows, detail = checksOf) => Promise.all(rows.map(async ([name, args, ok]) => {
    try {
        const r = await make(...args);
        await play(r);
        check(name, ok(r), detail(r));
    } catch (e) {
        check(name, false, 'threw: ' + ((e && e.stack) || e));
    }
}));
// How many times a fix stepped in on a page, and the style rules the script added to it.
const appliedCount = (w, fix) => w.__webClientFixes.applied[fix] || 0;
// What a fix said each time it stepped in on a page, oldest first.
const appliedDetails = (w, fix) => w.__webClientFixes.log.filter(l => l.fix === fix).map(l => l.detail);
const fixStyles = doc => [...doc.querySelectorAll('style[data-web-client-fixes]')].map(el => el.textContent);
// An element's style starting an animation, as a browser says it (jsdom runs none): what onShown hears.
const animationStart = (w, el, name) => {
    const e = new w.Event('animationstart', { bubbles: true });
    Object.defineProperty(e, 'animationName', { value: name });
    el.dispatchEvent(e);
};
// Sends an element the animationstart of each of the script's rules that animate it (onShown's), as it comes to show.
const animateShown = (w, el) => [...fixStyles(w.document).join('\n').matchAll(/^([^{}\n]+) \{ animation: ([\w-]+) 1ms; \}$/gm)]
    .filter(rule => el.matches(rule[1])).forEach(rule => animationStart(w, el, rule[2]));

module.exports = {
    stopGuarded, checks, reported, checksOf, modeOf, logDetail, throws, cases, appliedCount, appliedDetails, fixStyles,
    animationStart, animateShown
};
