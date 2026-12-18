// اختبار تكامل إضافات القصص (١٨ ديسمبر): «المقرّبون»، ملصق الأغنية، «أضف قصتك»، وإرسال القصة في محادثة
// node --test tests/storyExtras.integration.test.js
// يشغّل mongod مؤقتاً (مجلد مؤقت، منفذ 27097) — يُتخطّى إن لم يتوفر mongod محلياً.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27097;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'story-extras-'));
let mongod;

// المستخدم الحالي يُختار بترويسة x-test-user بدل التوكن
const auth = require('../middleware/auth');
auth.protect = async (req, res, next) => {
    const User = require('../models/User');
    req.user = await User.findById(req.headers['x-test-user']);
    if (!req.user) return res.status(401).json({ success: false });
    next();
};

// 🎵 iTunes Lookup بلا شبكة
require('../utils/profileSong').lookupTrack = async (id) => (String(id) === '111'
    ? { song: { trackId: '111', title: 'أغنية', artist: 'فنان', artwork: 'https://a/x.jpg', preview: 'https://a/p.m4a', url: 'https://music/111' } }
    : /^\d+$/.test(String(id)) ? { error: 'TRACK_NOT_FOUND' } : { error: 'TRACK_INVALID' });

const mongoose = require('mongoose');
const express = require('express');

let server, base, User, Friendship, ids = {};

