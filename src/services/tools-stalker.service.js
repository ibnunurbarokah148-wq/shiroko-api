const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let customStalkerFetcher = null;

function setStalkerFetcherForTest(fn) {
    customStalkerFetcher = typeof fn === 'function' ? fn : null;
}

function getFetcher() {
    return customStalkerFetcher || fetch;
}

function makeError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

async function fetchHttp(url, options = {}, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await getFetcher()(url, {
            ...options,
            headers: { 'User-Agent': UA, ...(options.headers || {}) },
            signal: controller.signal
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { ok: res.ok, status: res.status, url: res.url || url, text, json };
    } finally {
        clearTimeout(timer);
    }
}

/* ==================== 1. GITHUB ==================== */
async function stalkGithub(username) {
    const clean = String(username || '').trim().replace(/^@/, '');
    if (!clean) throw makeError('Parameter username GitHub wajib diisi.', 400);

    const res = await fetchHttp(`https://api.github.com/users/${encodeURIComponent(clean)}`, {
        headers: {
            'User-Agent': 'Shiroko-Gateway/2.0',
            Accept: 'application/vnd.github+json'
        }
    });
    if (res.status === 404) throw makeError(`Akun GitHub "${clean}" tidak ditemukan.`, 404);
    if (!res.ok || !res.json?.login) throw new Error(res.json?.message || 'Gagal mengambil profil GitHub.');

    const u = res.json;
    return {
        platform: 'github',
        username: u.login,
        name: u.name || u.login,
        bio: u.bio || '-',
        company: u.company || '-',
        location: u.location || '-',
        blog: u.blog || '-',
        followers: u.followers ?? 0,
        following: u.following ?? 0,
        public_repos: u.public_repos ?? 0,
        public_gists: u.public_gists ?? 0,
        created_at: u.created_at ? String(u.created_at).slice(0, 10) : null,
        avatar_url: u.avatar_url || null,
        profile_url: u.html_url || `https://github.com/${encodeURIComponent(u.login)}`
    };
}

/* ==================== 2. NPM PACKAGE ==================== */
async function stalkNpm(pkgName) {
    const clean = String(pkgName || '').trim();
    if (!clean) throw makeError('Parameter q/pkg nama package NPM wajib diisi.', 400);

    const encoded = clean.startsWith('@')
        ? `@${encodeURIComponent(clean.slice(1)).replace('%2F', '/')}`
        : encodeURIComponent(clean);

    const [pkgRes, dlRes] = await Promise.all([
        fetchHttp(`https://registry.npmjs.org/${encoded}`),
        fetchHttp(`https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(clean)}`).catch(() => null)
    ]);

    if (pkgRes.status === 404) throw makeError(`Package NPM "${clean}" tidak ditemukan.`, 404);
    if (!pkgRes.ok || !pkgRes.json?.name) throw new Error('Gagal mengambil metadata package NPM.');

    const u = pkgRes.json;
    const latest = u['dist-tags']?.latest || '-';
    const ver = u.versions?.[latest] || {};
    const rawAuthor = ver.author || u.author;
    const author = typeof rawAuthor === 'object' ? (rawAuthor?.name || '-') : (rawAuthor || '-');
    const repoRaw = ver.repository?.url || u.repository?.url || null;

    return {
        platform: 'npm',
        name: u.name,
        description: ver.description || u.description || '-',
        latest_version: latest,
        license: ver.license || u.license || '-',
        author,
        homepage: ver.homepage || u.homepage || null,
        repository: repoRaw ? String(repoRaw).replace(/^git\+/, '').replace(/\.git$/, '') : null,
        weekly_downloads: dlRes?.json?.downloads ?? null,
        maintainers_count: Array.isArray(u.maintainers) ? u.maintainers.length : 0,
        modified_at: u.time?.modified ? String(u.time.modified).slice(0, 10) : null,
        npm_url: `https://www.npmjs.com/package/${clean}`
    };
}

/* ==================== 3. ROBLOX ==================== */
async function stalkRoblox(username) {
    const clean = String(username || '').trim().replace(/^@/, '');
    if (!clean) throw makeError('Parameter username Roblox wajib diisi.', 400);

    const searchRes = await fetchHttp('https://users.roblox.com/v1/usernames/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames: [clean], excludeBannedUsers: false })
    });
    const hit = searchRes.json?.data?.[0];
    if (!hit?.id) throw makeError(`Akun Roblox "${clean}" tidak ditemukan.`, 404);

    const [detailRes, friendsRes, followersRes] = await Promise.all([
        fetchHttp(`https://users.roblox.com/v1/users/${hit.id}`),
        fetchHttp(`https://friends.roblox.com/v1/users/${hit.id}/friends/count`).catch(() => ({ json: { count: 0 } })),
        fetchHttp(`https://friends.roblox.com/v1/users/${hit.id}/followers/count`).catch(() => ({ json: { count: 0 } }))
    ]);

    const d = detailRes.json || {};
    return {
        platform: 'roblox',
        id: hit.id,
        username: d.name || hit.name,
        display_name: d.displayName || hit.displayName,
        description: d.description || '-',
        created_at: d.created ? String(d.created).slice(0, 10) : null,
        is_banned: Boolean(d.isBanned),
        friends: friendsRes.json?.count ?? 0,
        followers: followersRes.json?.count ?? 0,
        profile_url: `https://www.roblox.com/users/${hit.id}/profile`
    };
}

