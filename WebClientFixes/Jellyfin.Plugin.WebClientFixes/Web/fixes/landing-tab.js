// ================================================================== fix: landing-tab: jellyfin-web #8814, jellyfin #18159
//
// Every web client, in the modern layout: the "Default screen" chosen for a library (Settings, Home) counts only on
// the device it was chosen on. userSettings.set saves it on the server and on the device (userSettings.js v12.4
// 107-121), and the Home settings show the server's, but the modern layout reads the device's own copy only
// (libraries/utils/path.ts 26: get('landing-' + libraryId, false)), so any other device opens the library on Jellyfin's
// own first tab, or on the one it was told before. The legacy layout reads the server's (musicrecommended.js 196).
// Closed as not planned.
// Here, as the server answers with the user's settings (setUserInfo, at sign-in and page load, before a library shows),
// the default screens in them are copied to the device, where the modern layout reads them. Taken from the answer as it
// comes, never from jellyfin-web's cache of it: that is kept a minute and across reloads, and would put back the screen
// from before a change just made here.
// Not checked: a Jellyfin that reads the server's own changes nothing this could see.
var USER_SETTINGS_URL = /\/DisplayPreferences\/usersettings\?(?:.*&)?userId=([0-9a-f-]+)/i;

// The default screens in the server's answer, copied to the device (appSettings.js 6-12: <user id>-landing-<library>).
function copyLandings(userId, prefs) {
    var copied = 0;
    Object.keys(prefs || {}).forEach(function (name) {
        var key = userId + '-' + name, value = prefs[name];
        if (/^landing-/.test(name) && typeof value === 'string' && window.localStorage.getItem(key) !== value) {
            window.localStorage.setItem(key, value);
            copied++;
        }
    });
    if (copied) {
        applied('landing-tab', 'took ' + copied + ' libraries\' default screens from the server');
    }
}

FIXES['landing-tab'] = function () {
    onXhrOpen(function (xhr, method, url) {
        var user = method === 'GET' && USER_SETTINGS_URL.exec(url);
        xhr.__wcfLandings = user ? user[1] : null;
        if (user && !xhr.__wcfLandingsHeard) {
            xhr.__wcfLandingsHeard = true;
            xhr.addEventListener('load', function () { // before the SDK's own handler (axios settles on loadend)
                if (xhr.__wcfLandings && xhr.status === 200) {
                    attempt('the libraries\' default screens', function () {
                        copyLandings(xhr.__wcfLandings, JSON.parse(xhr.responseText).CustomPrefs);
                    }, []);
                }
            });
        }
    });
};
