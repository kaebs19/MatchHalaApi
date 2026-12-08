// اختبار تكامل القائمة السوداء + التنبيه الرسمي في «فريق هلا»
// node --test tests/blacklist.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27098;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'blacklist-test-'));
let mongod, server, base;

const auth = require('../middleware/auth');
auth.protect = async (req, res, next) => {
    const User = require('../models/User');
    req.user = await User.findById(req.headers['x-test-user']);
    if (!req.user) return res.status(401).json({ success: false });
    next();
};
auth.adminOnly = (req, res, next) => next();
const pushSvc = require('../services/pushNotificationService');
const pushed = [];
pushSvc.sendNotificationToUser = async (userId, n, data) => { pushed.push({ userId, n, data }); };

const mongoose = require('mongoose');
const express = require('express');

function call(method, url, { user, json } = {}) {
    return new Promise((resolve, reject) => {
        const headers = { 'x-test-user': String(user || '') };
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

const reg = (email, dev = {}) => call('POST', '/api/auth/register', {
    json: { name: 'Test User', email, password: 'Passw0rd1', ...dev }
});

test('القائمة السوداء', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/blacklisttest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const BannedDevice = require('../models/BannedDevice');
    const blacklist = require('../utils/blacklist');

    const admin = (await User.collection.insertOne({ name: 'admin', email: 'admin@test.com', role: 'admin', isActive: true, createdAt: new Date() })).insertedId;
    const bad = (await User.collection.insertOne({
        name: 'مخالف', email: 'bad@test.com', isActive: true, createdAt: new Date(),
        keychainToken: 'K-BAD', vendorId: 'V-BAD', deviceFingerprint: 'FP-SHARED', appleId: 'apple-bad'
    })).insertedId;

    const app = express();
    app.use(express.json());
    app.use('/api/auth', require('../routes/auth'));
    app.use('/api/users', require('../routes/users'));
    app.use('/api/mobile', require('../routes/mobile/support'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;

    try {
        // ═══ التنبيه الرسمي ← «فريق هلا» بزرّ الاعتراض، ولا يندمج مع التصعيد ═══
        const ow = await call('POST', `/api/users/${bad}/official-warning`, { user: admin, json: { templateKey: 'photo_violation' } });
        assert.equal(ow.status, 200, JSON.stringify(ow.body));
        let th = (await call('GET', '/api/mobile/support', { user: bad })).body.data.messages;
        assert.equal(th.length, 1);
        assert.equal(th[0].kind, 'penalty');
        assert.equal(th[0].penalty.level, 0);
        assert.equal(th[0].penalty.action, 'warn');
        await require('../middleware/escalation').escalateUser(String(bad), 'سبام', 'admin');
        th = (await call('GET', '/api/mobile/support', { user: bad })).body.data.messages;
        assert.equal(th.length, 2, 'التصعيد رسالة مستقلة');

        // ═══ الإضافة ═══
        assert.equal((await call('POST', `/api/users/${bad}/blacklist`, { user: admin, json: { duration: '3d' } })).status, 400);
        assert.equal((await call('POST', `/api/users/${admin}/blacklist`, { user: admin, json: { duration: '7d' } })).status, 400, 'لا مشرف');
        const add = await call('POST', `/api/users/${bad}/blacklist`, { user: admin, json: { duration: '30d', reason: 'حسابات وهمية' } });
        assert.equal(add.status, 200, JSON.stringify(add.body));
        const u = await User.findById(bad).lean();
        assert.equal(u.isActive, false);
        assert.equal(u.suspension.isSuspended, true);
        const days = (new Date(u.suspension.suspendedUntil) - Date.now()) / 864e5;
        assert.ok(days > 29.9 && days < 30.1, 'التعليق بنفس المدة');
        const entry = await BannedDevice.findOne({ blacklist: true }).lean();
        assert.equal(entry.deviceFingerprint, undefined, 'لا بصمة في السجلّ');
        assert.ok(entry.identityHashes.length >= 2);

        // ═══ منع التسجيل ═══
        let r = await reg('new1@test.com', { deviceToken: 'K-BAD' });
        assert.equal(r.status, 403); assert.equal(r.body.code, 'DEVICE_BANNED');
        assert.ok(r.body.until, 'يحمل الموعد'); assert.match(r.body.message, /حتى/);
        r = await reg('new2@test.com', { vendorId: 'V-BAD', deviceToken: 'K-OTHER' });
        assert.equal(r.status, 403, 'vendorId وحده يكفي');
        r = await reg('bad@test.com', { deviceToken: 'K-OTHER2' });
        assert.equal(r.status, 403, 'البريد نفسه من جهاز آخر'); assert.equal(r.body.code, 'DEVICE_BANNED');
        // بعد حذف الحساب: البريد ما زال ممنوعاً
        await User.deleteOne({ _id: bad });
        r = await reg('BAD@test.com', { deviceToken: 'K-OTHER3' });
        assert.equal(r.status, 403, 'بعد الحذف وبأحرف كبيرة');
        // البصمة وحدها (جهاز آخر بنفس الموديل) لا تمنع
        r = await reg('family@test.com', { deviceFingerprint: 'FP-SHARED', deviceToken: 'K-FAMILY' });
        assert.notEqual(r.status, 403, JSON.stringify(r.body));
        // الهوية بمعرّف أبل
        assert.ok(await blacklist.findByIdentity({ appleId: 'apple-bad' }));
        assert.equal(await blacklist.findByIdentity({ appleId: 'apple-good' }), null);

        // ═══ القائمة واللوحة ═══
        const list = await call('GET', '/api/users/blacklist/list', { user: admin });
        assert.equal(list.body.data.items.length, 1);
        assert.ok(list.body.data.items[0].attempts >= 3, 'المحاولات المرفوضة مسجّلة');
        assert.equal(list.body.data.stats.active, 1);

        // ═══ الانتهاء ═══
        await BannedDevice.updateOne({ _id: entry._id }, { $set: { until: new Date(Date.now() - 1000) } });
        r = await reg('new4@test.com', { deviceToken: 'K-BAD' });
        assert.equal(r.status, 403, 'قبل الكنس — السجلّ ما زال isActive (حدّ الدقيقة)');
        await blacklist.sweepExpired();
        r = await reg('new5@test.com', { deviceToken: 'K-BAD' });
        assert.notEqual(r.status, 403, 'بعد الانتهاء');
        assert.equal(await blacklist.findByIdentity({ email: 'bad@test.com' }), null);

        // ═══ دائم + الرفع ═══
        const bad2 = (await User.collection.insertOne({ name: 'ثاني', email: 'bad2@test.com', isActive: true, createdAt: new Date(), keychainToken: 'K-2' })).insertedId;
        const a2 = await call('POST', `/api/users/${bad2}/blacklist`, { user: admin, json: { duration: 'permanent' } });
        assert.equal(a2.body.data.until, null);
        assert.equal((await reg('x@test.com', { deviceToken: 'K-2' })).status, 403);
        const st = await call('GET', `/api/users/${bad2}/blacklist`, { user: admin });
        assert.ok(st.body.data);
        assert.equal((await call('DELETE', `/api/users/blacklist/${a2.body.data.entryId}`, { user: admin })).status, 200);
        assert.equal((await User.findById(bad2).lean()).suspension.isSuspended, false);
        assert.notEqual((await reg('y@test.com', { deviceToken: 'K-2' })).status, 403);
    } finally {
        server.close();
        await mongoose.disconnect();
        mongod.kill();
        await new Promise(r => mongod.once('exit', r));
        fs.rmSync(dbPath, { recursive: true, force: true });
    }
});
