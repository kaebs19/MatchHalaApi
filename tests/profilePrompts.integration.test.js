// اختبار تكامل أسئلة التعارف: القائمة، الحفظ، الفلاتر، والظهور في ملف المستخدم
// node --test tests/profilePrompts.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27097;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'prompts-test-'));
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

test('أسئلة التعارف', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/promptstest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const mk = (name) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date() }).then(r => r.insertedId);
    const me = await mk('me');
    const other = await mk('other');
    const app = express();
    app.use(express.json());
    app.use('/api/mobile', require('../routes/mobile/profilePrompts'));
    app.use('/api/mobile', require('../routes/mobile/users'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/mobile`;

    const list = await call('GET', '/profile-prompts', { user: me });
    assert.equal(list.status, 200);
    assert.ok(list.body.data.prompts.length >= 10);
    assert.deepEqual(list.body.data.mine, []);

    const ok = await call('PUT', '/profile-prompts', { user: me, json: { prompts: [
        { key: 'laugh', answer: 'النكت السخيفة' }, { key: 'food', answer: 'الكبسة' }
    ] } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.data.mine[0].question, 'أكثر شي يضحكني…');

    assert.equal((await call('PUT', '/profile-prompts', { user: me, json: { prompts: [
        { key: 'laugh', answer: 'a' }, { key: 'laugh', answer: 'b' }] } })).status, 400, 'سؤال مكرّر');
    assert.equal((await call('PUT', '/profile-prompts', { user: me, json: { prompts: [{ key: 'nope', answer: 'a' }] } })).status, 400);
    assert.equal((await call('PUT', '/profile-prompts', { user: me, json: { prompts: [{ key: 'laugh', answer: 'x'.repeat(151) }] } })).status, 400);
    assert.equal((await call('PUT', '/profile-prompts', { user: me, json: { prompts: [
        { key: 'a', answer: '1' }, { key: 'b', answer: '2' }, { key: 'c', answer: '3' }, { key: 'd', answer: '4' }] } })).status, 400);
    const blocked = await call('PUT', '/profile-prompts', { user: me, json: { prompts: [{ key: 'talkAbout', answer: 'ضيفني سناب abc_123' }] } });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.code, 'PROMPT_TEXT_BLOCKED');
    assert.equal((await call('GET', '/profile-prompts', { user: me })).body.data.mine.length, 2, 'المرفوض لا يمسّ المحفوظ');

    const profile = await call('GET', `/users/${me}/profile`, { user: other });
    assert.equal(profile.status, 200, JSON.stringify(profile.body).slice(0, 300));
    const prompts = profile.body.data?.user?.prompts ?? profile.body.data?.prompts ?? profile.body.user?.prompts;
    assert.ok(Array.isArray(prompts), JSON.stringify(Object.keys(profile.body.data || {})));
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].answer, 'الكبسة');

    // 🛡️ المشرف يحذف جواباً
    const adminMw = require('../middleware/auth');
    adminMw.adminOnly = (req, res, next) => next();
    const admin = express();
    admin.use(express.json());
    admin.use('/api/users', require('../routes/users'));
    const adminServer = admin.listen(0);
    const adminBase = `http://127.0.0.1:${adminServer.address().port}/api/users`;
    require('../services/pushNotificationService').sendNotificationToUser = async () => ({});
    const del = await new Promise((resolve) => {
        const r = http.request(`${adminBase}/${me}/prompts/food`, { method: 'DELETE', headers: { 'x-test-user': String(other) } }, (res) => {
            let d = ''; res.on('data', c => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) }));
        });
        r.end();
    });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.deepEqual((await call('GET', '/profile-prompts', { user: me })).body.data.mine.map(p => p.key), ['laugh']);
    adminServer.close();

    // المسح
    assert.equal((await call('PUT', '/profile-prompts', { user: me, json: { prompts: [] } })).status, 200);
    assert.deepEqual((await call('GET', '/profile-prompts', { user: me })).body.data.mine, []);
});

test.after(async () => {
    server?.close();
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    fs.rmSync(dbPath, { recursive: true, force: true });
});
