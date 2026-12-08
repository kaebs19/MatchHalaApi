// منع البلاغ عن موقوف/محظور، وعن مستخدم أبلغتُ عنه — GET /reports/status و POST /reports
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27098;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'report-guard-'));
let mongod, server, base;

const auth = require('../middleware/auth');
auth.protect = async (req, res, next) => {
    const User = require('../models/User');
    req.user = await User.findById(req.headers['x-test-user']);
    if (!req.user) return res.status(401).json({ success: false });
    next();
};
const pushSvc = require('../services/pushNotificationService');
pushSvc.sendNotificationToUser = async () => {};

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

test('حارس البلاغ', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/reportguard`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const mk = (name, extra = {}) => User.collection.insertOne({ name, email: `${name}@test.com`, isActive: true, blockedUsers: [], createdAt: new Date(), ...extra }).then(r => r.insertedId);
    const me = await mk('me');
    const bad = await mk('bad');
    const suspended = await mk('suspended', { isActive: false, suspension: { isSuspended: true } });
    const hidden = await mk('hidden', { isActive: false });

    const app = express();
    app.use(express.json());
    app.use('/api/mobile', require('../routes/mobile/reports'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api`;

    try {
        const status = async (id) => (await call('GET', `/mobile/reports/status/${id}`, { user: me })).body.data;

        assert.deepEqual(await status(bad), { canReport: true, state: 'ok' });
        assert.equal((await status(suspended)).state, 'unavailable');
        assert.equal((await status(hidden)).state, 'unavailable');
        assert.equal((await status(me)).canReport, false, 'لا بلاغ عن النفس');

        const r = await call('POST', '/mobile/reports', { user: me, json: { reportedUser: String(suspended), reason: 'spam' } });
        assert.equal(r.status, 409);
        assert.equal(r.body.code, 'REPORT_TARGET_UNAVAILABLE');

        const first = await call('POST', '/mobile/reports', { user: me, json: { reportedUser: String(bad), reason: 'spam' } });
        assert.equal(first.status, 201, JSON.stringify(first.body));
        const s = await status(bad);
        assert.equal(s.canReport, false);
        assert.equal(s.state, 'already_reported');
        assert.ok(s.reportedAt);

        // بعد إغلاق البلاغ خلال 24 ساعة ← مهلة
        await require('../models/Report').updateMany({ reportedBy: me }, { $set: { status: 'resolved' } });
        assert.equal((await status(bad)).state, 'cooldown');
    } finally {
        server.close();
        await mongoose.disconnect();
        mongod.kill();
    }
});
