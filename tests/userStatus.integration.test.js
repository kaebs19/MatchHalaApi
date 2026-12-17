// اختبار تكامل حالة المستخدم: الحفظ، الفلاتر، الانتهاء، الدفعة، الحظر، الملف، وحذف المشرف
// node --test tests/userStatus.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27098;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'status-test-'));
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

test('حالة المستخدم', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/statustest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const mk = (name, extra = {}) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date(), ...extra }).then(r => r.insertedId);
    const me = await mk('me');
    const other = await mk('other');
    const blocker = await mk('blocker', { blockedUsers: [] });
    const app = express();
    app.use(express.json());
    app.use('/api/mobile', require('../routes/mobile/userStatus'));
    app.use('/api/mobile', require('../routes/mobile/users'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/mobile`;

    // البداية بلا حالة
    assert.equal((await call('GET', '/status', { user: me })).body.data.status, null);

    // التحقق من المُدخل
    assert.equal((await call('PUT', '/status', { user: me, json: {} })).status, 400, 'فارغة');
    assert.equal((await call('PUT', '/status', { user: me, json: { text: 'x'.repeat(61) } })).status, 400, 'أطول من 60');
    assert.equal((await call('PUT', '/status', { user: me, json: { text: 'hi', duration: 'week' } })).status, 400, 'مدة غير معروفة');
    assert.equal((await call('PUT', '/status', { user: me, json: { emoji: '😀😀' } })).status, 400, 'إيموجيان');
    assert.equal((await call('PUT', '/status', { user: me, json: { emoji: 'a' } })).status, 400, 'ليس إيموجي');
    const blocked = await call('PUT', '/status', { user: me, json: { text: 'ضيفني سناب abc_123' } });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.code, 'STATUS_TEXT_BLOCKED');

    // 24 ساعة
    const ok = await call('PUT', '/status', { user: me, json: { text: 'في الدوام', emoji: '👩🏽‍💻' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.data.status.text, 'في الدوام');
    const left = new Date(ok.body.data.status.expiresAt) - Date.now();
    assert.ok(left > 23.9 * 3600e3 && left <= 24 * 3600e3, 'تنتهي بعد 24 ساعة');

    // إيموجي وحده، ودائمة
    const forever = await call('PUT', '/status', { user: other, json: { emoji: '🇸🇦', duration: 'forever' } });
    assert.equal(forever.status, 200, JSON.stringify(forever.body));
    assert.equal(forever.body.data.status.expiresAt, null);

    // الملف
    const profile = await call('GET', `/users/${me}/profile`, { user: other });
    assert.equal(profile.status, 200);
    const userStatus = profile.body.data?.user?.userStatus ?? profile.body.data?.userStatus ?? profile.body.user?.userStatus;
    assert.equal(userStatus?.text, 'في الدوام', JSON.stringify(Object.keys(profile.body.data || {})));

    // الدفعة
    let batch = await call('POST', '/statuses', { user: other, json: { userIds: [me, other, blocker, 'bad'] } });
    assert.equal(batch.status, 200);
    assert.deepEqual(Object.keys(batch.body.data.statuses).sort(), [String(me), String(other)].sort());

    // من حظرني لا أرى حالته، ومن حظرته لا أراها
    await User.updateOne({ _id: blocker }, { $set: { userStatus: { text: 'مرحبا', emoji: '', expiresAt: null, updatedAt: new Date() } } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [blocker] } });
    assert.ok(batch.body.data.statuses[String(blocker)], 'قبل الحظر');
    await User.updateOne({ _id: blocker }, { $set: { blockedUsers: [me] } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [blocker] } });
    assert.equal(batch.body.data.statuses[String(blocker)], undefined, 'حظرني');

    // 🟢🟡 الحضور: متصل/بعيد/غير متصل، بلا المخفيين ولا طرفَي الحظر
    const presenceState = require('../utils/presenceState');
    await User.updateOne({ _id: other }, { $set: { isOnline: true, lastLogin: new Date() } });
    await presenceState.setState(other, 'away');
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [other, blocker, me] } });
    assert.equal(batch.body.data.presence[String(other)]?.state, 'away', 'بعيد');
    assert.equal(batch.body.data.presence[String(blocker)], undefined, 'لا حضور لمن حظرني');
    assert.equal(batch.body.data.presence[String(me)], undefined, 'لا حضور لنفسي');
    await presenceState.setState(other, 'online');
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [other] } });
    assert.equal(batch.body.data.presence[String(other)].state, 'online');
    await User.updateOne({ _id: other }, { $set: { isOnline: false } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [other] } });
    assert.equal(batch.body.data.presence[String(other)].state, 'offline', 'isOnline في القاعدة يحكم المدخل العالق');
    assert.ok(batch.body.data.presence[String(other)].lastSeen);
    // 🟢🟡🔴 درجة النشاط بلا وقت دقيق: خلال ساعة / خلال يوم / أقدم
    assert.equal(batch.body.data.presence[String(other)].seen, 'hour');
    await User.updateOne({ _id: other }, { $set: { lastLogin: new Date(Date.now() - 3 * 3600e3) } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [other] } });
    assert.equal(batch.body.data.presence[String(other)].seen, 'day', 'قبل 3 ساعات');
    await User.updateOne({ _id: other }, { $set: { lastLogin: new Date(Date.now() - 3 * 86400e3) } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [other] } });
    assert.equal(batch.body.data.presence[String(other)].seen, 'older', 'قبل 3 أيام');
    await User.updateOne({ _id: other }, { $set: { isOnline: true } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [other] } });
    assert.equal(batch.body.data.presence[String(other)].seen, 'hour', 'المتصل خلال ساعة دائماً');
    await User.updateOne({ _id: other }, { $set: { isOnline: false, lastLogin: new Date() } });
    await User.updateOne({ _id: other }, { $set: { isOnline: true, 'privacySettings.showLastSeen': false } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [other] } });
    assert.equal(batch.body.data.presence[String(other)], undefined, 'أخفى آخر ظهور');
    await User.updateOne({ _id: other }, { $set: { 'privacySettings.showLastSeen': true, stealthMode: true } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [other] } });
    assert.equal(batch.body.data.presence[String(other)], undefined, 'التخفي');
    await User.updateOne({ _id: other }, { $unset: { stealthMode: 1, privacySettings: 1 }, $set: { isOnline: false } });
    await presenceState.setState(other, 'offline');

    // المنتهية لا تظهر
    await User.updateOne({ _id: me }, { $set: { 'userStatus.expiresAt': new Date(Date.now() - 1000) } });
    assert.equal((await call('GET', '/status', { user: me })).body.data.status, null);
    batch = await call('POST', '/statuses', { user: other, json: { userIds: [me] } });
    assert.deepEqual(batch.body.data.statuses, {});

    // المسح
    assert.equal((await call('DELETE', '/status', { user: other })).status, 200);
    assert.equal((await call('GET', '/status', { user: other })).body.data.status, null);

    // ✨ مظهر الاسم
    app.use('/api/mobile', require('../routes/mobile/nameStyle'));
    assert.equal((await call('GET', '/name-style', { user: me })).body.data.style, null);
    assert.equal((await call('PUT', '/name-style', { user: me, json: { style: { bg: 'nope' } } })).status, 400, 'غير معروف');
    const gated = await call('PUT', '/name-style', { user: me, json: { style: { bg: 'rose', deco: 'wings' } } });
    assert.equal(gated.status, 403, 'زخرفة هلا+');
    assert.equal(gated.body.code, 'NAME_STYLE_PREMIUM_REQUIRED');
    const black = await call('PUT', '/name-style', { user: me, json: { style: { bg: 'black', color: 'white' } } });
    assert.equal(black.status, 200, 'الأسود الأنيق مجاني');
    assert.deepEqual(black.body.data.style, { bg: 'black', color: 'white' });
    const free = await call('PUT', '/name-style', { user: me, json: { style: { bg: 'rose', shape: 'brush', color: 'white', weight: 'bold', deco: 'heart' } } });
    assert.equal(free.status, 200, 'المجاني');
    await User.updateOne({ _id: other }, { $set: { isPremium: true } });
    const plus = { bg: 'gold', shape: 'marker', color: 'goldGrad', weight: 'black', deco: 'wings' };
    assert.equal((await call('PUT', '/name-style', { user: other, json: { style: plus } })).status, 200, 'المشترك');
    const styled = await call('GET', `/users/${other}/profile`, { user: me });
    assert.deepEqual(styled.body.data?.user?.nameStyle ?? styled.body.data?.nameStyle, plus);
    const viewer = await mk('viewer');
    batch = await call('POST', '/statuses', { user: viewer, json: { userIds: [me, other] } });
    assert.deepEqual(batch.body.data.nameStyles, {
        [String(me)]: { bg: 'rose', shape: 'brush', color: 'white', weight: 'bold', deco: 'heart' },
        [String(other)]: plus
    });
    // انتهى الاشتراك ← مكوّنات هلا+ تسقط (لا تُمسح، فتعود بالتجديد)
    await User.updateOne({ _id: other }, { $set: { isPremium: false, nameStyle: { bg: 'gold', color: 'pink', deco: 'crown' } } });
    batch = await call('POST', '/statuses', { user: viewer, json: { userIds: [other] } });
    assert.deepEqual(batch.body.data.nameStyles, { [String(other)]: { color: 'pink' } });
    assert.equal((await call('GET', '/name-style', { user: other })).body.data.saved.bg, 'gold');
    // صيغة قديمة (نصّ)
    await User.collection.updateOne({ _id: viewer }, { $set: { nameStyle: 'ocean' } });
    batch = await call('POST', '/statuses', { user: me, json: { userIds: [viewer] } });
    assert.deepEqual(batch.body.data.nameStyles, { [String(viewer)]: { bg: 'ocean' } });
    assert.equal((await call('PUT', '/name-style', { user: me, json: { style: null } })).status, 200, 'إزالة');
    assert.equal((await call('GET', '/name-style', { user: me })).body.data.style, null);

    // 🖼️ إطار الصورة
    app.use('/api/mobile', require('../routes/mobile/avatarFrame'));
    assert.equal((await call('GET', '/avatar-frame', { user: me })).body.data.frame, null);
    assert.equal((await call('PUT', '/avatar-frame', { user: me, json: { frame: 'nope' } })).status, 400, 'إطار غير معروف');
    const fGated = await call('PUT', '/avatar-frame', { user: me, json: { frame: 'crown-gold' } });
    assert.equal(fGated.status, 403, 'إطار هلا+');
    assert.equal(fGated.body.code, 'AVATAR_FRAME_PREMIUM_REQUIRED');
    assert.equal((await call('PUT', '/avatar-frame', { user: me, json: { frame: 'pink-double' } })).status, 200, 'إطار مجاني');
    await User.updateOne({ _id: other }, { $set: { isPremium: true } });
    assert.equal((await call('PUT', '/avatar-frame', { user: other, json: { frame: 'wings-royal' } })).status, 200, 'إطار المشترك');
    const framed = await call('GET', `/users/${other}/profile`, { user: me });
    assert.equal(framed.body.data?.user?.avatarFrame ?? framed.body.data?.avatarFrame, 'wings-royal');
    batch = await call('POST', '/statuses', { user: viewer, json: { userIds: [me, other] } });
    assert.deepEqual(batch.body.data.avatarFrames, { [String(me)]: 'pink-double', [String(other)]: 'wings-royal' });
    // انتهى الاشتراك ← إطار هلا+ يختفي عند الآخرين ويبقى محفوظاً
    await User.updateOne({ _id: other }, { $set: { isPremium: false } });
    batch = await call('POST', '/statuses', { user: viewer, json: { userIds: [other] } });
    assert.equal(batch.body.data.avatarFrames[String(other)], undefined);
    assert.equal((await call('GET', '/avatar-frame', { user: other })).body.data.saved, 'wings-royal');
    assert.equal((await call('PUT', '/avatar-frame', { user: me, json: { frame: null } })).status, 200, 'إزالة الإطار');
    assert.equal((await call('GET', '/avatar-frame', { user: me })).body.data.frame, null);

    // 🛡️ المشرف يحذف حالة
    await call('PUT', '/status', { user: me, json: { text: 'حالة مخالفة' } });
    const adminMw = require('../middleware/auth');
    adminMw.adminOnly = (req, res, next) => next();
    const admin = express();
    admin.use(express.json());
    admin.use('/api/users', require('../routes/users'));
    const adminServer = admin.listen(0);
    const adminBase = `http://127.0.0.1:${adminServer.address().port}/api/users`;
    require('../services/pushNotificationService').sendNotificationToUser = async () => ({});
    const del = (id) => new Promise((resolve) => {
        const r = http.request(`${adminBase}/${id}/status`, { method: 'DELETE', headers: { 'x-test-user': String(other) } }, (res) => {
            let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) }));
        });
        r.end();
    });
    assert.equal((await del(me)).status, 200);
    assert.equal((await call('GET', '/status', { user: me })).body.data.status, null);
    assert.equal((await del(me)).status, 404, 'لا حالة');
    adminServer.close();
});

test.after(async () => {
    server?.close();
    try { const c = await require('../utils/redisClient').getClient(); await c?.quit(); } catch (_) {}
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    fs.rmSync(dbPath, { recursive: true, force: true });
});
