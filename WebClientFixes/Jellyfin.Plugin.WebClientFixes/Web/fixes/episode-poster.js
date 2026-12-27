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
// Checking: one rule: on the home screen, an icon that gets a picture here is the bug where the newest answer for
// its episode in Jellyfin's query cache (Next Up's or Continue Watching's, which the home rows are drawn from)
// names the show's or season's poster. Anything else tells nothing, though the picture is filled in: the show may
// have got it since, or the user's setting leaves its wide pictures out. A wide episode card that shows another
// item's poster is a clean pass (Jellyfin falling back to it).
// Watching (off): the icons stay until the bug is seen.
var EPISODE_BARE = 'wcf-episode-bare', EPISODE_DRAWN = 'wcf-episode-drawn';
var bareIcons = null; // the icons that came to show ({ icon, id: its episode }), until they are looked up together
var episodeQueries = null; // jellyfin-web's query cache

function episodeOf(card) {
    return idOf(card.getAttribute('data-id'));
}

function stillBare(bare) {
    return bare.icon.isConnected;
}

function bareEpisode(icon) {
    if (!bareIcons) {
        bareIcons = [];
        setTimeout(function () {
            var icons = bareIcons.filter(stillBare);
            bareIcons = null;
            for (var i = 0; i < icons.length; i += 50) { // an address of a length any server takes
                askEpisodes(icons.slice(i, i + 50));
            }
        }, 0);
    }
    bareIcons.push({ icon: icon, id: episodeOf(icon.closest('.card')) });
}

// The server leaves an episode's other versions out of a list asked for by id, though Continue Watching shows the one
// played (BaseItemRepository.TranslateQuery.cs v12.4 798-811): what the list lacks is asked for by itself.
function askEpisodes(icons) {
    var api = window.ApiClient, user = signedInUser(), missing = {}; // the episodes with no answer yet, by id
    var answered = function (items) {
        items.forEach(function (item) {
            delete missing[idOf(item.Id)];
        });
        attempt('episodes without a picture', fillEpisodes, [api, icons, items]);
    };
    icons.forEach(function (bare) {
        missing[bare.id] = true;
    });
    ignoreFailure(api.getItems(user, { Ids: Object.keys(missing).join(), EnableUserData: false }).then(function (result) {
        answered(result.Items);
        Object.keys(missing).forEach(function (id) {
            ignoreFailure(api.getItem(user, id).then(function (item) { answered([item]); }));
        });
    }));
}

// The picture of an episode's show for a wide card, as getScaledImageUrl takes it, with its item's id: null for none, or
// where the episode has a picture itself (an icon for a moment, or for another reason).
function showPicture(item) {
    if (item.ImageTags && item.ImageTags.Primary) {
        return null;
    }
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
    var pictures = {};
    items.forEach(function (item) {
        pictures[idOf(item.Id)] = showPicture(item);
    });
    var wanted = icons.filter(function (bare) {
        return pictures[bare.id] && stillBare(bare);
    });
    if (wanted.some(posterPassedOver)) {
        bug('episode-poster', 'an episode without a picture drawn as an icon, though its show has a poster');
    }
    if (!wanted.length || !repairing('episode-poster')) {
        return;
    }
    wanted.forEach(function (bare) {
        fillEpisode(api, bare.icon, pictures[bare.id]);
    });
    applied('episode-poster', 'showed the show\'s picture on ' + wanted.length + (wanted.length === 1 ? ' episode' : ' episodes') + ' without one');
}

// The checks' rule: a home row's icon whose episode had a poster in the newest answer Jellyfin has cached for it.
function posterPassedOver(bare) {
    if (!episodeQueries || !bare.icon.closest('.homeSectionsContainer')) {
        return false;
    }
    var at = 0, named = false;
    userQueries(episodeQueries, signedInUser(), function (key) {
        return key[2] === 'NextUp' || key[2] === 'ResumeItems';
    }).forEach(function (q) {
        ((q.state.data && q.state.data.Items) || []).forEach(function (item) {
            if (idOf(item.Id) === bare.id && q.state.dataUpdatedAt > at) {
                at = q.state.dataUpdatedAt;
                named = !!(item.SeriesPrimaryImageTag || item.ParentPrimaryImageTag);
            }
        });
    });
    return named;
}

// The picture on the icon once it has loaded. One that fails is asked for once more, a second later: Jellyfin 12.4
// answers with an empty picture, now and then, where two devices ask for the same one while it is first made (seen live:
// 13 of 240). One that fails again leaves the icon as it was.
function fillEpisode(api, icon, picture) {
    var img = new Image();
    var url = api.getScaledImageUrl(picture.id, { type: picture.type, tag: picture.tag, maxWidth: icon.parentNode.offsetWidth || 500 }); // 0: its page is hidden by now
    img.onload = function () {
        icon.style.backgroundImage = 'url("' + img.src + '")';
        icon.classList.add('wcf-episode-picture');
    };
    img.onerror = function () {
        img.onerror = noop;
        setTimeout(function () { img.src = url + '&again=1'; }, 1000); // not the empty one from the browser's cache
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
    // backdropCard, overflowBackdropCard; not a scene's card on an episode's page (chaptercardbuilder.js). An icon that
    // has its picture is left out: a page shown again starts its animations again.
    var wide = '.card[class*="ackdropCard"][data-type="Episode"]:not(.chapterCard) ';
    addStyle(wide + '.cardImageContainer > .cardImageIcon:not(.wcf-episode-picture) { animation: ' + EPISODE_BARE + ' 1ms; }\n' +
        '.cardImageIcon.wcf-episode-picture { position: absolute; top: 0; left: 0; width: 100%; height: 100%; border-radius: inherit; ' +
        'background: center / cover no-repeat; color: transparent !important; }');
    onShown(EPISODE_BARE, bareEpisode);
    if (!fixing('episode-poster')) {
        withQueryClient(function (client) {
            episodeQueries = client;
        });
    }
    if (checking('episode-poster')) {
        addStyle(wide + '.cardPadder { animation: ' + EPISODE_DRAWN + ' 1ms; }');
        onShown(EPISODE_DRAWN, drawnEpisode);
    }
};
