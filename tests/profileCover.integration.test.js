// اختبار تكامل غلاف الملف وأرقامه: الجاهز، المجهول، الصورة لهلا+ وحده، الإسقاط عند انتهاء الاشتراك، الأرقام
// node --test tests/profileCover.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27097;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-'));
let mongod, server, base;

const auth = require('../middleware/auth');
auth.protect = async (req, res, next) => {
    const User = require('../models/User');
    req.user = await User.findById(req.headers['x-test-user']);
    if (!req.user) return res.status(401).json({ success: false });
    next();
};
const mongoose = require('mongoose');
const express = require('express');

function call(method, url, { user, json } = {}) {
    return new Promise((resolve, reject) => {
        const headers = { 'x-test-user': String(user) };
        const body = json ? Buffer.from(JSON.stringify(json)) : null;
        if (body) { headers['content-type'] = 'application/json'; headers['content-length'] = body.length; }
        const req = http.request(base + url, { method, headers }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('غلاف الملف وأرقامه', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/covertest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    try {
        const User = require('../models/User');
        const mk = (name, extra = {}) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date(), ...extra }).then(r => r.insertedId);
        const me = await mk('me');
        const other = await mk('other');
        const third = await mk('third');
        const app = express();
        app.use(express.json());
        app.use('/api/mobile', require('../routes/mobile/profileCover'));
        app.use('/api/mobile', require('../routes/mobile/profileSong'));
        app.use('/api/mobile', require('../routes/mobile/privacy'));
        app.use('/api/mobile', require('../routes/mobile/users'));
        server = app.listen(0);
        base = `http://127.0.0.1:${server.address().port}/api/mobile`;

        // البداية بلا غلاف
        assert.equal((await call('GET', '/profile-cover', { user: me })).body.data.cover, null);
        const bad = await call('PUT', '/profile-cover', { user: me, json: { preset: 'nope' } });
        assert.equal(bad.status, 400);
        assert.equal(bad.body.code, 'COVER_INVALID');

        // الجاهز مجاني ويظهر للآخرين
        assert.equal((await call('PUT', '/profile-cover', { user: me, json: { preset: 'starryNight' } })).status, 200);
        let prof = await call('GET', `/users/${me}/profile`, { user: other });
        const pd = prof.body.data.user ?? prof.body.data;
        assert.deepEqual(pd.profileCover, { preset: 'starryNight' });

        // الصورة: غير المشترك 403 (بلا ملف ← 400 قبل الفحص، فنضع صورة محفوظة مباشرة لاختبار الإسقاط)
        await User.updateOne({ _id: other }, { $set: { isPremium: true, premiumExpiresAt: new Date(Date.now() + 86400e3), profileCover: { preset: 'ocean', photo: '/uploads/profile-images/cover-x.webp' } } });
        prof = await call('GET', `/users/${other}/profile`, { user: me });
        const od = prof.body.data.user ?? prof.body.data;
        assert.ok(od.profileCover.photo.endsWith('/uploads/profile-images/cover-x.webp'), 'صورة المشترك ظاهرة');
        assert.equal(od.profileCover.preset, 'ocean');
        // انتهى الاشتراك ← الجاهز وحده، والصورة محفوظة
        await User.updateOne({ _id: other }, { $set: { premiumExpiresAt: new Date(Date.now() - 1000) } });
        prof = await call('GET', `/users/${other}/profile`, { user: me });
        assert.deepEqual((prof.body.data.user ?? prof.body.data).profileCover, { preset: 'ocean' });
        assert.ok((await call('GET', '/profile-cover', { user: other })).body.data.saved.photo, 'محفوظة');

        // الجاهز يحلّ محلّ الصورة، والحذف يمسح الكل
        await call('PUT', '/profile-cover', { user: other, json: { preset: 'hearts' } });
        assert.equal((await User.findById(other).lean()).profileCover.photo, undefined);
        assert.equal((await call('DELETE', '/profile-cover', { user: other })).status, 200);
        assert.equal((await User.findById(other).lean()).profileCover, undefined);

        // الأرقام: إعجابان (أحدهما سوبر) وتخطٍّ لا يُعدّ، وصديق مقبول وطلب معلّق لا يُعدّ
        const Swipe = require('../models/Swipe');
        const Friendship = require('../models/Friendship');
        await Swipe.collection.insertMany([
            { swiper: other, swiped: third, type: 'like' },
            { swiper: me, swiped: third, type: 'superlike' },
            { swiper: mongoose.Types.ObjectId.createFromTime(1), swiped: third, type: 'dislike' }
        ]);
        await Friendship.collection.insertMany([
            { requester: third, recipient: me, status: 'accepted' },
            { requester: other, recipient: third, status: 'pending' }
        ]);
        prof = await call('GET', `/users/${third}/profile`, { user: me });
        assert.deepEqual((prof.body.data.user ?? prof.body.data).profileStats, { friends: 1, likes: 2 });

        // 📊 إخفاء الأرقام: يختفي عن الآخرين ويبقى لصاحبه
        assert.equal((await call('PATCH', '/privacy/profile-stats', { user: third, json: { showProfileStats: 'x' } })).status, 400);
        assert.equal((await call('PATCH', '/privacy/profile-stats', { user: third, json: { showProfileStats: false } })).status, 200);
        assert.equal((await call('GET', '/privacy/settings', { user: third })).body.data.showProfileStats, false);
        prof = await call('GET', `/users/${third}/profile`, { user: me });
        assert.equal((prof.body.data.user ?? prof.body.data).profileStats, null, 'مخفية عن الآخرين');
        prof = await call('GET', `/users/${third}/profile`, { user: third });
        assert.deepEqual((prof.body.data.user ?? prof.body.data).profileStats, { friends: 1, likes: 2 }, 'صاحبه يراها');

        // ✨ الغلاف المتحرّك لهلا+ وحده
        const anim = await call('PUT', '/profile-cover', { user: me, json: { preset: 'starryNight', animated: true } });
        assert.equal(anim.status, 403);
        const premium = { isPremium: true, premiumExpiresAt: new Date(Date.now() + 86400e3) };
        await User.updateOne({ _id: me }, { $set: premium });
        assert.equal((await call('PUT', '/profile-cover', { user: me, json: { preset: 'starryNight', animated: true } })).status, 200);
        prof = await call('GET', `/users/${me}/profile`, { user: other });
        assert.deepEqual((prof.body.data.user ?? prof.body.data).profileCover, { preset: 'starryNight', animated: true });

        // 🎵 أغنية الملف — iTunes مُحاكى
        const realFetch = global.fetch;
        global.fetch = async (url) => ({
            ok: true,
            json: async () => (String(url).includes('id=111')
                ? { results: [{ kind: 'song', trackId: 111, trackName: 'Song', artistName: 'Artist', artworkUrl100: 'https://a/100x100bb.jpg', previewUrl: 'https://p/x.m4a', trackViewUrl: 'https://music.apple.com/x' }] }
                : { results: [] })
        });
        try {
            assert.equal((await call('PUT', '/profile-song', { user: other, json: { trackId: '111' } })).status, 403, 'غير المشترك');
            assert.equal((await call('PUT', '/profile-song', { user: me, json: { trackId: 'abc' } })).status, 400);
            assert.equal((await call('PUT', '/profile-song', { user: me, json: { trackId: '222' } })).status, 404);
            const ok = await call('PUT', '/profile-song', { user: me, json: { trackId: '111' } });
            assert.equal(ok.status, 200, JSON.stringify(ok.body));
            assert.equal(ok.body.data.song.artwork, 'https://a/300x300bb.jpg');
            prof = await call('GET', `/users/${me}/profile`, { user: other });
            assert.equal((prof.body.data.user ?? prof.body.data).profileSong.title, 'Song');
            await User.updateOne({ _id: me }, { $set: { premiumExpiresAt: new Date(Date.now() - 1000) } });
            prof = await call('GET', `/users/${me}/profile`, { user: other });
            const md = prof.body.data.user ?? prof.body.data;
            assert.equal(md.profileSong, null, 'انتهى الاشتراك');
            assert.deepEqual(md.profileCover, { preset: 'starryNight' }, 'الحركة تسقط');
            assert.equal((await call('GET', '/profile-song', { user: me })).body.data.saved.trackId, '111', 'محفوظة');
        } finally {
            global.fetch = realFetch;
        }
    } finally {
        server?.close();
        await mongoose.disconnect().catch(() => {});
        mongod?.kill();
    }
});