/* ==================== 4. GENSHIN IMPACT ==================== */
async function stalkGenshin(uidRaw) {
    const clean = String(uidRaw || '').replace(/\D/g, '');
    if (clean.length < 9 || clean.length > 10) {
        throw makeError('UID Genshin Impact harus terdiri dari 9-10 digit.', 400);
    }

    const res = await fetchHttp(`https://enka.network/api/uid/${clean}/`, {
        headers: { 'User-Agent': 'Shiroko-Gateway/2.0' }
    }, 15000);
    if (res.status === 404) throw makeError(`UID Genshin ${clean} tidak ditemukan.`, 404);

    const p = res.json?.playerInfo;
    if (!res.ok || !p) {
        throw makeError(`UID Genshin ${clean} tidak ditemukan atau profil tidak publik.`, 404);
    }

    return {
        platform: 'genshin',
        uid: clean,
        nickname: p.nickname || '-',
        adventure_rank: p.level ?? null,
        world_level: p.worldLevel ?? null,
        signature: p.signature || '-',
        achievements: p.finishAchievementNum ?? 0,
        spiral_abyss: p.towerFloorIndex && p.towerLevelIndex
            ? `${p.towerFloorIndex}-${p.towerLevelIndex}`
            : '-',
        showcase_count: Array.isArray(p.showAvatarInfoList) ? p.showAvatarInfoList.length : 0
    };
}

/* ==================== 5. HONKAI STAR RAIL ==================== */
async function stalkHsr(uidRaw) {
    const clean = String(uidRaw || '').replace(/\D/g, '');
    if (clean.length < 9 || clean.length > 10) {
        throw makeError('UID Honkai: Star Rail harus terdiri dari 9-10 digit.', 400);
    }

    const res = await fetchHttp(`https://api.mihomo.me/sr_info_parsed/${clean}?lang=en`, {
        headers: { 'User-Agent': 'Shiroko-Gateway/2.0' }
    }, 15000);
    if (res.status === 404) throw makeError(`UID HSR ${clean} tidak ditemukan.`, 404);

    const p = res.json?.player;
    if (!res.ok || !p) throw makeError(`UID HSR ${clean} tidak ditemukan.`, 404);

    return {
        platform: 'hsr',
        uid: String(p.uid || clean),
        nickname: p.nickname || '-',
        trailblaze_level: p.level ?? null,
        equilibrium_level: p.world_level ?? null,
        signature: p.signature || '-',
        friends: p.friend_count ?? 0,
        achievements: p.space_info?.achievement_count ?? 0,
        avatar_url: p.avatar?.icon
            ? `https://raw.githubusercontent.com/Mar-7th/StarRailRes/master/${p.avatar.icon}`
            : null
    };
}

