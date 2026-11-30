// اختبار تكامل القصص التفاعلية: الاستطلاع، «اسألني»، والجمهور (الأصدقاء فقط)
// node --test tests/storyInteractive.integration.test.js
// يشغّل mongod مؤقتاً (مجلد مؤقت، منفذ 27099) — يُتخطّى إن لم يتوفر mongod محلياً.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const PORT = 27099;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'story-test-'));
let mongod;

// المستخدم الحالي يُختار بترويسة x-test-user بدل التوكن
const auth = require('../middleware/auth');
auth.protect = async (req, res, next) => {
    const User = require('../models/User');
    req.user = await User.findById(req.headers['x-test-user']);
    if (!req.user) return res.status(401).json({ success: false });
    next();
};

const mongoose = require('mongoose');
const express = require('express');

let server, base, User, Friendship, ids = {};

function call(method, url, { user, json, form } = {}) {
    return new Promise((resolve, reject) => {
        const headers = { 'x-test-user': String(user) };
        let body = null;
        if (json) { body = Buffer.from(JSON.stringify(json)); headers['content-type'] = 'application/json'; }
        if (form) {
            const boundary = '----t' + Date.now();
            const parts = [];
            for (const [k, v] of Object.entries(form)) {
                if (Buffer.isBuffer(v)) {
                    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`), v, Buffer.from('\r\n'));
                } else {
                    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
                }
            }
            parts.push(Buffer.from(`--${boundary}--\r\n`));
            body = Buffer.concat(parts);
            headers['content-type'] = `multipart/form-data; boundary=${boundary}`;
        }
        if (body) headers['content-length'] = body.length;
        const req = http.request(base + url, { method, headers }, (res) => {
            let data = '';
            res.on('data', c => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: (() => { try { return data ? JSON.parse(data) : null; } catch { return data; } })() }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('القصص التفاعلية والجمهور', { skip: !hasMongod && 'mongod غير متوفر' }, async (t) => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/storytest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    User = require('../models/User');
    Friendship = require('../models/Friendship');
    const mk = (name) => User.collection.insertOne({ name, email: `${name}@t.t`, isActive: true, blockedUsers: [], createdAt: new Date() }).then(r => r.insertedId);
    ids.owner = await mk('owner');
    ids.friend = await mk('friend');
    ids.stranger = await mk('stranger');
    await Friendship.create({ requester: ids.owner, recipient: ids.friend, status: 'accepted' });

    const app = express();
    app.use(express.json());
    app.use('/api/mobile', require('../routes/mobile/storyHighlights'));
    app.use('/api/mobile', require('../routes/mobile/stories'));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/api/mobile`;

    const png = await require('sharp')({ create: { width: 64, height: 64, channels: 3, background: '#a33' } }).png().toBuffer();
    const pollJSON = JSON.stringify({ question: 'قهوة أم شاي؟', options: ['قهوة', 'شاي'], x: 0.5, y: 0.6, size: 0.7 });

    await t.test('نشر قصة باستطلاع و«اسألني» للجميع', async () => {
        const r = await call('POST', '/stories', { user: ids.owner, form: {
            image: png, poll: pollJSON, askBox: JSON.stringify({ prompt: 'اسألني أي شيء', x: 0.5, y: 0.3, size: 0.7 })
        } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        const s = r.body.data.story;
        assert.deepEqual(s.poll.counts, [0, 0]);
        assert.equal(s.askBox.prompt, 'اسألني أي شيء');
        assert.equal(s.audience, 'everyone');
        ids.storyPoll = s._id;
    });

    await t.test('نصّ ترويج في الاستطلاع يرفض القصة', async () => {
        const r = await call('POST', '/stories', { user: ids.owner, form: {
            image: png, poll: JSON.stringify({ question: 'ضيفني سناب abc_123', options: ['نعم', 'لا'], x: 0.5, y: 0.5, size: 0.6 })
        } });
        assert.equal(r.status, 422);
        assert.equal(r.body.code, 'STORY_TEXT_BLOCKED');
    });

    await t.test('استطلاع ناقص يُرفض', async () => {
        const r = await call('POST', '/stories', { user: ids.owner, form: {
            image: png, poll: JSON.stringify({ question: 'س', options: ['أ'], x: 0.5, y: 0.5, size: 0.6 })
        } });
        assert.equal(r.status, 400);
    });

    await t.test('قصة للأصدقاء فقط', async () => {
        const r = await call('POST', '/stories', { user: ids.owner, form: { image: png, audience: 'friends' } });
        assert.equal(r.status, 201);
        assert.equal(r.body.data.story.audience, 'friends');
        ids.storyFriends = r.body.data.story._id;
    });

    await t.test('الغريب لا يرى قصة الأصدقاء، والصديق يراها', async () => {
        const s1 = await call('GET', `/users/${ids.owner}/stories`, { user: ids.stranger });
        assert.deepEqual(s1.body.data.stories.map(s => s._id), [ids.storyPoll]);
        const s2 = await call('GET', `/users/${ids.owner}/stories`, { user: ids.friend });
        assert.equal(s2.body.data.stories.length, 2);
        // قبل التصويت: بلا أعداد
        const poll = s2.body.data.stories.find(s => s._id === ids.storyPoll).poll;
        assert.equal(poll.counts, undefined);
        assert.equal(poll.myVote, null);

        const st = await call('POST', '/stories/status', { user: ids.stranger, json: { userIds: [String(ids.owner)] } });
        assert.equal(st.body.data.statuses[String(ids.owner)].count, 1);
        const sf = await call('POST', '/stories/status', { user: ids.friend, json: { userIds: [String(ids.owner)] } });
        assert.equal(sf.body.data.statuses[String(ids.owner)].count, 2);

        const v = await call('POST', `/stories/${ids.storyFriends}/view`, { user: ids.stranger });
        assert.equal(v.status, 404);
        const v2 = await call('POST', `/stories/${ids.storyFriends}/view`, { user: ids.friend });
        assert.equal(v2.status, 200);
    });

    await t.test('التصويت مرة واحدة والأعداد بعده', async () => {
        const a = await call('POST', `/stories/${ids.storyPoll}/poll`, { user: ids.stranger, json: { option: 1 } });
        assert.equal(a.status, 200);
        assert.deepEqual(a.body.data, { counts: [0, 1], myVote: 1 });
        const again = await call('POST', `/stories/${ids.storyPoll}/poll`, { user: ids.stranger, json: { option: 0 } });
        assert.deepEqual(again.body.data, { counts: [0, 1], myVote: 1 });
        const b = await call('POST', `/stories/${ids.storyPoll}/poll`, { user: ids.friend, json: { option: 0 } });
        assert.deepEqual(b.body.data.counts, [1, 1]);
        const own = await call('POST', `/stories/${ids.storyPoll}/poll`, { user: ids.owner, json: { option: 0 } });
        assert.equal(own.status, 400);
        const after = await call('GET', `/users/${ids.owner}/stories`, { user: ids.stranger });
        const p = after.body.data.stories[0].poll;
        assert.deepEqual(p.counts, [1, 1]);
        assert.equal(p.myVote, 1);
        const mine = await call('GET', `/users/${ids.owner}/stories`, { user: ids.owner });
        assert.deepEqual(mine.body.data.stories.find(s => s._id === ids.storyPoll).poll.counts, [1, 1]);
    });

    await t.test('الردّ على قصة الأصدقاء ممنوع للغريب', async () => {
        const { buildStoryRef } = require('../utils/storyReply');
        assert.equal(await buildStoryRef(ids.storyFriends, ids.owner, ids.stranger), null);
        assert.ok(await buildStoryRef(ids.storyFriends, ids.owner, ids.friend));
    });

    await t.test('المشاهدون: علامة «صديق» لصاحب القصة المشترك', async () => {
        await User.collection.updateOne({ _id: ids.owner }, { $set: { isPremium: true, premiumExpiresAt: new Date(Date.now() + 864e5) } });
        await call('POST', `/stories/${ids.storyPoll}/view`, { user: ids.stranger });
        await call('POST', `/stories/${ids.storyPoll}/view`, { user: ids.friend });
        const r = await call('GET', `/stories/${ids.storyPoll}/viewers`, { user: ids.owner });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        const byName = Object.fromEntries(r.body.data.viewers.map(v => [v.viewer.name, v.viewer.isFriend]));
        assert.deepEqual(byName, { friend: true, stranger: false });
    });

    await t.test('الأرشيف: archive=1 وحده يُحفظ بعد الانتهاء، ورابط موقَّع، وإعادة نشر وحذف', async () => {
        const Story = require('../models/Story');
        const { endStory } = require('../utils/storySweeper');
        await User.collection.updateOne({ _id: ids.stranger }, { $set: { isPremium: true, premiumExpiresAt: new Date(Date.now() + 864e5) } });
        const keep = await call('POST', '/stories', { user: ids.stranger, form: { image: png, archive: '1' } });
        const skip = await call('POST', '/stories', { user: ids.stranger, form: { image: png } });
        const txt = await call('POST', '/stories/text', { user: ids.stranger, json: { text: 'مرحبا', background: 2, archive: true } });
        const gone = await call('POST', '/stories', { user: ids.stranger, form: { image: png, archive: '1' } });
        for (const r of [keep, skip, txt, gone]) assert.equal(r.status, 201, JSON.stringify(r.body));
        await call('DELETE', `/stories/${gone.body.data.story._id}`, { user: ids.stranger });   // حذفها بنفسه ← لا أرشيف
        for (const r of [keep, skip, txt]) await endStory(await Story.findById(r.body.data.story._id), 'expired');

        const list = await call('GET', '/stories/archive', { user: ids.stranger });
        assert.equal(list.status, 200);
        assert.equal(list.body.data.total, 2);
        assert.deepEqual(list.body.data.stories.map(x => x._id).sort(), [keep.body.data.story._id, txt.body.data.story._id].sort());
        const img = list.body.data.stories.find(x => x._id === keep.body.data.story._id);
        const rel = img.imageUrl.replace(/^https?:\/\/[^/]+/, '').replace('/api/mobile', '');
        const ok = await call('GET', rel, { user: 'none' });
        assert.equal(ok.status, 200);
        const forged = await call('GET', rel.replace(/t=[0-9a-f]+/, 't=' + '0'.repeat(32)), { user: 'none' });
        assert.equal(forged.status, 403);
        // غيري لا يرى أرشيفي
        const other = await call('GET', '/stories/archive', { user: ids.friend });
        assert.equal(other.body.data.total, 0);

        const re = await call('POST', `/stories/archive/${keep.body.data.story._id}/repost`, { user: ids.stranger, json: {} });
        assert.equal(re.status, 201, JSON.stringify(re.body));
        assert.ok(re.body.data.story.imageUrl.includes('/uploads/ephemeral/'));

        const del = await call('POST', '/stories/archive/delete', { user: ids.stranger, json: { ids: [keep.body.data.story._id] } });
        assert.deepEqual(del.body.data.deleted, [keep.body.data.story._id]);
        assert.equal((await call('GET', rel, { user: 'none' })).status, 404);
        const all = await call('POST', '/stories/archive/delete', { user: ids.stranger, json: { all: true } });
        assert.equal(all.body.data.deleted.length, 1);
        assert.equal((await call('GET', '/stories/archive', { user: ids.stranger })).body.data.total, 0);
        await call('DELETE', `/stories/${re.body.data.story._id}`, { user: ids.stranger });
    });

    await t.test('المميّزة: إنشاء من نشطة ومؤرشفة، الجمهور، الحجب، الحظر، والحذف', async () => {
        const Story = require('../models/Story');
        const { endStory } = require('../utils/storySweeper');
        const u = ids.friend;   // مالك المجموعة (صديق owner، غريب عن stranger)
        const pub = await call('POST', '/stories', { user: u, form: { image: png } });           // بلا archive
        const fr = await call('POST', '/stories', { user: u, form: { image: png, audience: 'friends', archive: '1' } });
        const txt = await call('POST', '/stories/text', { user: u, json: { text: 'نص', background: 1 } });
        const [a, b, c] = [pub, fr, txt].map(r => r.body.data.story._id);

        const bad = await call('POST', '/stories/highlights', { user: u, json: { title: 'ضيفني سناب abc_123', storyIds: [a] } });
        assert.equal(bad.status, 422);
        const notMine = await call('POST', '/stories/highlights', { user: ids.stranger, json: { title: 'سرقة', storyIds: [a] } });
        assert.equal(notMine.status, 400);

        const cr = await call('POST', '/stories/highlights', { user: u, json: { title: 'صيف', storyIds: [a, b, c] } });
        assert.equal(cr.status, 201, JSON.stringify(cr.body));
        const hid = cr.body.data.highlight._id;
        assert.equal(cr.body.data.highlight.count, 3);
        // التثبيت يعلّم النشطة للأرشيف ← تبقى صورتها بعد الانتهاء
        assert.equal((await Story.findById(a).lean()).ownerArchive, true);
        for (const id of [a, b, c]) await endStory(await Story.findById(id), 'expired');

        const forStranger = await call('GET', `/users/${u}/highlights`, { user: ids.stranger });
        assert.equal(forStranger.body.data.highlights[0].count, 2);   // «الأصدقاء» مخفية عنه
        const forFriend = await call('GET', `/users/${u}/highlights`, { user: ids.owner });
        assert.equal(forFriend.body.data.highlights[0].count, 3);
        const open = await call('GET', `/stories/highlights/${hid}`, { user: ids.stranger });
        assert.equal(open.status, 200);
        const img = open.body.data.stories.find(x => x._id === a).imageUrl.replace(/^https?:\/\/[^/]+/, '').replace('/api/mobile', '');
        assert.equal((await call('GET', img, { user: 'none' })).status, 200);

        // الحجب بالبلاغات يُخفيها عن الآخرين ويبقيها لصاحبها
        await Story.updateOne({ _id: a }, { $set: { heldAt: new Date() } });
        assert.equal((await call('GET', `/users/${u}/highlights`, { user: ids.stranger })).body.data.highlights[0].count, 1);
        const mine = await call('GET', '/stories/highlights/me', { user: u });
        assert.equal(mine.body.data.highlights[0].count, 3);
        await Story.updateOne({ _id: a }, { $set: { heldAt: null } });

        // الحظر: لا شيء
        await User.collection.updateOne({ _id: u }, { $set: { blockedUsers: [ids.stranger] } });
        assert.equal((await call('GET', `/users/${u}/highlights`, { user: ids.stranger })).body.data.highlights.length, 0);
        assert.equal((await call('GET', `/stories/highlights/${hid}`, { user: ids.stranger })).status, 404);
        await User.collection.updateOne({ _id: u }, { $set: { blockedUsers: [] } });

        // تعديل الاسم والترتيب
        const ed = await call('PATCH', `/stories/highlights/${hid}`, { user: u, json: { title: 'صيف ٢٠٢٦', storyIds: [c, a] } });
        assert.equal(ed.status, 200);
        assert.deepEqual(ed.body.data.highlight.storyIds, [c, a]);

        // الحذف من الأرشيف يُخرجها من المجموعة، وآخر قصة ← المجموعة تُحذف
        await call('POST', '/stories/archive/delete', { user: u, json: { ids: [c] } });
        assert.deepEqual((await call('GET', '/stories/highlights/me', { user: u })).body.data.highlights[0].storyIds, [a]);
        await call('POST', '/stories/archive/delete', { user: u, json: { ids: [a] } });
        assert.equal((await call('GET', '/stories/highlights/me', { user: u })).body.data.highlights.length, 0);

        // الحدّ: 3 للمجاني
        const s2 = await call('POST', '/stories', { user: u, form: { image: png } });
        const sid = s2.body.data.story._id;
        for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/stories/highlights', { user: u, json: { title: 'م' + i, storyIds: [sid] } })).status, 201);
        const over = await call('POST', '/stories/highlights', { user: u, json: { title: 'زائدة', storyIds: [sid] } });
        assert.equal(over.status, 429);
        assert.equal(over.body.code, 'HIGHLIGHT_LIMIT');
        // حذف القصة النشطة بيد صاحبها ← تخرج من كل المجموعات
        await call('DELETE', `/stories/${sid}`, { user: u });
        assert.equal((await call('GET', '/stories/highlights/me', { user: u })).body.data.highlights.length, 0);
        const { purgeUser } = require('../utils/storyArchive');
        await purgeUser(u);
        require('fs').rmSync(require('../utils/storyArchive').ARCHIVE_DIR, { recursive: true, force: true });
    });

    await t.test('أرشفة الآن: تختفي عن الآخرين وتبقى في أرشيفي بصورتها، وغيري لا يؤرشف قصتي', async () => {
        const st = await call('POST', '/stories', { user: ids.stranger, form: { image: png } });   // بلا archive=1
        const id = st.body.data.story._id;
        assert.equal((await call('POST', `/stories/${id}/archive-now`, { user: ids.friend })).status, 404);
        const r = await call('POST', `/stories/${id}/archive-now`, { user: ids.stranger });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal((await call('GET', `/users/${ids.stranger}/stories`, { user: ids.friend })).body.data.stories.length, 0);
        const arch = await call('GET', '/stories/archive', { user: ids.stranger });
        const item = arch.body.data.stories.find(x => x._id === id);
        assert.ok(item && item.imageUrl, JSON.stringify(arch.body).slice(0, 600));
        await call('POST', '/stories/archive/delete', { user: ids.stranger, json: { ids: [id] } });
    });

    await t.test('الإحصاءات: النشطة حيّة، والمنتهية من لقطتها بعد حذف المشاهدات، والردود تُعدّ', async () => {
        const Story = require('../models/Story');
        const StoryView = require('../models/StoryView');
        const { endStory } = require('../utils/storySweeper');
        const { countReply } = require('../utils/storyInsights');
        const a = (await call('POST', '/stories', { user: ids.stranger, form: { image: png } })).body.data.story._id;
        const b = (await call('POST', '/stories', { user: ids.stranger, form: { image: png, archive: '1' } })).body.data.story._id;
        await call('POST', `/stories/${a}/view`, { user: ids.friend });
        await call('POST', `/stories/${a}/react`, { user: ids.friend, json: { emoji: '🔥' } });
        await call('POST', `/stories/${b}/view`, { user: ids.friend });
        await call('POST', `/stories/${b}/view`, { user: ids.owner });
        countReply({ story: b }, '❓ سؤال\nجواب');
        countReply({ story: b }, 'هلا');
        await new Promise(r => setTimeout(r, 100));
        await endStory(await Story.findById(b), 'expired');
        assert.equal(await StoryView.countDocuments({ story: b }), 0);

        const r = await call('GET', '/stories/insights?days=7', { user: ids.stranger });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        const byId = Object.fromEntries(r.body.data.stories.map(s => [s._id, s]));
        assert.equal(byId[a].state, 'live');
        assert.equal(byId[a].views, 1);
        assert.deepEqual(byId[a].reactionsByEmoji, [{ emoji: '🔥', count: 1 }]);
        assert.equal(byId[b].state, 'archived');
        assert.equal(byId[b].views, 2);
        assert.equal(byId[b].viewsByHour.reduce((x, y) => x + y, 0), 2);
        assert.equal(byId[b].replies, 2);
        assert.equal(byId[b].askAnswers, 1);
        assert.ok(byId[b].imageUrl.includes('/stories/archive/'));
        assert.equal(r.body.data.daily.length, 7);
        assert.ok(r.body.data.summary.views >= 3);
        // غيري لا يرى إحصاءاتي
        const other = await call('GET', '/stories/insights?days=7', { user: ids.friend });
        assert.ok(!other.body.data.stories.some(s => s._id === a || s._id === b));
        await call('DELETE', `/stories/${a}`, { user: ids.stranger });
        await call('POST', '/stories/archive/delete', { user: ids.stranger, json: { ids: [b] } });
    });

    await t.test('🧩 اختبار ومنزلق وعدّ تنازلي: النشر، الإخفاء قبل الجواب، مرة واحدة، والتذكير', async () => {
        require('../services/pushNotificationService').sendNotificationToUser = async () => ({ pushed: true });
        const endsAt = new Date(Date.now() + 3600 * 1000).toISOString();
        const r = await call('POST', '/stories', { user: ids.owner, form: {
            image: png,
            quiz: JSON.stringify({ question: 'عاصمة السعودية؟', options: ['جدة', 'الرياض', 'الدمام'], correct: 1, x: 0.5, y: 0.3, size: 0.7 }),
            slider: JSON.stringify({ question: 'كم تحب القهوة؟', emoji: '😍', x: 0.5, y: 0.6, size: 0.7 }),
            countdown: JSON.stringify({ title: 'المباراة', endsAt, x: 0.5, y: 0.8, size: 0.7 })
        } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        const id = r.body.data.story._id;
        assert.equal(r.body.data.story.quiz.correct, 1, 'صاحبها يرى الصحيح');
        assert.deepEqual(r.body.data.story.quiz.counts, [0, 0, 0]);

        // المشاهد قبل الجواب: لا صحيح ولا أعداد ولا متوسط
        const before = (await call('GET', `/users/${ids.owner}/stories`, { user: ids.stranger })).body.data.stories.find(s => s._id === id);
        assert.equal(before.quiz.correct, undefined);
        assert.equal(before.quiz.counts, undefined);
        assert.equal(before.quiz.myAnswer, null);
        assert.equal(before.slider.average, undefined);
        assert.equal(before.countdown.reminded, false);

        const q = await call('POST', `/stories/${id}/quiz`, { user: ids.stranger, json: { option: 0 } });
        assert.equal(q.status, 200, JSON.stringify(q.body));
        assert.deepEqual(q.body.data, { counts: [1, 0, 0], correct: 1, myAnswer: 0 });
        const q2 = await call('POST', `/stories/${id}/quiz`, { user: ids.stranger, json: { option: 1 } });
        assert.equal(q2.body.data.myAnswer, 0, 'لا يُغيَّر الجواب');
        assert.deepEqual(q2.body.data.counts, [1, 0, 0]);
        assert.equal((await call('POST', `/stories/${id}/quiz`, { user: ids.stranger, json: { option: 9 } })).status, 400);
        assert.equal((await call('POST', `/stories/${id}/quiz`, { user: ids.owner, json: { option: 1 } })).status, 400);

        const s1 = await call('POST', `/stories/${id}/slider`, { user: ids.stranger, json: { value: 1 } });
        const s2 = await call('POST', `/stories/${id}/slider`, { user: ids.friend, json: { value: 0.5 } });
        assert.equal(s1.body.data.average, 1);
        assert.equal(s2.body.data.average, 0.75);
        assert.equal(s2.body.data.count, 2);
        assert.equal((await call('POST', `/stories/${id}/slider`, { user: ids.friend, json: { value: 0 } })).body.data.average, 0.75);

        const rem = await call('POST', `/stories/${id}/countdown/remind`, { user: ids.stranger, json: { on: true } });
        assert.equal(rem.status, 200, JSON.stringify(rem.body));
        await call('POST', `/stories/${id}/countdown/remind`, { user: ids.stranger, json: { on: true } });
        const after = (await call('GET', `/users/${ids.owner}/stories`, { user: ids.stranger })).body.data.stories.find(s => s._id === id);
        assert.equal(after.countdown.reminded, true);
        assert.equal(after.quiz.correct, 1);
        assert.equal(after.slider.myValue, 1);
        const own = (await call('GET', '/stories/me', { user: ids.owner })).body.data.stories.find(s => s._id === id);
        assert.equal(own.countdown.reminders, 1, 'التذكير المكرّر لا يُعدّ مرتين');

        // الموعد يحلّ ← إشعار واحد
        const Reminder = require('../models/StoryCountdownReminder');
        await Reminder.updateMany({}, { $set: { endsAt: new Date(Date.now() - 1000) } });
        const { sweepCountdownReminders } = require('../utils/storyStickers');
        assert.equal(await sweepCountdownReminders(), 1);
        assert.equal(await sweepCountdownReminders(), 0, 'مرة واحدة');

        // نصّ محظور ← يُرفض، وإيموجي فيه حروف ← يُرفض
        const bad = await call('POST', '/stories', { user: ids.owner, form: { image: png,
            quiz: JSON.stringify({ question: 'ضيفني سناب abc_123', options: ['أ', 'ب'], correct: 0, x: 0.5, y: 0.5, size: 0.6 }) } });
        assert.equal(bad.status, 422);
        const badEmoji = await call('POST', '/stories', { user: ids.owner, form: { image: png,
            slider: JSON.stringify({ question: 'س', emoji: 'snap', x: 0.5, y: 0.5, size: 0.6 }) } });
        assert.equal(badEmoji.status, 400);
        const late = await call('POST', '/stories', { user: ids.owner, form: { image: png,
            countdown: JSON.stringify({ title: 'بعيد', endsAt: new Date(Date.now() + 40 * 86400000).toISOString(), x: 0.5, y: 0.5, size: 0.6 }) } });
        assert.equal(late.status, 400);
        await call('DELETE', `/stories/${id}`, { user: ids.owner });
    });

    await t.test('حذف دفعة: قصصي فقط، وقصة غيري تبقى', async () => {
        const other = await call('POST', '/stories', { user: ids.friend, form: { image: png } });
        const otherId = other.body.data.story._id;
        const r = await call('POST', '/stories/delete-batch', { user: ids.owner, json: { ids: [ids.storyPoll, ids.storyFriends, otherId, 'bad'] } });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(r.body.data.deleted.sort(), [String(ids.storyPoll), String(ids.storyFriends)].sort());
        const mine = await call('GET', '/stories/me', { user: ids.owner });
        assert.equal(mine.body.data.stories.length, 0);
        const theirs = await call('GET', '/stories/me', { user: ids.friend });
        assert.equal(theirs.body.data.stories.length, 1);
        const empty = await call('POST', '/stories/delete-batch', { user: ids.owner, json: { ids: [] } });
        assert.equal(empty.status, 400);
    });
});

test.after(async () => {
    server?.close();
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    // ملفات القصص المرفوعة أثناء الاختبار
    const dir = path.join(__dirname, '..', 'uploads', 'ephemeral');
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        if (f.startsWith('story-') && fs.statSync(path.join(dir, f)).mtimeMs > Date.now() - 120000) fs.unlinkSync(path.join(dir, f));
    }
    fs.rmSync(dbPath, { recursive: true, force: true });
});
