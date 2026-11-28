// اختبار «كل القصص» في اللوحة: الفلاتر، حذف المنتهية من المميّزة، الإظهار، الإجراء الجماعي
// node --test tests/adminStories.integration.test.js — يشغّل mongod مؤقتاً (منفذ 27098)، يُتخطّى بلا mongod

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27098;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-story-test-'));
let mongod, server, base;

const auth = require('../middleware/auth');
const ADMIN_ID = new (require('mongoose').Types.ObjectId)();
auth.protect = (req, res, next) => { req.user = { _id: ADMIN_ID, role: 'admin' }; next(); };
auth.adminOnly = (req, res, next) => next();
require('../services/pushNotificationService').sendNotificationToUser = async () => {};

const mongoose = require('mongoose');
const express = require('express');

function call(method, url, json) {
    return new Promise((resolve, reject) => {
        const body = json ? Buffer.from(JSON.stringify(json)) : null;
        const req = http.request(base + url, { method, headers: body ? { 'content-type': 'application/json' } : {} }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('كل القصص (لوحة التحكم)', { skip: !hasMongod && 'mongod غير متوفر' }, async (t) => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/adminstorytest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const Story = require('../models/Story');
    const StoryHighlight = require('../models/StoryHighlight');
    const u = (await User.collection.insertOne({ name: 'صاحب', email: 'o@t.t', isActive: true, createdAt: new Date() })).insertedId;
    const day = 864e5;
    const active = await Story.create({ user: u, kind: 'text', text: 'مرحبا بالجميع', expiresAt: new Date(Date.now() + day) });
    const expiredHl = await Story.create({ user: u, kind: 'text', text: 'ذكرى', status: 'expired', ownerArchive: true, expiresAt: new Date(Date.now() - day), heldAt: new Date(), reportCount: 3 });
    const old = await Story.create({ user: u, kind: 'text', text: 'قديمة', status: 'expired', expiresAt: new Date(Date.now() - day) });
    await StoryHighlight.create({ user: u, title: 'م', stories: [expiredHl._id, active._id] });

    const app = express();
    app.use(express.json());
    app.use('/api/admin/stories', require('../routes/adminStories'));
    app.use('/api/admin/blocked-images', require('../routes/adminBlockedImages'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/admin/stories`;

    await t.test('الصور الممنوعة: صاحبها محذوف لا يُسقط القائمة', async () => {
        const BlockedImage = require('../models/BlockedImage');
        await BlockedImage.create({ user: new mongoose.Types.ObjectId(), source: 'story' });   // حساب لم يعد موجوداً
        await BlockedImage.create({ user: u, source: 'profile' });
        const r = await call('GET', '/../blocked-images?status=pending&page=1');
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.data.items.length, 2);
        assert.equal(r.body.data.items.filter(i => i.user === null).length, 1);
    });

    await t.test('ربط الكشف بالحساب: المنع من التأكيد وحده، والملخّص، والتأكيد مرة واحدة', async () => {
        const BlockedImage = require('../models/BlockedImage');
        const Violation = require('../models/Violation');
        const { afterBlocked, banHoursFor } = require('../utils/nudity/escalation');
        assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map(banHoursFor), [null, null, 24, null, 72, null, 168, null, 168]);
        const v = (await User.collection.insertOne({ name: 'مخالف', email: 'v@t.t', isActive: true, createdAt: new Date() })).insertedId;
        // ثلاث بانتظار المراجعة + خطأ في الكشف: لا منع (الكشف وحده لا يعاقب)
        const imgs = [];
        for (const src of ['story', 'profile', 'gallery']) imgs.push(await BlockedImage.create({ user: v, source: src }));
        await BlockedImage.create({ user: v, source: 'story', status: 'false_positive' });
        assert.equal(await afterBlocked(v), null);

        // تأكيد اثنتين: تصعيد بلا منع رفع
        for (const img of imgs.slice(0, 2)) {
            const r = await call('PATCH', '/../blocked-images/' + img._id, { status: 'confirmed' });
            assert.equal(r.body.data.escalated, true);
        }
        let u = await User.findById(v).lean();
        assert.ok(!u.storyBan?.until);
        // الثالثة ← منع 24س + مخالفة مراجعة
        await call('PATCH', '/../blocked-images/' + imgs[2]._id, { status: 'confirmed' });
        u = await User.findById(v).lean();
        assert.ok(new Date(u.storyBan.until) > new Date());
        assert.equal(u.restrictions.photoBlocked, true);
        assert.equal(await Violation.countDocuments({ user: v, source: 'auto', type: 'photo' }), 1);

        const sum = await call('GET', '/../blocked-images/user/' + v + '/summary');
        assert.equal(sum.status, 200, JSON.stringify(sum.body));
        assert.equal(sum.body.data.total, 4);
        assert.equal(sum.body.data.confirmed, 3);
        assert.ok(sum.body.data.storyBanUntil);
        assert.equal((await call('GET', '/../blocked-images?userId=' + v)).body.data.total, 4);

        // التراجع ثم التأكيد مرة أخرى لا يكرّر المخالفة
        await call('PATCH', '/../blocked-images/' + imgs[0]._id, { status: 'pending' });
        const again = await call('PATCH', '/../blocked-images/' + imgs[0]._id, { status: 'confirmed' });
        assert.equal(again.body.data.escalated, false);
        assert.equal(await Violation.countDocuments({ user: v, 'evidence.metadata.blockedImageId': imgs[0]._id }), 1);
    });

    await t.test('الأعداد والفلاتر', async () => {
        const st = await call('GET', '/stats');
        assert.deepEqual(st.body.data, { held: 1, reported: 1, active: 1, highlighted: 2 });
        const hl = await call('GET', '/?status=highlighted');
        assert.deepEqual(hl.body.data.stories.map(s => s._id).sort(), [String(active._id), String(expiredHl._id)].sort());
        assert.equal(hl.body.data.stories.find(s => s._id === String(expiredHl._id)).inHighlights, 1);
        const q = await call('GET', '/?q=' + encodeURIComponent('بالجميع'));
        assert.deepEqual(q.body.data.stories.map(s => s._id), [String(active._id)]);
        const weird = await call('GET', '/?q=' + encodeURIComponent('(['));
        assert.equal(weird.status, 200);
    });

    await t.test('الإحصاءات: الأعداد وكل أيام الفترة والساعات', async () => {
        const r = await call('GET', '/insights?days=7');
        assert.equal(r.status, 200, JSON.stringify(r.body));
        const d = r.body.data;
        assert.equal(d.totals.stories, 3);
        assert.equal(d.totals.posters, 1);
        assert.equal(d.totals.text, 3);
        assert.equal(d.totals.held, 1);
        assert.equal(d.daily.length, 7);
        assert.equal(d.daily.reduce((a, x) => a + x.stories, 0), 3);
        assert.equal(d.byHour.reduce((a, x) => a + x, 0), 3);
        assert.equal(d.topPosters[0].name, 'صاحب');
        assert.equal(d.totals.highlights, 1);
    });

    await t.test('إظهار المنتهية المحجوبة', async () => {
        const r = await call('POST', `/${expiredHl._id}/release`);
        assert.equal(r.status, 200);
        assert.equal((await Story.findById(expiredHl._id).lean()).heldAt, null);
    });

    await t.test('حذف منتهية في المميّزة يخرجها منها', async () => {
        const r = await call('DELETE', `/${expiredHl._id}`);
        assert.equal(r.status, 200);
        const s = await Story.findById(expiredHl._id).lean();
        assert.equal(s.status, 'removed');
        assert.ok(s.archiveRemovedAt);
        assert.deepEqual((await StoryHighlight.findOne({ user: u }).lean()).stories.map(String), [String(active._id)]);
        assert.equal((await call('DELETE', `/${expiredHl._id}`)).status, 404);
    });

    await t.test('جماعي: حذف النشطة والمنتهية، والمجموعة الفارغة تُحذف', async () => {
        const r = await call('POST', '/bulk', { action: 'remove', ids: [String(active._id), String(old._id), 'bad'] });
        assert.equal(r.body.data.done, 2);
        assert.equal(await StoryHighlight.countDocuments({ user: u }), 0);
        const bad = await call('POST', '/bulk', { action: 'nope', ids: [String(old._id)] });
        assert.equal(bad.status, 400);
    });
});

test.after(async () => {
    server?.close();
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    fs.rmSync(dbPath, { recursive: true, force: true });
});