function call(method, url, { user, json, form } = {}) {
    return new Promise((resolve, reject) => {
        const headers = { 'x-test-user': String(user) };
        let body = null;
        if (json) { body = Buffer.from(JSON.stringify(json)); headers['content-type'] = 'application/json'; }
        if (form) {
            const boundary = '----t' + Date.now();
            const parts = [];
            for (const [k, v] of Object.entries(form)) {
                if (Buffer.isBuffer(v)) {
                    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`), v, Buffer.from('\r\n'));
                } else {
                    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
                }
            }
            parts.push(Buffer.from(`--${boundary}--\r\n`));
            body = Buffer.concat(parts);
            headers['content-type'] = `multipart/form-data; boundary=${boundary}`;
        }
        if (body) headers['content-length'] = body.length;
        const req = http.request(base + url, { method, headers }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: (() => { try { return data ? JSON.parse(data) : null; } catch { return data; } })() }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('إضافات القصص', { skip: !hasMongod && 'mongod غير متوفر' }, async (t) => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/storyextras`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    User = require('../models/User');
    Friendship = require('../models/Friendship');
    const mk = (name) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date() }).then(r => r.insertedId);
    ids.owner = await mk('owner');
    ids.close = await mk('close');
    ids.friend = await mk('friend');
    ids.stranger = await mk('stranger');
    await Friendship.create({ requester: ids.owner, recipient: ids.friend, status: 'accepted' });
    await Friendship.create({ requester: ids.close, recipient: ids.owner, status: 'accepted' });

    const app = express();
    app.use(express.json());
    app.use('/api/mobile', require('../routes/mobile/storyHighlights'));
    app.use('/api/mobile', require('../routes/mobile/stories'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/mobile`;

    const png = await require('sharp')({ create: { width: 64, height: 64, channels: 3, background: '#3a3' } }).png().toBuffer();

    // ── 💚 المقرّبون ──
    await t.test('القائمة: الأصدقاء وحدهم يُحفظون', async () => {
        const r = await call('PUT', '/stories/close-friends', { user: ids.owner, json: { userIds: [String(ids.close), String(ids.stranger), 'bad'] } });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(r.body.data.users.map(u => String(u._id)), [String(ids.close)]);
        const g = await call('GET', '/stories/close-friends', { user: ids.owner });
        assert.equal(g.body.data.users.length, 1);
        const bad = await call('PUT', '/stories/close-friends', { user: ids.owner, json: { userIds: 'x' } });
        assert.equal(bad.status, 400);
    });

    await t.test('قصة المقرّبين: القائمة ترى، والصديق والغريب لا', async () => {
        const r = await call('POST', '/stories', { user: ids.owner, form: { image: png, audience: 'close' } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(r.body.data.story.audience, 'close');
        ids.storyClose = r.body.data.story._id;
        const pub = await call('POST', '/stories', { user: ids.owner, form: { image: png } });
        ids.storyPublic = pub.body.data.story._id;

        const c = await call('GET', `/users/${ids.owner}/stories`, { user: ids.close });
        assert.equal(c.body.data.stories.length, 2);
        const f = await call('GET', `/users/${ids.owner}/stories`, { user: ids.friend });
        assert.deepEqual(f.body.data.stories.map(s => s._id), [ids.storyPublic]);
        const s = await call('GET', `/users/${ids.owner}/stories`, { user: ids.stranger });
        assert.deepEqual(s.body.data.stories.map(s => s._id), [ids.storyPublic]);

        const sc = await call('POST', '/stories/status', { user: ids.close, json: { userIds: [String(ids.owner)] } });
        assert.equal(sc.body.data.statuses[String(ids.owner)].count, 2);
        assert.equal(sc.body.data.statuses[String(ids.owner)].close, true);
        const sf = await call('POST', '/stories/status', { user: ids.friend, json: { userIds: [String(ids.owner)] } });
        assert.equal(sf.body.data.statuses[String(ids.owner)].count, 1);
        assert.equal(sf.body.data.statuses[String(ids.owner)].close, undefined);

        const feed = await call('GET', '/stories/feed', { user: ids.close });
        assert.equal(feed.body.data.owners[0].close, true);

        assert.equal((await call('POST', `/stories/${ids.storyClose}/view`, { user: ids.friend })).status, 404);
        assert.equal((await call('POST', `/stories/${ids.storyClose}/view`, { user: ids.close })).status, 200);
    });

    await t.test('إنهاء الصداقة يُسقط المقرّب من القائمة والقصة', async () => {
        await Friendship.deleteMany({ requester: ids.close, recipient: ids.owner });
        assert.equal((await call('POST', `/stories/${ids.storyClose}/view`, { user: ids.close })).status, 404);
        const g = await call('GET', '/stories/close-friends', { user: ids.owner });
        assert.equal(g.body.data.users.length, 0);
        const empty = await call('PUT', '/stories/close-friends', { user: ids.owner, json: { userIds: [] } });
        assert.equal(empty.status, 200);
        const raw = await User.collection.findOne({ _id: ids.owner });
        assert.equal(raw.closeFriends, undefined);
        await Friendship.create({ requester: ids.close, recipient: ids.owner, status: 'accepted' });
    });

    // ── 🎵 الأغنية ──
    await t.test('ملصق الأغنية: البيانات من البحث لا من العميل', async () => {
        const r = await call('POST', '/stories', { user: ids.friend, form: { image: png, music: JSON.stringify({ trackId: '111', title: 'مزيّف', x: 0.5, y: 0.7, size: 0.6 }) } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(r.body.data.story.music.title, 'أغنية');
        assert.equal(r.body.data.story.music.preview, 'https://a/p.m4a');
        // أغنية غير موجودة ← تُسقط والقصة تُنشر
        const miss = await call('POST', '/stories', { user: ids.friend, form: { image: png, music: JSON.stringify({ trackId: '999', x: 0.5, y: 0.7, size: 0.6 }) } });
        assert.equal(miss.status, 201);
        assert.equal(miss.body.data.story.music, undefined);
        const bad = await call('POST', '/stories', { user: ids.friend, form: { image: png, music: JSON.stringify({ trackId: 'abc', x: 0.5, y: 0.7, size: 0.6 }) } });
        assert.equal(bad.status, 400);
    });

    // ── 🔗 «أضف قصتك» ──
    await t.test('سلسلة: إنشاء، مشاركة، العدد، ومن شارك', async () => {
        const blocked = await call('POST', '/stories', { user: ids.owner, form: { image: png, chain: JSON.stringify({ prompt: 'ضيفني سناب abc_123', x: 0.5, y: 0.5, size: 0.6 }) } });
        assert.equal(blocked.status, 422);
        const r = await call('POST', '/stories', { user: ids.owner, form: { image: png, chain: JSON.stringify({ prompt: 'صورة من سفرتك', x: 0.5, y: 0.5, size: 0.6 }) } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        const chain = r.body.data.story.chain;
        assert.equal(chain.prompt, 'صورة من سفرتك');
        assert.equal(chain.count, 1);
        ids.chain = chain.id;

        const join = await call('POST', '/stories', { user: ids.stranger, form: { image: png, chain: JSON.stringify({ chainId: ids.chain, prompt: 'مزيّف', x: 0.4, y: 0.4, size: 0.5 }) } });
        assert.equal(join.status, 201, JSON.stringify(join.body));
        assert.equal(join.body.data.story.chain.prompt, 'صورة من سفرتك');
        assert.equal(join.body.data.story.chain.count, 2);

        const list = await call('GET', `/stories/chains/${ids.chain}`, { user: ids.friend });
        assert.equal(list.status, 200);
        assert.equal(list.body.data.count, 2);
        assert.equal(list.body.data.participants.length, 2);
        // الحظر يُخفي المشارك
        await User.updateOne({ _id: ids.friend }, { $set: { blockedUsers: [ids.stranger] } });
        const list2 = await call('GET', `/stories/chains/${ids.chain}`, { user: ids.friend });
        assert.deepEqual(list2.body.data.participants.map(p => String(p.user._id)), [String(ids.owner)]);
        await User.updateOne({ _id: ids.friend }, { $set: { blockedUsers: [] } });

        const mine = await call('GET', `/users/${ids.owner}/stories`, { user: ids.friend });
        assert.equal(mine.body.data.stories.find(s => s.chain).chain.count, 2);
        const gone = await call('POST', '/stories', { user: ids.friend, form: { image: png, chain: JSON.stringify({ chainId: String(new mongoose.Types.ObjectId()), x: 0.4, y: 0.4, size: 0.5 }) } });
        assert.equal(gone.status, 404);
    });

    // ── 📤 إرسال القصة في محادثة ──
    await t.test('إرسال قصة: يراها الطرفان وإلا لا', async () => {
        const { buildSharedStoryRef } = require('../utils/storyReply');
        // قصة عامة لصاحبها يرسلها صديق لغريب
        const ref = await buildSharedStoryRef(ids.storyPublic, ids.friend, ids.stranger);
        assert.equal(ref.shared, true);
        assert.equal(String(ref.owner), String(ids.owner));
        // قصة المقرّبين: المستلم ليس في القائمة ← لا
        await call('PUT', '/stories/close-friends', { user: ids.owner, json: { userIds: [String(ids.close)] } });
        assert.equal(await buildSharedStoryRef(ids.storyClose, ids.close, ids.friend), null);
        assert.ok(await buildSharedStoryRef(ids.storyClose, ids.owner, ids.close));
        // المستلم حظر صاحبها ← لا
        await User.updateOne({ _id: ids.stranger }, { $set: { blockedUsers: [ids.owner] } });
        assert.equal(await buildSharedStoryRef(ids.storyPublic, ids.friend, ids.stranger), null);
        await User.updateOne({ _id: ids.stranger }, { $set: { blockedUsers: [] } });
        assert.equal(await buildSharedStoryRef('bad', ids.friend, ids.stranger), null);
    });
});

test.after(async () => {
    server?.close();
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    const dir = path.join(__dirname, '..', 'uploads', 'ephemeral');
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        if (f.startsWith('story-') && fs.statSync(path.join(dir, f)).mtimeMs > Date.now() - 120000) fs.unlinkSync(path.join(dir, f));
    }
    fs.rmSync(dbPath, { recursive: true, force: true });
});
