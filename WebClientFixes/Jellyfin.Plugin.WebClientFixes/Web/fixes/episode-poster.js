// ================================================================== fix: episode-poster: jellyfin-web #8784
//
// Every web client on 12.x: an episode without a picture of its own, on a wide card (Next Up, Continue Watching, the
// Next Up list, a show's page, Favorites), shows a grey icon although its show has a poster. getCardImageUrl
// (cardbuilder/utils/url.ts v12.4 38, 95, 112) passes over the show's and the season's poster for an episode on a
// wide card, for a thumb or a backdrop to be picked further down (since jellyfin-web #8181), and picks nothing where
// there is none, or where the user's setting to show episodes' own pictures in Next Up leaves the show's out
// (inheritThumb, 134-145). Seen live on 12.4 with no plugin.
// Here such a card gets a picture from its show: its thumb, else a backdrop, else its poster, else the season's. The
// card says only which episode it shows, so the server is asked for the episodes, one request for the cards that came
// to show together. The picture goes on the icon itself, laid over the card's picture area: it fills it with its
// edges cut off, as every card's picture does, and goes with the icon when Jellyfin draws the card anew (React's
// cards too, whose icon shows for a moment before their picture: those have gone by the server's answer).
// Checking: an icon where the show has a picture is the bug; a wide episode card that shows another item's poster is
// a clean pass (Jellyfin falling back to it). An episode whose show has no picture either tells nothing.
// Watching (off): the icons stay until the bug is seen, which needs the same request.
var EPISODE_BARE = 'wcf-episode-bare', EPISODE_DRAWN = 'wcf-episode-drawn';
var bareIcons = null; // the icons that came to show ({ icon, id: its episode }), until they are looked up together

function episodeOf(card) {
    return idOf(card.getAttribute('data-id'));
}

function bareEpisode(icon) {
    if (!bareIcons) {
        bareIcons = [];
        setTimeout(function () {
            var icons = bareIcons;
            bareIcons = null;
            for (var i = 0; i < icons.length; i += 50) { // an address of a length any server takes
                askEpisodes(icons.slice(i, i + 50));
            }
        }, 0);
    }
    bareIcons.push({ icon: icon, id: episodeOf(icon.closest('.card')) });
}

function askEpisodes(icons) {
    var api = window.ApiClient, ids = {};
    icons.forEach(function (bare) {
        ids[bare.id] = true;
    });
    ignoreFailure(api.getItems(api.getCurrentUserId(), { Ids: Object.keys(ids).join() }).then(function (result) {
        attempt('episodes without a picture', fillEpisodes, [api, icons, result.Items]);
    }));
}

// The picture of an episode's show for a wide card, as getScaledImageUrl takes it, with its item's id: null for none.
function showPicture(item) {
    var backdrops = item.ParentBackdropImageTags || [];
    var found = [
        [item.SeriesId, 'Thumb', item.SeriesThumbImageTag],
        [item.ParentThumbItemId, 'Thumb', item.ParentThumbImageTag],
        [item.ParentBackdropItemId, 'Backdrop', backdrops[0]],
        [item.SeriesId, 'Primary', item.SeriesPrimaryImageTag],
        [item.ParentPrimaryImageItemId, 'Primary', item.ParentPrimaryImageTag]
    ].filter(function (p) { return p[0] && p[2]; })[0];
    return found ? { id: found[0], type: found[1], tag: found[2] } : null;
}

function fillEpisodes(api, icons, items) {
    var pictures = {}, wanted = [];
    items.forEach(function (item) {
        pictures[idOf(item.Id)] = showPicture(item);
    });
    icons.forEach(function (bare) {
        if (pictures[bare.id] && document.documentElement.contains(bare.icon)) {
            wanted.push([bare.icon, pictures[bare.id]]);
        }
    });
    var what = wanted.length + (wanted.length === 1 ? ' episode' : ' episodes');
    if (!wanted.length || !bug('episode-poster', what + ' without a picture drawn as an icon, though the show has one')) {
        return;
    }
    wanted.forEach(function (w) {
        fillEpisode(api, w[0], w[1]);
    });
    applied('episode-poster', 'showed the show\'s picture on ' + what + ' without one');
}

// The picture on the icon once it has loaded. One that fails is asked for once more, a second later: Jellyfin 12.4
// answers with an empty picture, now and then, where two devices ask for the same one while it is first made (seen live:
// 13 of 240). One that fails again leaves the icon as it was.
function fillEpisode(api, icon, picture) {
    var img = new Image(), again = false;
    var url = api.getScaledImageUrl(picture.id, { type: picture.type, tag: picture.tag, maxWidth: icon.parentNode.offsetWidth });
    img.onload = function () {
        icon.style.backgroundImage = 'url("' + img.src + '")';
        icon.classList.add('wcf-episode-picture');
    };
    img.onerror = function () {
        if (!again) {
            again = true;
            setTimeout(function () { img.src = url + '&again=1'; }, 1000); // not the empty one from the browser's cache
        }
    };
    img.src = url;
}

// Checking: a wide episode card came to show with a picture. Jellyfin's fallback is a poster that isn't the episode's.
function drawnEpisode(padder) {
    var card = padder.closest('.card'), image = card.querySelector('.cardImageContainer');
    var url = image ? image.getAttribute('data-src') || image.style.backgroundImage : '';
    var shown = /\/Items\/([^/]+)\/Images\/Primary/i.exec(url);
    if (shown && idOf(shown[1]) !== episodeOf(card)) {
        evidence('episode-poster', 'clean', 'Jellyfin showed the show\'s poster on an episode without a picture');
    }
}

FIXES['episode-poster'] = function () {
    var wide = '.card[class*="ackdropCard"][data-type="Episode"] '; // backdropCard, overflowBackdropCard
    addStyle(wide + '.cardImageContainer > .cardImageIcon { animation: ' + EPISODE_BARE + ' 1ms; }\n' +
        '.cardImageIcon.wcf-episode-picture { position: absolute; top: 0; left: 0; width: 100%; height: 100%; border-radius: inherit; ' +
        'background: center / cover no-repeat; color: transparent !important; }');
    onShown(EPISODE_BARE, bareEpisode);
    if (checking('episode-poster')) {
        addStyle(wide + '.cardPadder { animation: ' + EPISODE_DRAWN + ' 1ms; }');
        onShown(EPISODE_DRAWN, drawnEpisode);
    }
};
