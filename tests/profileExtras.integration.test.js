// اختبار تكامل: الأصدقاء المشتركون في الملف، وترتيب صور المعرض
// node --test tests/profileExtras.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27098;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'extras-test-'));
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

test('الأصدقاء المشتركون وترتيب الصور', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/extrastest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    try {
        const User = require('../models/User');
        const Friendship = require('../models/Friendship');
        const mk = (name, extra = {}) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date(), ...extra }).then(r => r.insertedId);
        const me = await mk('me');
        const owner = await mk('owner');
        const a = await mk('a');
        const b = await mk('b');
        const gone = await mk('gone', { isActive: false });
        const onlyMine = await mk('onlyMine');
        const app = express();
        app.use(express.json());
        app.use('/api/mobile', require('../routes/mobile/users'));
        app.use('/api/auth', require('../routes/auth'));
        server = app.listen(0);
        base = `http://127.0.0.1:${server.address().port}/api`;
        const fr = (x, y, status = 'accepted') => ({ requester: x, recipient: y, status });
        await Friendship.collection.insertMany([
            fr(me, a), fr(owner, a), fr(b, me), fr(b, owner), fr(me, gone), fr(owner, gone),
            fr(me, onlyMine), fr(owner, onlyMine, "pending")
        ]);
        const profile = async (id, viewer) => {
            const r = await call('GET', `/mobile/users/${id}/profile`, { user: viewer });
            return r.body.data.user ?? r.body.data;
        };
        let p = await profile(owner, me);
        assert.equal(p.mutualFriends.count, 2, 'المعلّق وغير النشط لا يُعدّان');
        assert.deepEqual(p.mutualFriends.users.map(u => u.name).sort(), ['a', 'b']);
        assert.equal((await profile(owner, owner)).mutualFriends, null, 'لا لملفّي');
        const lonely = await mk('lonely');
        assert.equal((await profile(onlyMine, lonely)).mutualFriends, null, 'لا مشترك ← null');

        // 🖼️ ترتيب المعرض: order فيه فجوات، وصورة order:0 (الرئيسية عند التطبيق) تبقى أولاً
        const ph = (n, order) => ({ original: `/uploads/original/${n}.jpg`, medium: `/uploads/medium/${n}.jpg`, thumbnail: `/uploads/thumb/${n}.jpg`, order });
        await User.updateOne({ _id: me }, { $set: { photos: [ph('m', 0), ph('x', 3), ph('y', 7), ph('z', 9)] } });
        const host = 'https://matchhala.chathala.com';
        const ok = await call('PUT', '/auth/gallery-photos/order', { user: me, json: { photos: [`${host}/uploads/medium/z.jpg`, `${host}/uploads/medium/x.jpg`, `${host}/uploads/medium/y.jpg`] } });
        assert.equal(ok.status, 200);
        assert.deepEqual(ok.body.data.photoOrders, [1, 2, 3]);
        let saved = (await User.findById(me).lean()).photos;
        assert.deepEqual(saved.map(s => [s.medium, s.order]), [['/uploads/medium/m.jpg', 0], ['/uploads/medium/z.jpg', 1], ['/uploads/medium/x.jpg', 2], ['/uploads/medium/y.jpg', 3]]);

        // ناقصة / مكرّرة / غريبة ← 409 بلا تغيير
        for (const list of [['/uploads/medium/x.jpg'], ['/uploads/medium/x.jpg', '/uploads/medium/x.jpg', '/uploads/medium/y.jpg'], ['/uploads/medium/x.jpg', '/uploads/medium/y.jpg', '/uploads/medium/nope.jpg']]) {
            const r = await call('PUT', '/auth/gallery-photos/order', { user: me, json: { photos: list } });
            assert.equal(r.status, 409, JSON.stringify(list));
        }
        assert.equal((await call('PUT', '/auth/gallery-photos/order', { user: me, json: { photos: [] } })).status, 400);
        saved = (await User.findById(me).lean()).photos;
        assert.equal(saved[1].medium, '/uploads/medium/z.jpg', 'لم يتغيّر');

        // الحذف بعد الترتيب بالـ order الجديد
        assert.equal((await call('DELETE', '/auth/gallery-photo/2', { user: me })).status, 200);
        assert.deepEqual((await User.findById(me).lean()).photos.map(s => s.medium), ['/uploads/medium/m.jpg', '/uploads/medium/z.jpg', '/uploads/medium/y.jpg']);
    } finally {
        server?.close();
        await mongoose.disconnect().catch(() => {});
        mongod?.kill();
    }
});
