// اختبار تكامل صور «مركز البلاغات» وحذف المحادثة والحسابات المحذوفة (١٨ ديسمبر)
// node --test tests/supportImages.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27098;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'support-img-test-'));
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

async function call(method, url, { user, json, form } = {}) {
    const headers = { 'x-test-user': String(user) };
    let body;
    if (json) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await fetch(base + url, { method, headers, body });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = text; }
    return { status: res.status, body: parsed, res };
}

async function pngBlob() {
    const sharp = require('sharp');
    const buf = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: '#7c3aed' } }).png().toBuffer();
    return new Blob([buf], { type: 'image/png' });
}

test('صور مركز البلاغات + حذف المحادثة + الحسابات المحذوفة', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/supportimgtest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const SupportThread = require('../models/SupportThread');
    const support = require('../utils/supportThread');
    const supportImages = require('../utils/supportImages');
    const mk = (name) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date() }).then(r => r.insertedId);
    const u = await mk('u');
    const admin = await mk('admin');
    const gone = await mk('gone');
    const gone2 = await mk('gone2');

    const app = express();
    app.use(express.json());
    app.use('/api/mobile', require('../routes/mobile/support'));
    app.use('/api/admin/support', require('../routes/adminSupport'));
    app.get('/api/support-image/:file', supportImages.serve);
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api`;

    // بلا محادثة ← لا ردّ بصورة
    let form = new FormData();
    form.append('image', await pngBlob(), 'a.png');
    assert.equal((await call('POST', '/mobile/support/messages', { user: u, form })).status, 404);

    // المشرف يردّ بصورة بلا نصّ ← push بـ «📷 صورة»
    form = new FormData();
    form.append('image', await pngBlob(), 'a.png');
    let r = await call('POST', `/admin/support/${u}/messages`, { user: admin, form });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const teamMsg = r.body.data.message;
    assert.ok(teamMsg.image?.url.startsWith('/api/support-image/sup-'));
    assert.equal(teamMsg.image.width, 1600, 'تُصغَّر إلى 1600');
    assert.equal(teamMsg.text, support.IMAGE_PLACEHOLDER, 'النسخ القديمة ترى نصّاً');
    assert.equal(teamMsg.caption, '');
    assert.match(pushed.at(-1).n.body, /📷 صورة/);

    // الرابط الموقَّع يعمل، والمعدَّل لا
    const img = await fetch(`http://127.0.0.1:${server.address().port}${teamMsg.image.url}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    const bad = await fetch(`http://127.0.0.1:${server.address().port}${teamMsg.image.url.replace(/t=[0-9a-f]/, 't=z')}`);
    assert.equal(bad.status, 403);

    // المستخدم يردّ بصورة + تعليق، وJSON القديم ما زال يعمل
    form = new FormData();
    form.append('text', 'هذا الدليل');
    form.append('image', await pngBlob(), 'shot.png');
    r = await call('POST', '/mobile/support/messages', { user: u, form });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.data.message.caption, 'هذا الدليل');
    assert.ok(r.body.data.message.image.url);
    await new Promise(res => setTimeout(res, 3100));
    r = await call('POST', '/mobile/support/messages', { user: u, json: { text: 'نصّ فقط' } });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.message.image, null);

    // ملف ليس صورة ← 400
    await new Promise(res => setTimeout(res, 3100));
    form = new FormData();
    form.append('image', new Blob([Buffer.from('not an image')], { type: 'image/png' }), 'x.png');
    assert.equal((await call('POST', '/mobile/support/messages', { user: u, form })).status, 400);

    // حذف المحادثة: تختفي عن المستخدم وتبقى للمشرف، وتعود مع رسالة جديدة من الفريق
    assert.ok((await call('GET', '/mobile/support/summary', { user: u })).body.data.thread);
    assert.equal((await call('DELETE', '/mobile/support', { user: u })).status, 200);
    assert.equal((await call('GET', '/mobile/support/summary', { user: u })).body.data.thread, null);
    assert.equal((await call('GET', '/mobile/support', { user: u })).body.data.messages.length, 0);
    assert.equal((await call('GET', `/admin/support/${u}`, { user: admin })).body.data.messages.length, 3, 'المشرف يرى السجلّ كاملاً');
    await new Promise(res => setTimeout(res, 5));
    await call('POST', `/admin/support/${u}/messages`, { user: admin, json: { text: 'ردّ جديد' } });
    const after = (await call('GET', '/mobile/support', { user: u })).body.data.messages;
    assert.deepEqual(after.map(m => m.text), ['ردّ جديد']);
    assert.equal((await call('GET', '/mobile/support/summary', { user: u })).body.data.thread.unread, 1);

    // الحسابات المحذوفة: purgeUser (مسار الحذف) والمكتشفة في القائمة كلاهما يختفي
    await support.postTeamText(gone, 'x', { image: await supportImages.store(await (async () => {
        const p = path.join(os.tmpdir(), `t-${Date.now()}.png`);
        fs.writeFileSync(p, Buffer.from(await (await pngBlob()).arrayBuffer()));
        return p;
    })()) });
    const goneFile = (await SupportThread.findOne({ user: gone }).lean()).messages[0].image.file;
    assert.ok(fs.existsSync(path.join(supportImages.DIR, goneFile)));
    await support.postUserText(gone2, 'مرحبا');
    await User.deleteOne({ _id: gone });
    await support.purgeUser(gone);
    assert.ok(!fs.existsSync(path.join(supportImages.DIR, goneFile)), 'صورته حُذفت');
    assert.equal((await call('GET', '/admin/support?filter=unread', { user: admin })).body.data.unreadThreads, 1, 'gone2 ينتظر ردّاً');
    await User.deleteOne({ _id: gone2 });   // حُذف بلا cleanup
    let list = (await call('GET', '/admin/support', { user: admin })).body.data;
    assert.deepEqual(list.threads.map(t => t.userId), [String(u)]);
    await new Promise(res => setTimeout(res, 50));
    assert.equal(await SupportThread.countDocuments({ userDeleted: true }), 2, 'المكتشف يُعلَّم');
    list = (await call('GET', '/admin/support?filter=unread', { user: admin })).body.data;
    assert.equal(list.unreadThreads, 0, 'عدّاد «بانتظار ردّ» بلا المحذوفين');

    // تنظيف ملفات الاختبار
    for (const t of await SupportThread.find().lean()) for (const m of t.messages) if (m.image?.file) supportImages.removeFile(m.image.file);
});

test.after(async () => {
    server?.close();
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    fs.rmSync(dbPath, { recursive: true, force: true });
});
