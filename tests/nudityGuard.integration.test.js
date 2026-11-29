// اختبار تكامل كشف العُري (utils/nudity): الخدمة الحقيقية (nsfwjs/WASM) + mongod مؤقت.
// node --test tests/nudityGuard.integration.test.js   (يُتخطّى إن لم يتوفر mongod)
// لا صور حساسة في الاختبار: «المنع» يُختبر بعتبة منخفضة جداً على صورة عادية.

process.env.NSFW_PORT = '5199';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const mongoose = require('mongoose');

const hasMongod = spawnSync('which', ['mongod']).status === 0;
const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'nudity-test-'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nudity-img-'));
let mongod;

const nudity = require('../utils/nudity');

const health = () => new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: 5199, path: '/health' }, (res) => { res.resume(); resolve(res.statusCode === 200); })
        .on('error', () => resolve(false));
});

async function makeImage(name) {
    const p = path.join(tmp, name);
    await require('sharp')({ create: { width: 400, height: 300, channels: 3, background: '#3a6ea5' } }).jpeg().toFile(p);
    return p;
}

test('كشف العُري: تمرير، منع، وفشل مفتوح', { skip: !hasMongod && 'mongod غير متوفر' }, async (t) => {
    mongod = spawn('mongod', ['--dbpath', dbPath, '--port', '27098', '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
        try { await mongoose.connect('mongodb://127.0.0.1:27098/nuditytest', { serverSelectionTimeoutMS: 300 }); break; }
        catch { await new Promise(r => setTimeout(r, 200)); }
    }
    nudity.startService();
    for (let i = 0; i < 60 && !(await health()); i++) await new Promise(r => setTimeout(r, 500));
    assert.ok(await health(), 'الخدمة لم تجهز');
    const userId = new mongoose.Types.ObjectId();
    const BlockedImage = require('../models/BlockedImage');

    await t.test('صورة عادية تمرّ', async () => {
        const img = await makeImage('plain.jpg');
        const r = await nudity.checkImageFile(img);
        assert.equal(r.checked, true);
        assert.equal(r.nude, false);
        assert.ok(r.scores.neutral > 0.5 || r.scores.drawing > 0.5, JSON.stringify(r.scores));
        assert.equal(await nudity.blockIfNude({ filePath: img, userId, source: 'story' }), null);
        assert.ok(fs.existsSync(img), 'الصورة المسموحة لا تُحذف');
    });

    await t.test('فوق العتبة: تُمنع وتُحفظ للمراجعة', async () => {
        process.env.NSFW_BLOCK_THRESHOLD = '0.000001';
        const img = await makeImage('flagged.jpg');
        const refusal = await nudity.blockIfNude({ filePath: img, userId, source: 'profile' });
        delete process.env.NSFW_BLOCK_THRESHOLD;
        assert.equal(refusal.status, 422);
        assert.equal(refusal.body.code, 'IMAGE_NUDITY_BLOCKED');
        assert.ok(!fs.existsSync(img), 'المرفوع يُحذف');
        const doc = await BlockedImage.findOne({ user: userId }).lean();
        assert.equal(doc.source, 'profile');
        assert.equal(doc.status, 'pending');
        const saved = nudity.blockedFilePath(doc.file);
        assert.ok(saved && fs.existsSync(saved), 'نسخة المراجعة محفوظة');
        fs.unlinkSync(saved);
    });

    await t.test('تعليق للمراجعة: القصة لا تُرفض، و«خطأ في الكشف» يُظهرها أو يضع صورة الملف، و«عُري فعلاً» يحذفها', async () => {
        require('../services/pushNotificationService').sendNotificationToUser = async () => {};
        const User = require('../models/User');
        const Story = require('../models/Story');
        const review = require('../utils/nudity/review');
        const owner = (await User.collection.insertOne({ name: 'رامي', email: 'r@t.t', isActive: true, createdAt: new Date() })).insertedId;

        process.env.NSFW_BLOCK_THRESHOLD = '0.000001';
        const img = await makeImage('held.jpg');
        const held = await nudity.blockIfNude({ filePath: img, userId: owner, source: 'story', hold: true });
        const profImg = await makeImage('prof.jpg');
        await nudity.blockIfNude({ filePath: profImg, userId: owner, source: 'profile' });
        delete process.env.NSFW_BLOCK_THRESHOLD;
        assert.equal(held.held, true);
        assert.ok(fs.existsSync(img), 'ملف القصة المعلّقة يبقى لتُنشر');

        // القصة المحجوبة ← «خطأ في الكشف» يُظهرها
        const s1 = await Story.create({ user: owner, kind: 'image', imageUrl: '/x.jpg', expiresAt: new Date(Date.now() + 864e5), heldAt: new Date(), heldReason: 'nudity' });
        const item1 = await BlockedImage.findByIdAndUpdate(held.blockedImageId, { $set: { story: s1._id } }, { returnDocument: 'after' }).lean();
        assert.deepEqual(await review.onReviewed(item1, 'false_positive'), { released: true, applied: null });
        const after1 = await Story.findById(s1._id).lean();
        assert.equal(after1.heldAt, null);
        assert.equal(after1.heldReason, null);

        // قصة أخرى ← «عُري فعلاً» يحذفها
        const s2 = await Story.create({ user: owner, kind: 'text', text: 'x', expiresAt: new Date(Date.now() + 864e5), heldAt: new Date(), heldReason: 'nudity' });
        assert.deepEqual(await review.onReviewed({ ...item1, story: s2._id }, 'confirmed'), { removed: true });
        assert.equal((await Story.findById(s2._id).lean()).status, 'removed');

        // صورة الملف ← توضع مرة واحدة
        const prof = await BlockedImage.findOne({ user: owner, source: 'profile' }).lean();
        const r1 = await review.onReviewed(prof, 'false_positive');
        assert.equal(r1.applied, 'applied');
        const u = await User.findById(owner).lean();
        assert.ok(u.profileImage, 'صُوّرت صورة الملف');
        const r2 = await review.onReviewed(await BlockedImage.findById(prof._id).lean(), 'false_positive');
        assert.equal(r2.applied, null, 'لا توضع مرتين');
        // تنظيف ملفات المعالجة
        for (const k of ['original', 'medium', 'thumbnail']) {
            const f = path.join(__dirname, '..', String(u.profileImage).replace('original', k));
            try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
        }
        try { fs.unlinkSync(path.join(__dirname, '..', u.profileImage)); } catch (e) { /* ignore */ }
        for (const d of await BlockedImage.find({ user: owner }).lean()) {
            const f = nudity.blockedFilePath(d.file);
            if (f) try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
        }
    });

    await t.test('تحذير بدل التعليق: 409 بلا تسجيل، ثم «متأكد» يُنشر ويُسجَّل، و«عُري فعلاً» يزيله من الملف', async () => {
        require('../services/pushNotificationService').sendNotificationToUser = async () => {};
        const User = require('../models/User');
        const review = require('../utils/nudity/review');
        const owner = (await User.collection.insertOne({ name: 'سلمى', email: 's@t.t', isActive: true, createdAt: new Date() })).insertedId;
        process.env.NSFW_BLOCK_THRESHOLD = '0.000001';

        const first = await makeImage('warn1.jpg');
        const warning = await nudity.blockIfNude({ filePath: first, userId: owner, source: 'profile', warn: true });
        assert.equal(warning.status, 409);
        assert.equal(warning.body.code, 'IMAGE_NUDITY_WARNING');
        assert.match(warning.body.message, /حظر حسابك وجهازك/);
        assert.ok(!fs.existsSync(first), 'المرفوع قبل التأكيد يُحذف');
        assert.equal(await BlockedImage.countDocuments({ user: owner }), 0, 'لا سجلّ قبل التأكيد');

        const second = await makeImage('warn2.jpg');
        const ok = await nudity.blockIfNude({ filePath: second, userId: owner, source: 'profile', warn: true, confirmed: true });
        const gal = await makeImage('warn3.jpg');
        const okGal = await nudity.blockIfNude({ filePath: gal, userId: owner, source: 'gallery', warn: true, confirmed: true });
        delete process.env.NSFW_BLOCK_THRESHOLD;
        assert.equal(ok.published, true);
        assert.ok(fs.existsSync(second), 'المؤكَّد يبقى ليُنشر');
        const rec = await BlockedImage.findById(ok.blockedImageId).lean();
        assert.equal(rec.publishedAfterWarning, true);
        assert.equal(rec.status, 'pending');

        // نُشرت (كما يفعل المسار) ثم قرار المشرف
        await BlockedImage.updateOne({ _id: ok.blockedImageId }, { $set: { publishedImage: '/uploads/profiles/w.jpg' } });
        await BlockedImage.updateOne({ _id: okGal.blockedImageId }, { $set: { publishedImage: '/uploads/gallery/g.jpg' } });
        await User.updateOne({ _id: owner }, { $set: {
            profileImage: '/uploads/profiles/w.jpg',
            photos: [{ original: '/uploads/gallery/g.jpg', order: 1 }, { original: '/uploads/gallery/keep.jpg', order: 2 }]
        } });
        // «خطأ في الكشف» لا يضعها مرة ثانية
        assert.equal((await review.onReviewed(await BlockedImage.findById(ok.blockedImageId).lean(), 'false_positive')).applied, null);
        assert.deepEqual(await review.onReviewed(await BlockedImage.findById(ok.blockedImageId).lean(), 'confirmed'), { removed: true });
        assert.deepEqual(await review.onReviewed(await BlockedImage.findById(okGal.blockedImageId).lean(), 'confirmed'), { removed: true });
        const u = await User.findById(owner).lean();
        assert.equal(u.profileImage, null);
        assert.deepEqual(u.photos.map(p => p.original), ['/uploads/gallery/keep.jpg']);
        // غيّرها صاحبها بعدها ← لا تُمسّ صورته الجديدة
        await User.updateOne({ _id: owner }, { $set: { profileImage: '/uploads/profiles/new.jpg' } });
        assert.deepEqual(await review.onReviewed(await BlockedImage.findById(ok.blockedImageId).lean(), 'confirmed'), { removed: false });
        for (const d of await BlockedImage.find({ user: owner }).lean()) {
            const f = nudity.blockedFilePath(d.file);
            if (f) try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
        }
        try { fs.unlinkSync(second); fs.unlinkSync(gal); } catch (e) { /* ignore */ }
    });

    await t.test('مطفأ أو الخدمة غائبة: يمرّ بلا فحص', async () => {
        const img = await makeImage('off.jpg');
        process.env.NSFW_CHECK = '0';
        assert.deepEqual(await nudity.checkImageFile(img), { checked: false, nude: false });
        delete process.env.NSFW_CHECK;
        const saved = process.env.NSFW_PORT;
        // مسار الملف غير موجود ← خطأ داخلي ← يمرّ (لا يعطّل النشر)
        const r = await nudity.checkImageFile(path.join(tmp, 'missing.jpg'));
        assert.equal(r.checked, false);
        process.env.NSFW_PORT = saved;
    });

    await t.test('اسم ملف بمسار ملتوٍ مرفوض', () => {
        assert.equal(nudity.blockedFilePath('../../etc/passwd'), null);
        assert.equal(nudity.blockedFilePath('a/b.jpg'), null);
    });
});

test.after(async () => {
    await mongoose.disconnect().catch(() => {});
    if (mongod) { const exited = new Promise(r => mongod.once('exit', r)); mongod.kill(); await exited; }
    fs.rmSync(dbPath, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
    // الخدمة ابنة لهذه العملية — تموت معها (disconnect)
    setTimeout(() => process.exit(0), 300).unref();
});
