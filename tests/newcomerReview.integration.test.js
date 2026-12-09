// مراجعة الحسابات الجديدة: المخالفة الواحدة تُعدّ ولا تُخفي، الثانية أو الإشارة القوية ترفع، والاعتماد التلقائي
// node --test tests/newcomerReview.integration.test.js   (الجزء الأول صرف؛ الثاني يُتخطّى إن لم يتوفر mongod)

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const nr = require('../utils/newcomerReview');
const H = 3600 * 1000;

test('strikeChanges: القواعد', () => {
    const now = new Date();
    const young = new Date(now - 2 * H);
    const old = new Date(now - 30 * H);

    let c = nr.strikeChanges({ status: 'pending' }, young, { reason: 'ترويج' }, now);
    assert.equal(c.strikes, 1);
    assert.equal(c.status, undefined, 'مخالفة واحدة لا تُخفي');

    c = nr.strikeChanges({ status: 'pending', strikes: 1 }, young, { reason: 'ترويج' }, now);
    assert.equal(c.status, 'flagged', 'الثانية ترفع');
    assert.match(c.flaggedReason, /2 مخالفات/);

    c = nr.strikeChanges({ status: 'pending' }, young, { reason: 'بيانات دفع', strong: true }, now);
    assert.equal(c.status, 'flagged', 'الإشارة القوية ترفع فوراً');
    assert.equal(c.flaggedReason, 'بيانات دفع');

    assert.equal(nr.strikeChanges({ status: 'pending' }, old, { strong: true }, now), null, 'خارج اليوم الأول');
    assert.equal(nr.strikeChanges({ status: 'approved' }, young, { strong: true }, now), null);
    assert.equal(nr.strikeChanges({ status: 'rejected' }, young, {}, now), null);

    c = nr.strikeChanges({ status: 'flagged', strikes: 2 }, old, { reason: 'كلمات' }, now);
    assert.equal(c.needsReview, true, 'تكرار بعد الرفع');
    assert.equal(c.flaggedAt, now, 'يُخفى من جديد');
    assert.equal(c.status, undefined);
});

const hasMongod = spawnSync('which', ['mongod']).status === 0;

test('القاعدة: المسارات والاعتماد التلقائي', { skip: !hasMongod && 'mongod غير متوفر' }, async () => {
    const PORT = 27098;
    const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'newcomer-test-'));
    const mongoose = require('mongoose');
    const mongod = spawn('mongod', ['--dbpath', dbPath, '--port', String(PORT), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect(`mongodb://127.0.0.1:${PORT}/newcomertest`, { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    try {
        const User = require('../models/User');
        const mk = async (name, ageH, newcomer = { status: 'pending' }) => (await User.collection.insertOne({
            name: 'user' + name, email: `${name}@t.com`, isActive: true, createdAt: new Date(Date.now() - ageH * H), newcomer
        })).insertedId;
        const get = async (id) => (await User.findById(id).lean()).newcomer;

        // ═══ newcomerStrike: الأولى تُعدّ، الثانية ترفع ═══
        const a = await mk('a', 2);
        assert.equal(await nr.newcomerStrike(a, { reason: 'كلمات' }), false);
        assert.equal((await get(a)).status, 'pending');
        assert.equal((await get(a)).strikes, 1);
        assert.equal(await nr.newcomerStrike(a, { reason: 'كلمات' }), true);
        assert.equal((await get(a)).status, 'flagged');

        // ═══ مسار الترويج: بيانات الدفع وحدها ترفع، والترويج العادي يُعدّ ═══
        const { recordExternalPromoViolation } = require('../utils/externalPromotionDetector');
        const b = await mk('b', 2);
        let doc = await User.findById(b);
        await recordExternalPromoViolation(doc, null);
        assert.equal((await get(b)).status, 'pending', 'ترويج واحد لا يُخفي');
        const c = await mk('c', 2);
        doc = await User.findById(c);
        await recordExternalPromoViolation(doc, { categories: ['iban'] });
        assert.equal((await get(c)).status, 'flagged', 'بيانات دفع ترفع فوراً');

        // ═══ طلب أموال من شخصين في اليوم الأول ═══
        const money = require('../utils/moneyRequest');
        const d = await mk('d', 2);
        const v1 = await mk('v1', 500, { status: 'approved' });
        const v2 = await mk('v2', 500, { status: 'approved' });
        const send = (r) => money.recordMoneyRequest({ sender: d, recipient: r, text: 'حول لي', level: 'warn', categories: ['ask_money'] });
        await send(v1); await send(v1);
        assert.equal((await get(d)).status, 'pending', 'شخص واحد لا يكفي');
        await send(v2);
        assert.equal((await get(d)).status, 'flagged');
        assert.match((await get(d)).flaggedReason, /طلب أموال/);

        // ═══ الاعتماد التلقائي ═══
        const oldFlag = new Date(Date.now() - 4 * 24 * H);
        const e = await mk('e', 120, { status: 'flagged', flaggedAt: oldFlag, flaggedReason: 'ترويج' });
        const f = await mk('f', 120, { status: 'flagged', flaggedAt: oldFlag, needsReview: true });
        const g = await mk('g', 120, { status: 'flagged' });  // قديم بلا تاريخ
        const h = await mk('h', 10, { status: 'flagged', flaggedAt: new Date() }); // ما زال مخفياً
        const n = await nr.sweepFlaggedNewcomers({ batch: 2 });
        assert.equal(n, 2);
        assert.equal((await get(e)).status, 'approved');
        assert.equal((await get(e)).flaggedReason, 'ترويج', 'السبب يبقى للسجلّ');
        assert.equal((await get(f)).status, 'flagged', 'المتكرّر ينتظر المشرف');
        assert.equal((await get(g)).status, 'approved');
        assert.equal((await get(h)).status, 'flagged');

        // تكرار والحساب مرفوع ← needsReview
        await nr.newcomerStrike(h, { reason: 'كلمات' });
        assert.equal((await get(h)).needsReview, true);
        // بعد الاعتماد التلقائي لا يتأثر
        assert.equal(await nr.newcomerStrike(e, { reason: 'كلمات' }), false);
        assert.equal((await get(e)).status, 'approved');
    } finally {
        await mongoose.disconnect();
        mongod.kill();
    }
});
