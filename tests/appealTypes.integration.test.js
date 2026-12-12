// اختبار تكامل: الاعتراض على «تنبيه» و«إخفاء الحساب» يُقبل (كان enum يرفضهما بـ 500)
// node --test tests/appealTypes.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27098;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'appeal-test-'));
let mongod, server, base;

const auth = require('../middleware/auth');
auth.protect = async (req, res, next) => {
    const User = require('../models/User');
    req.user = await User.findById(req.headers['x-test-user']);
    if (!req.user) return res.status(401).json({ success: false });
    next();
};
auth.adminOnly = (req, res, next) => next();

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

test('أنواع الاعتراض', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/appealtest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const Appeal = require('../models/Appeal');
    const mk = (name, extra = {}) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date(), ...extra }).then(r => r.insertedId);

    const app = express();
    app.use(express.json());
    app.use('/api/appeals', require('../routes/appeals'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;

    try {
        // تنبيه (من بطاقة «فريق هلا» والإشعار الرسمي في iOS)
        const warned = await mk('warned');
        let r = await call('POST', '/api/appeals', { user: warned, json: { reason: 'لم أخالف', actionType: 'warning' } });
        assert.ok(r.status < 300, `warning → ${r.status} ${JSON.stringify(r.body)}`);
        assert.equal((await Appeal.findOne({ user: warned })).actionType, 'warning');

        // إخفاء صريح (شريط الحساب المخفي في iOS يرسل actionType: hide)
        const hidden1 = await mk('hidden1');
        r = await call('POST', '/api/appeals', { user: hidden1, json: { reason: 'أرجو المراجعة', actionType: 'hide' } });
        assert.ok(r.status < 300, `hide → ${r.status} ${JSON.stringify(r.body)}`);
        const a1 = await Appeal.findOne({ user: hidden1 });
        assert.equal(a1.actionType, 'hide');
        assert.equal(a1.appealType, 'hide');

        // إخفاء ضمني: بلا actionType ومخفي غير موقوف
        const hidden2 = await mk('hidden2', { hidden: { isHidden: true, hiddenUntil: new Date(Date.now() + 86400000) } });
        r = await call('POST', '/api/appeals', { user: hidden2, json: { reason: 'أرجو المراجعة' } });
        assert.ok(r.status < 300, `implicit hide → ${r.status} ${JSON.stringify(r.body)}`);
        assert.equal((await Appeal.findOne({ user: hidden2 })).actionType, 'hide');

        // الأنواع القديمة كما هي، والمجهول يُرفض
        const susp = await mk('susp');
        r = await call('POST', '/api/appeals', { user: susp, json: { reason: 'x', actionType: 'suspension' } });
        assert.ok(r.status < 300, `suspension → ${r.status}`);
        const odd = await mk('odd');
        r = await call('POST', '/api/appeals', { user: odd, json: { reason: 'x', actionType: 'nonsense' } });
        assert.ok(r.status >= 400, `nonsense → ${r.status}`);
    } finally {
        server.close();
        await mongoose.disconnect();
        mongod.kill();
    }
});
