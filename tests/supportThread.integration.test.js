// اختبار تكامل محادثة «فريق هلا»: رسالة الاستلام، النتيجة مرة واحدة، ردّ المستخدم وحدوده، ولوحة المشرف
// node --test tests/supportThread.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27097;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'support-test-'));
let mongod, server, base;

const auth = require('../middleware/auth');
auth.protect = async (req, res, next) => {
    const User = require('../models/User');
    req.user = await User.findById(req.headers['x-test-user']);
    if (!req.user) return res.status(401).json({ success: false });
    next();
};
auth.adminOnly = (req, res, next) => next();
// لا push في الاختبار
const pushSvc = require('../services/pushNotificationService');
const pushed = [];
const realSend = pushSvc.sendNotificationToUser;
pushSvc.sendNotificationToUser = async (userId, n, data) => { pushed.push({ userId, n, data }); };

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

test('محادثة فريق هلا', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/supporttest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const support = require('../utils/supportThread');
    const mk = (name) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date() }).then(r => r.insertedId);
    const reporter = await mk('reporter');
    const bad = await mk('مخالف');
    const stranger = await mk('stranger');
    const adminId = await mk('admin');

    const app = express();
    app.use(express.json());
    app.use('/api/mobile', require('../routes/mobile/support'));
    app.use('/api/admin/support', require('../routes/adminSupport'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api`;

    // بلا بلاغ: لا محادثة، ولا يستطيع المستخدم فتحها
    assert.equal((await call('GET', '/mobile/support/summary', { user: reporter })).body.data.thread, null);
    assert.equal((await call('POST', '/mobile/support/messages', { user: stranger, json: { text: 'مرحبا' } })).body.code, 'SUPPORT_NO_THREAD');

    // الاستلام + تكراره لا يضيف رسالة ثانية
    const report = { _id: new mongoose.Types.ObjectId(), reportedBy: reporter, reportedUser: bad, category: 'harassment' };
    await support.postReportUpdate(report, 'received');
    await support.postReportUpdate(report, 'received');
    let sum = (await call('GET', '/mobile/support/summary', { user: reporter })).body.data.thread;
    assert.equal(sum.unread, 1);
    assert.equal(sum.lastMessage.kind, 'received');
    assert.match(sum.lastMessage.text, /مخالف/);
    assert.equal(sum.lastMessage.categoryLabel, 'تحرّش أو إزعاج');

    // بلاغ قديم بلا رسالة استلام ← نتيجته لا تفتح محادثة
    const oldReport = { _id: new mongoose.Types.ObjectId(), reportedBy: stranger, reportedUser: bad, category: 'spam' };
    await support.postReportUpdate(oldReport, 'reviewed');
    assert.equal((await call('GET', '/mobile/support/summary', { user: stranger })).body.data.thread, null);
    // …إلا ردّ المشرف المكتوب
    await support.postReportUpdate(oldReport, 'reviewed', { note: 'ملاحظة' });
    assert.deepEqual((await call('GET', '/mobile/support', { user: stranger })).body.data.messages.map(m => m.kind), ['text']);
    pushed.length = 0;

    // النتيجة مع ملاحظة المشرف ← رسالتان ونصّ عام بلا عقوبة
    await support.postReportUpdate(report, 'resolved', { note: 'شكراً، تعاملنا معه.', adminId });
    await support.postReportUpdate(report, 'resolved');
    let thread = (await call('GET', '/mobile/support', { user: reporter })).body.data;
    assert.deepEqual(thread.messages.map(m => m.kind), ['received', 'resolved', 'text']);
    assert.equal(thread.unread, 3);
    assert.doesNotMatch(thread.messages[1].text, /حظر|تعليق|إيقاف/);
    assert.equal(pushed.length, 1, 'push لنصّ المشرف وحده');

    await call('POST', '/mobile/support/read', { user: reporter });
    assert.equal((await call('GET', '/mobile/support/summary', { user: reporter })).body.data.thread.unread, 0);

    // ردّ المستخدم وحدوده
    assert.equal((await call('POST', '/mobile/support/messages', { user: reporter, json: { text: '  ' } })).status, 400);
    assert.equal((await call('POST', '/mobile/support/messages', { user: reporter, json: { text: 'x'.repeat(1001) } })).body.code, 'SUPPORT_TEXT_TOO_LONG');
    assert.equal((await call('POST', '/mobile/support/messages', { user: reporter, json: { text: 'شكراً لكم' } })).status, 201);
    assert.equal((await call('POST', '/mobile/support/messages', { user: reporter, json: { text: 'ثانية' } })).body.code, 'SUPPORT_TOO_FAST');

    // اللوحة: القائمة بغير المقروء، الفتح يصفّره، الردّ
    let list = (await call('GET', '/admin/support?filter=unread', { user: adminId })).body.data;
    assert.equal(list.unreadThreads, 1);
    assert.equal(list.threads[0].userId, String(reporter));
    assert.equal(list.threads[0].lastMessage.from, 'user');
    const opened = (await call('GET', `/admin/support/${reporter}`, { user: adminId })).body.data;
    assert.equal(opened.messages.length, 4);
    assert.equal((await call('GET', '/admin/support?filter=unread', { user: adminId })).body.data.unreadThreads, 0);
    assert.equal((await call('POST', `/admin/support/${reporter}/messages`, { user: adminId, json: { text: '' } })).status, 400);
    assert.equal((await call('POST', `/admin/support/${new mongoose.Types.ObjectId()}/messages`, { user: adminId, json: { text: 'x' } })).status, 404);
    assert.equal((await call('POST', `/admin/support/${reporter}/messages`, { user: adminId, json: { text: 'على الرحب' } })).status, 201);
    thread = (await call('GET', '/mobile/support', { user: reporter })).body.data;
    assert.equal(thread.messages.at(-1).text, 'على الرحب');
    assert.equal(thread.unread, 1);
    assert.equal(pushed.length, 2);

    // ⚖️ المخالف: التصعيد يكتب في محادثته، وعدة مستويات خلال دقيقة = رسالة واحدة بآخر مستوى
    const { escalateUser } = require('../middleware/escalation');
    await escalateUser(String(bad), 'رسائل مسيئة', 'admin');
    let badThread = (await call('GET', '/mobile/support', { user: bad })).body.data;
    assert.equal(badThread.messages.length, 1);
    assert.equal(badThread.messages[0].kind, 'penalty');
    assert.equal(badThread.messages[0].penalty.action, 'warn');
    assert.equal(badThread.messages[0].penalty.level, 1);
    assert.match(badThread.messages[0].text, /السبب: رسائل مسيئة/);
    // قرار المشرف لا يُوصف «تلقائياً»
    assert.match(badThread.messages[0].text, /فريق الإشراف/);
    assert.doesNotMatch(badThread.messages[0].text, /تلقائي|نظام الحماية/);
    assert.match(pushed.at(-1).n.title, /فريق الإشراف/);
    assert.doesNotMatch(badThread.messages[0].text, /reporter/);
    await escalateUser(String(bad), 'رسائل مسيئة', 'admin');
    await escalateUser(String(bad), 'رسائل مسيئة', 'admin');
    badThread = (await call('GET', '/mobile/support', { user: bad })).body.data;
    assert.equal(badThread.messages.length, 1, 'مدموجة');
    assert.equal(badThread.messages[0].penalty.action, 'restrict');
    assert.equal(badThread.messages[0].penalty.level, 3);
    assert.ok(badThread.messages[0].penalty.until, 'موعد الانتهاء');
    assert.match(badThread.messages[0].text, /قيّد فريق الإشراف/);
    // التصعيد التلقائي يبقى بنصّه
    const auto = await mk('auto');
    await escalateUser(String(auto), 'سبام', 'auto');
    const autoMsg = (await call('GET', '/mobile/support', { user: auto })).body.data.messages[0];
    assert.match(autoMsg.text, /نظام الحماية/);

    // حذف رسالة / قفل محادثة
    await support.postNotice(bad, 'message_removed', 'حذفنا رسالة لك');
    await support.postNotice(bad, 'conversation_locked', 'أُغلقت محادثة', { push: true });
    badThread = (await call('GET', '/mobile/support', { user: bad })).body.data;
    assert.deepEqual(badThread.messages.map(m => m.kind), ['penalty', 'message_removed', 'conversation_locked']);
    assert.equal(badThread.messages[1].penalty, null);
    // ويستطيع الردّ
    assert.equal((await call('POST', '/mobile/support/messages', { user: bad, json: { text: 'لم أقصد' } })).status, 201);

    // إشعارات الإشراف الأخرى تُنسخ من خدمة الإشعارات نفسها (حذف صورة/قصة/نبذة، تقييد…)
    const mod = await mk('mod');
    const wait = () => new Promise(r => setTimeout(r, 300));
    await realSend(String(mod), { title: '🗑️ حُذفت صورتك', body: 'حذف فريق الإشراف صورة العرض لمخالفتها السياسة.' }, { type: 'photo_removed' }); await wait();
    await realSend(String(mod), { title: '🗑️ حُذفت صورتك', body: 'حذف فريق الإشراف صورة العرض لمخالفتها السياسة.' }, { type: 'photo_removed' }); await wait();
    await realSend(String(mod), { title: '🗑️ حُذفت قصتك', body: 'حذف فريق هلا إحدى قصصك.' }, { type: 'story_removed' }); await wait();
    await realSend(String(mod), { title: '⚠️ تم حذف النبذة', body: 'نبذتك خالفت السياسة.' }, { type: 'warning' }); await wait();
    await realSend(String(mod), { title: '🔒 منع تغيير الصورة', body: 'لمدة 7 أيام.' }, { type: 'restriction' }); await wait();
    await realSend(String(mod), { title: 'إعجاب', body: 'أعجب بك أحدهم' }, { type: 'like' }); await wait();
    await realSend(String(mod), { title: 'تنبيه', body: 'تصعيد' }, { type: 'warning' }, true, { skipSupport: true }); await wait();
    const modThread = (await call('GET', '/mobile/support', { user: mod })).body.data.messages;
    assert.deepEqual(modThread.map(m => m.kind), ['moderation', 'moderation', 'penalty', 'penalty'], 'المكرّر والإعجاب وskipSupport لا تُنسخ');
    assert.match(modThread[0].text, /حُذفت صورتك\n/);
    assert.equal(modThread[2].penalty.action, 'warn');
    assert.equal(modThread[3].penalty.action, 'restrict');
    // التصعيد لا يتكرّر (postPenalty وحده)
    const esc = await mk('esc');
    pushSvc.sendNotificationToUser = realSend;
    await escalateUser(String(esc), 'سبام', 'admin'); await wait();
    assert.equal((await call('GET', '/mobile/support', { user: esc })).body.data.messages.length, 1);

    // الترويج الخارجي: المحاولات 1–4 لا تصل، والإيقاف عند الخامسة يصل بطاقة تقييد بموعدها، ولا يُدمج في رسالة التصعيد
    const { recordExternalPromoViolation } = require('../utils/externalPromotionDetector');
    for (let i = 0; i < 4; i++) await recordExternalPromoViolation(await User.findById(esc));
    await wait();
    assert.equal((await call('GET', '/mobile/support', { user: esc })).body.data.messages.length, 1, 'المحاولات لا تُنسخ');
    const res5 = await recordExternalPromoViolation(await User.findById(esc));
    assert.equal(res5.lockApplied, true);
    await wait();
    const escThread = (await call('GET', '/mobile/support', { user: esc })).body.data.messages;
    assert.equal(escThread.length, 2, 'رسالة الإيقاف مستقلة عن التصعيد');
    const pause = escThread[1];
    assert.equal(pause.penalty.action, 'restrict');
    assert.equal(pause.penalty.level, 0);
    assert.ok(pause.penalty.until);
    assert.match(pause.text, /أُوقف بدء محادثات جديدة/);
    assert.match(pause.text, /إن تكرّر/);
});

test.after(async () => {
    server?.close();
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    fs.rmSync(dbPath, { recursive: true, force: true });
});
