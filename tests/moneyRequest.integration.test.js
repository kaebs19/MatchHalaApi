// اختبار تكامل طلب الأموال: النمط، الإيقاف، بلاغات الاحتيال، تنبيه المستلم، واللوحة
// node --test tests/moneyRequest.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27097;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'money-test-'));
let mongod, server, base;

const auth = require('../middleware/auth');
auth.protect = async (req, res, next) => {
    const User = require('../models/User');
    req.user = await User.findById(req.headers['x-test-user']);
    if (!req.user) return res.status(401).json({ success: false });
    next();
};
auth.adminOnly = (req, res, next) => next();
require('../services/pushNotificationService').sendNotificationToUser = async () => {};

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

test('طلب الأموال', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/moneytest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const Violation = require('../models/Violation');
    const Report = require('../models/Report');
    const Message = require('../models/Message');
    const money = require('../utils/moneyRequest');
    const notice = require('../utils/externalPromoNotice');

    const mk = async (name, ageDays) => (await User.collection.insertOne({
        name, email: `${name}@t.com`, isActive: true, createdAt: new Date(Date.now() - ageDays * 864e5)
    })).insertedId;
    const admin = await mk('admin', 400);
    const fresh = await mk('fresh', 2);      // جديد
    const veteran = await mk('veteran', 200); // قديم
    const victims = await Promise.all([1, 2, 3, 4].map(i => mk(`v${i}`, 100)));

    const app = express();
    app.use(express.json());
    app.use('/api/admin/money-requests', require('../routes/adminMoneyRequests'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;

    try {
        const send = (sender, recipient, level = 'warn') => money.recordMoneyRequest({
            sender, recipient, text: 'حول لي 500 ريال', level, categories: ['ask_money'], matched: ['حول لي 500 ريال']
        });

        // ═══ حساب جديد: شخصان = لا شيء، الثالث = مراجعة + إيقاف ═══
        let r = await send(fresh, victims[0]);
        r = await send(fresh, victims[0]);       // الشخص نفسه لا يُعدّ مرتين
        r = await send(fresh, victims[1]);
        assert.equal(r.recipients, 2);
        assert.equal(r.reviewFlagged, false);
        r = await send(fresh, victims[2]);
        assert.equal(r.recipients, 3);
        assert.equal(r.reviewFlagged, true);
        assert.equal(r.paused, true);
        let u = await User.findById(fresh).lean();
        assert.equal(u.restrictions.messagingRestrictedLevel, 'new_only');
        assert.equal(u.restrictions.restrictionReason, 'money_request');
        const hours = (new Date(u.restrictions.messagingRestrictedUntil) - Date.now()) / 36e5;
        assert.ok(hours > 23.9 && hours <= 24, 'إيقاف 24 ساعة');
        r = await send(fresh, victims[3]);
        assert.equal(r.reviewFlagged, false, 'مراجعة واحدة لكل نافذة');
        assert.equal(await Violation.countDocuments({ user: fresh, type: 'money_request' }), 1);

        // ═══ حساب قديم: مراجعة بلا إيقاف ═══
        for (const v of victims.slice(0, 3)) r = await send(veteran, v);
        assert.equal(r.reviewFlagged, true);
        assert.equal(r.paused, false);
        u = await User.findById(veteran).lean();
        assert.ok(!u.restrictions?.messagingRestricted, 'القديم لا يُوقف تلقائياً');

        // ═══ لا يغلب تقييد مشرف أشدّ ═══
        await User.updateOne({ _id: veteran }, { $set: {
            'restrictions.messagingRestricted': true, 'restrictions.messagingRestrictedLevel': 'all',
            'restrictions.messagingRestrictedUntil': new Date(Date.now() + 864e5 * 3), 'restrictions.restrictionReason': 'admin'
        } });
        assert.equal(await money.pauseNewChats(veteran, 'test'), false);
        assert.equal((await User.findById(veteran).lean()).restrictions.restrictionReason, 'admin');
        await User.updateOne({ _id: veteran }, { $unset: { restrictions: 1 } });

        // ═══ بلاغات الاحتيال: بلا طلب مسجَّل لا شيء، ومعه بلاغان = إيقاف ═══
        const clean = await mk('clean', 200);
        for (const v of victims.slice(0, 2)) {
            await Report.create({ type: 'user', reportedBy: v, reportedUser: clean, category: 'fraud' });
        }
        assert.equal((await money.onFraudReport(clean)).paused, false, 'بلاغان بلا طلب أموال لا يوقفان');
        const asker = await mk('asker', 200);
        await send(asker, victims[0]);
        await Report.create({ type: 'user', reportedBy: victims[0], reportedUser: asker, category: 'fraud' });
        assert.equal((await money.onFraudReport(asker)).paused, false, 'بلاغ واحد');
        await Report.create({ type: 'user', reportedBy: victims[1], reportedUser: asker, category: 'fraud' });
        assert.equal((await money.onFraudReport(asker)).paused, true, 'بلاغان من شخصين');

        // ═══ تنبيه المستلم: kind money مستقل عن تنبيه الحسابات الخارجية، مرة كل 12 ساعة ═══
        const conv = new mongoose.Types.ObjectId();
        const n1 = await notice.createExternalPromoNotice(conv, fresh, [fresh, victims[0]], { kind: 'money', refMessageId: conv });
        assert.ok(n1);
        const body = JSON.parse(n1.content);
        assert.equal(body.kind, 'money');
        assert.equal(body.forUser, String(victims[0]));
        assert.match(body.textAr, /لا ترسل أموالاً/);
        assert.equal(await notice.createExternalPromoNotice(conv, fresh, [fresh, victims[0]], { kind: 'money' }), null, 'هدوء 12 ساعة');
        assert.ok(await notice.createExternalPromoNotice(conv, fresh, [fresh, victims[0]]), 'تنبيه الحسابات الخارجية مستقل');
        assert.equal(await notice.createExternalPromoNotice(conv, fresh, [fresh, victims[0]]), null);
        assert.equal(await Message.countDocuments({ conversation: conv }), 2);

        // ═══ اللوحة ═══
        let list = await call('GET', '/api/admin/money-requests?days=7', { user: admin });
        assert.equal(list.status, 200, JSON.stringify(list.body));
        assert.equal(list.body.data.items[0].user.name, 'fresh', 'الأكثر أشخاصاً أولاً');
        assert.equal(list.body.data.items[0].recipients, 4);
        const det = await call('GET', `/api/admin/money-requests/user/${fresh}`, { user: admin });
        assert.equal(det.body.data.items.length, 5);
        assert.equal((await call('POST', `/api/admin/money-requests/user/${fresh}/review`, { user: admin, json: { result: 'bad' } })).status, 400);
        const rev = await call('POST', `/api/admin/money-requests/user/${fresh}/review`, { user: admin, json: { result: 'scam' } });
        assert.equal(rev.body.data.updated, 5);
        list = await call('GET', '/api/admin/money-requests?days=7', { user: admin });
        assert.ok(!list.body.data.items.some(i => i.user?.name === 'fresh'), 'المراجَع يخرج من «لم تُراجَع»');
        list = await call('GET', '/api/admin/money-requests?days=7&status=all', { user: admin });
        assert.ok(list.body.data.items.some(i => i.user?.name === 'fresh'));
    } finally {
        server?.close();
        await mongoose.disconnect();
        mongod.kill();
    }
});
