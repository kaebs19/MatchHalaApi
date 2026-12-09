// نصّ الرسالة لا يصل إشعار الجوال إلا لمن فعّل «messageText»
// node --test tests/messagePushPrivacy.integration.test.js   (يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27113;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pushpriv-test-'));
let mongod;

const sent = [];
require('../config/firebase').sendToDevice = async (token, notification, data) => {
    sent.push({ notification, data });
    return { success: true };
};
const mongoose = require('mongoose');
const push = require('../services/pushNotificationService');
const prefs = require('../config/notificationPreferences');

test('إخفاء نصّ الرسالة في الإشعار', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/pushpriv`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    const User = require('../models/User');
    const me = (await User.collection.insertOne({ name: 'me', email: 'me@t.t', isActive: true, deviceToken: 'tok', createdAt: new Date() })).insertedId;
    const conv = new mongoose.Types.ObjectId();
    const SECRET = 'كلام خاص جداً';
    const send = async (text, options) => {
        sent.length = 0;
        const r = await push.sendNewMessageNotification(me, 'نادين', text, conv, null, null, null, options);
        assert.equal(r.pushed, true);
        assert.equal(sent.length, 1);
        return sent[0];
    };

    // الافتراضي: مخفيّ، ولا أثر للنصّ في أي حقل
    let p = await send(SECRET, { isText: true });
    assert.equal(p.notification.title, 'نادين');
    assert.equal(p.notification.body, 'رسالة جديدة');
    assert.ok(!JSON.stringify(p).includes(SECRET));

    p = await send(`↩️ ردّ على قصتك: ${SECRET}`, { isText: true, data: { storyReply: '1' } });
    assert.equal(p.notification.body, '↩️ ردّ على قصتك');
    assert.ok(!JSON.stringify(p).includes(SECRET));

    // نوع الوسائط ونصوص الألعاب كما هي
    assert.equal((await send('📷 صورة', undefined)).notification.body, '📷 صورة');

    sent.length = 0;
    await push.sendNotificationToUser(me, { title: 'فريق هلا', body: SECRET }, { type: 'support_message' }, false);
    assert.equal(sent[0].notification.body, 'رسالة جديدة');

    // المفتاح: الافتراضي مطفأ في الردّ، وتفعيله يعيد النصّ
    assert.equal(prefs.withDefaults({}).messageText, false);
    await User.updateOne({ _id: me }, { $set: prefs.buildUpdate({ messageText: true }) });
    assert.equal((await send(SECRET, { isText: true })).notification.body, SECRET);
});

test.after(async () => {
    try { const c = await require('../utils/redisClient').getClient(); await c?.quit(); } catch (_) {}
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    fs.rmSync(dbPath, { recursive: true, force: true });
});