/* ==================== 6. STEAM ==================== */
async function stalkSteam(query) {
    const clean = String(query || '').trim();
    if (!clean) throw makeError('Parameter SteamID64 atau custom vanity URL wajib diisi.', 400);

    const isId64 = /^\d{17}$/.test(clean);
    const baseProfile = isId64
        ? `https://steamcommunity.com/profiles/${clean}`
        : `https://steamcommunity.com/id/${encodeURIComponent(clean)}`;

    const res = await fetchHttp(`${baseProfile}/?xml=1`);
    const xml = String(res.text || '');
    const pick = (tag) => {
        const m = xml.match(new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>|<${tag}>([^<]*)</${tag}>`));
        return m ? (m[1] || m[2] || '').trim() : '';
    };

    const steamId64 = pick('steamID64');
    const steamId = pick('steamID');
    if (!res.ok || (!steamId64 && !steamId)) {
        throw makeError(`Profil Steam "${clean}" tidak ditemukan.`, 404);
    }

    return {
        platform: 'steam',
        steam_id: steamId || clean,
        steam_id64: steamId64 || null,
        online_state: pick('onlineState') || '-',
        state_message: pick('stateMessage') || '-',
        location: pick('location') || '-',
        member_since: pick('memberSince') || '-',
        avatar_url: pick('avatarFull') || pick('avatarMedium') || null,
        profile_url: baseProfile
    };
}

/* ==================== 7. MOBILE LEGENDS ==================== */
async function stalkMlbb(idRaw, zoneRaw) {
    const cleanId = String(idRaw || '').replace(/\D/g, '');
    const cleanZone = String(zoneRaw || '').replace(/\D/g, '');
    if (!cleanId || !cleanZone) {
        throw makeError('Parameter id dan zone/server MLBB wajib diisi.', 400);
    }

    const res = await fetchHttp('https://order-sg.codashop.com/initPayment.action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0' },
        body: new URLSearchParams({
            'voucherPricePoint.id': '4150',
            'voucherPricePoint.price': '1579.0',
            'voucherPricePoint.variablePrice': '0',
            'user.userId': cleanId,
            'user.zoneId': cleanZone,
            voucherTypeName: 'MOBILE_LEGENDS',
            shopLang: 'id_ID'
        }).toString()
    });

    const nickname = res.json?.confirmationFields?.username;
    if (!res.ok || !nickname) {
        throw makeError(`Akun MLBB ${cleanId} (${cleanZone}) tidak ditemukan.`, 404);
    }

    return {
        game: 'mlbb',
        user_id: cleanId,
        zone_id: cleanZone,
        nickname: decodeURIComponent(nickname)
    };
}

/* ==================== 8. FREE FIRE ==================== */
async function stalkFf(idRaw) {
    const cleanId = String(idRaw || '').replace(/\D/g, '');
    if (!cleanId) throw makeError('Parameter UID Free Fire wajib diisi.', 400);

    const res = await fetchHttp('https://order-sg.codashop.com/initPayment.action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0' },
        body: new URLSearchParams({
            'voucherPricePoint.id': '8050',
            'voucherPricePoint.price': '1000.0',
            'voucherPricePoint.variablePrice': '0',
            'user.userId': cleanId,
            voucherTypeName: 'FREEFIRE',
            shopLang: 'id_ID'
        }).toString()
    });

    const nickname = res.json?.confirmationFields?.roles?.[0]?.role || res.json?.confirmationFields?.username;
    if (!res.ok || !nickname) {
        throw makeError(`UID Free Fire ${cleanId} tidak ditemukan.`, 404);
    }

    return {
        game: 'freefire',
        user_id: cleanId,
        nickname: decodeURIComponent(nickname)
    };
}

/* ==================== 9. MINECRAFT SERVER ==================== */
async function stalkMinecraft(hostRaw) {
    const clean = String(hostRaw || '').trim().replace(/^https?:\/\//i, '').split('/')[0];
    if (!clean) throw makeError('Parameter host server Minecraft wajib diisi.', 400);

    const res = await fetchHttp(`https://api.mcsrvstat.us/3/${encodeURIComponent(clean)}`);
    if (!res.ok || !res.json) {
        throw new Error(`Gagal mengecek status server Minecraft "${clean}".`);
    }

    const d = res.json;
    return {
        platform: 'minecraft',
        host: clean,
        online: Boolean(d.online),
        ip: d.ip || clean,
        port: d.port ?? 25565,
        version: d.version || '-',
        software: d.software || '-',
        players_online: d.players?.online ?? 0,
        players_max: d.players?.max ?? 0,
        motd: Array.isArray(d.motd?.clean) ? d.motd.clean.join(' | ') : (d.motd?.clean || '-')
    };
}

/* ==================== 10. INSTAGRAM ==================== */
async function stalkInstagram(username) {
    const clean = String(username || '').trim().replace(/^@/, '');
    if (!clean) throw makeError('Parameter username Instagram wajib diisi.', 400);

    const res = await fetchHttp(
        `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(clean)}`,
        {
            headers: {
                'User-Agent': 'Instagram 219.0.0.12.117 Android',
                'x-ig-app-id': '936619743392459'
            }
        }
    );

    const user = res.json?.data?.user;
    if (res.status === 404) throw makeError(`Akun Instagram "@${clean}" tidak ditemukan.`, 404);
    if (!res.ok || !user) throw new Error('Instagram sedang membatasi akses publik saat ini.');

    return {
        platform: 'instagram',
        username: user.username || clean,
        full_name: user.full_name || '-',
        bio: user.biography || '-',
        followers: user.edge_followed_by?.count ?? 0,
        following: user.edge_follow?.count ?? 0,
        posts: user.edge_owner_to_timeline_media?.count ?? 0,
        is_private: Boolean(user.is_private),
        is_verified: Boolean(user.is_verified),
        avatar_url: user.profile_pic_url_hd || user.profile_pic_url || null
    };
}

/* ==================== 11. TIKTOK ==================== */
async function stalkTiktok(username) {
    const clean = String(username || '').trim().replace(/^@/, '');
    if (!clean) throw makeError('Parameter username TikTok wajib diisi.', 400);

    // 1. TikWM public user info
    try {
        const res = await fetchHttp(`https://www.tikwm.com/api/user/info?unique_id=${encodeURIComponent(clean)}`, {}, 10000);
        const user = res.json?.data?.user;
        const stats = res.json?.data?.stats;
        if (res.ok && user) {
            return {
                platform: 'tiktok',
                username: user.uniqueId || clean,
                nickname: user.nickname || '-',
                bio: user.signature || '-',
                verified: Boolean(user.verified),
                followers: stats?.followerCount ?? 0,
                following: stats?.followingCount ?? 0,
                likes: stats?.heartCount ?? 0,
                videos: stats?.videoCount ?? 0,
                avatar_url: user.avatarLarger || user.avatarMedium || null
            };
        }
    } catch {}

    // 2. Fallback: Izuka API
    try {
        const res = await fetchHttp(`https://my.izuka-api.xyz/api/stalk/tiktok?username=${encodeURIComponent(clean)}`);
        const r = res.json?.result;
        if (res.ok && res.json?.status && r && (r.username || r.nickname)) {
            return {
                platform: 'tiktok',
                username: r.username || clean,
                nickname: r.nickname || '-',
                bio: r.signature || '-',
                verified: Boolean(r.verified),
                followers: r.stats?.followers ?? 0,
                following: r.stats?.following ?? 0,
                likes: r.stats?.hearts ?? 0,
                videos: r.stats?.videos ?? 0,
                avatar_url: r.avatar?.larger || r.avatar?.medium || r.avatar?.thumb || null
            };
        }
    } catch {}

    // 3. Fallback: Nexray API
    const res3 = await fetchHttp(`https://api.nexray.eu.cc/stalker/tiktok?username=${encodeURIComponent(clean)}`);
    const r3 = res3.json?.result;
    if (res3.ok && res3.json?.status && r3 && (r3.username || r3.name)) {
        return {
            platform: 'tiktok',
            username: r3.username || clean,
            nickname: r3.name || '-',
            bio: r3.bio || '-',
            verified: String(r3.verified || '').toLowerCase() === 'verified' || r3.verified === true,
            followers: r3.stats?.raw_followers ?? r3.stats?.followers ?? 0,
            following: r3.stats?.raw_following ?? r3.stats?.following ?? 0,
            likes: r3.stats?.raw_likes ?? r3.stats?.likes ?? 0,
            videos: r3.stats?.raw_videos ?? r3.stats?.videos ?? 0,
            avatar_url: r3.avatar || null
        };
    }

    throw makeError(`Akun TikTok "@${clean}" tidak ditemukan.`, 404);
}

/* ==================== 12. CHESS.COM ==================== */
async function stalkChess(usernameRaw) {
    const clean = String(usernameRaw || '').trim().replace(/^@/, '').toLowerCase();
    if (!clean) throw makeError('Parameter username Chess.com wajib diisi.', 400);

    const [profileRes, statsRes] = await Promise.all([
        fetchHttp(`https://api.chess.com/pub/player/${encodeURIComponent(clean)}`, {
            headers: { 'User-Agent': 'Shiroko-Gateway/2.0' }
        }),
        fetchHttp(`https://api.chess.com/pub/player/${encodeURIComponent(clean)}/stats`, {
            headers: { 'User-Agent': 'Shiroko-Gateway/2.0' }
        }).catch(() => null)
    ]);

    if (profileRes.status === 404 || !profileRes.ok || !profileRes.json?.username) {
        throw makeError(`Player Chess.com "${clean}" tidak ditemukan.`, 404);
    }

    const p = profileRes.json;
    const s = statsRes?.ok && statsRes.json ? statsRes.json : {};
    const pickMode = (key) => {
        const m = s[key];
        if (!m) return null;
        return {
            rating: m.last?.rating ?? null,
            best_rating: m.best?.rating ?? null,
            record: m.record ? { win: m.record.win ?? 0, loss: m.record.loss ?? 0, draw: m.record.draw ?? 0 } : null
        };
    };

    return {
        platform: 'chess',
        username: p.username,
        name: p.name || p.username,
        title: p.title || null,
        status: p.status || null,
        league: p.league || null,
        followers: p.followers ?? 0,
        country: p.country ? String(p.country).split('/').pop() : null,
        joined: p.joined ? new Date(p.joined * 1000).toISOString().slice(0, 10) : null,
        last_online: p.last_online ? new Date(p.last_online * 1000).toISOString() : null,
        avatar_url: p.avatar || null,
        profile_url: p.url || `https://www.chess.com/member/${encodeURIComponent(p.username)}`,
        ratings: {
            rapid: pickMode('chess_rapid'),
            blitz: pickMode('chess_blitz'),
            bullet: pickMode('chess_bullet'),
            daily: pickMode('chess_daily')
        }
    };
}

/* ==================== UNIFIED DISPATCHER ==================== */
const PLATFORM_ALIASES = {
    gh: 'github',
    github: 'github',
    npm: 'npm',
    npmjs: 'npm',
    roblox: 'roblox',
    genshin: 'genshin',
    'genshin-impact': 'genshin',
    hsr: 'hsr',
    starrail: 'hsr',
    steam: 'steam',
    ml: 'mlbb',
    mlbb: 'mlbb',
    ff: 'ff',
    freefire: 'ff',
    mc: 'minecraft',
    minecraft: 'minecraft',
    ig: 'instagram',
    instagram: 'instagram',
    tt: 'tiktok',
    tiktok: 'tiktok',
    chess: 'chess',
    chesscom: 'chess'
};

async function stalkByPlatform(platformRaw, params = {}) {
    const key = PLATFORM_ALIASES[String(platformRaw || '').trim().toLowerCase()];
    if (!key) {
        throw makeError(
            `Platform stalk "${platformRaw}" tidak didukung (gunakan: github, npm, roblox, genshin, hsr, steam, mlbb, ff, minecraft, instagram, tiktok, chess).`,
            400
        );
    }

    const mainTarget = params.q || params.username || params.uid || params.id || params.host || params.pkg || '';

    switch (key) {
        case 'github':
            return stalkGithub(params.username || params.q);
        case 'npm':
            return stalkNpm(params.pkg || params.q || params.username);
        case 'roblox':
            return stalkRoblox(params.username || params.q);
        case 'genshin':
            return stalkGenshin(params.uid || params.id || params.q);
        case 'hsr':
            return stalkHsr(params.uid || params.id || params.q);
        case 'steam':
            return stalkSteam(mainTarget);
        case 'mlbb':
            return stalkMlbb(params.id || params.uid || params.q, params.zone || params.server);
        case 'ff':
            return stalkFf(params.id || params.uid || params.q);
        case 'minecraft':
            return stalkMinecraft(params.host || params.q || params.id);
        case 'instagram':
            return stalkInstagram(params.username || params.q);
        case 'tiktok':
            return stalkTiktok(params.username || params.q);
        case 'chess':
            return stalkChess(params.username || params.q);
        default:
            throw makeError(`Platform "${platformRaw}" tidak didukung.`, 400);
    }
}

module.exports = {
    setStalkerFetcherForTest,
    stalkGithub,
    stalkNpm,
    stalkRoblox,
    stalkGenshin,
    stalkHsr,
    stalkSteam,
    stalkMlbb,
    stalkFf,
    stalkMinecraft,
    stalkInstagram,
    stalkTiktok,
    stalkChess,
    stalkByPlatform
};
