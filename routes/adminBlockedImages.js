// لوحة التحكم — 🛡️ الصور الممنوعة (كشف العُري، utils/nudity) — أدمن فقط
//   GET   /api/admin/blocked-images/stats        { pending, last24h }
//   GET   /api/admin/blocked-images?status=&page= القائمة (مع المستخدم وعدد محاولاته خلال 7 أيام)
//   GET   /api/admin/blocked-images/:id/image     الصورة (مصادَقة — الملفات خارج /uploads)
//   PATCH /api/admin/blocked-images/:id          { status: confirmed | false_positive | pending }

const express = require('express');
const mongoose = require('mongoose');
const fs = require('fs');
const router = express.Router();

const { protect, adminOnly } = require('../middleware/auth');
const BlockedImage = require('../models/BlockedImage');
const { blockedFilePath } = require('../utils/nudity');
const { getFullUrl } = require('./mobile/helpers');

router.use(protect, adminOnly);

const fail = (res, error) => {
    console.error('خطأ في الصور الممنوعة (أدمن):', error);
    res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
};
const validId = (req, res, next) => (mongoose.isValidObjectId(req.params.id)
    ? next()
    : res.status(400).json({ success: false, message: 'معرّف غير صالح' }));

router.get('/stats', async (req, res) => {
    try {
        const [pending, last24h, confirmed, falsePositive] = await Promise.all([
            BlockedImage.countDocuments({ status: 'pending' }),
            BlockedImage.countDocuments({ createdAt: { $gt: new Date(Date.now() - 86400000) } }),
            BlockedImage.countDocuments({ status: 'confirmed' }),
            BlockedImage.countDocuments({ status: 'false_positive' })
        ]);
        res.json({ success: true, data: { pending, last24h, confirmed, falsePositive } });
    } catch (error) { fail(res, error); }
});

router.get('/', async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = 30;
        const filter = {};
        if (['pending', 'confirmed', 'false_positive'].includes(req.query.status)) filter.status = req.query.status;
        if (req.query.userId && mongoose.isValidObjectId(req.query.userId)) filter.user = new mongoose.Types.ObjectId(req.query.userId);
        const [items, total] = await Promise.all([
            BlockedImage.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
                .populate('user', 'name profileImage isActive accountStatus suspension')
                .populate('reviewedBy', 'name').lean(),
            BlockedImage.countDocuments(filter)
        ]);
        // محاولات كل مستخدم خلال 7 أيام — من يكرّر هو المهمّ
        // ⚠️ حساب حُذف بعد المنع: populate يعيد null — كان String(null) = "null" يُسقط الصفحة كلها (BSONError)
        const userIds = [...new Set(items.map(i => i.user?._id).filter(Boolean).map(String))]
            .map(id => new mongoose.Types.ObjectId(id));
        const attempts = userIds.length ? await BlockedImage.aggregate([
            { $match: { user: { $in: userIds }, createdAt: { $gt: new Date(Date.now() - 7 * 86400000) } } },
            { $group: { _id: '$user', n: { $sum: 1 } } }
        ]) : [];
        const attemptMap = new Map(attempts.map(a => [String(a._id), a.n]));
        res.json({
            success: true,
            data: {
                items: items.map(i => ({
                    ...i,
                    hasImage: !!i.file,
                    file: undefined,
                    user: i.user ? { ...i.user, profileImage: getFullUrl(i.user.profileImage) } : null,
                    attempts7d: (i.user && attemptMap.get(String(i.user._id))) || 1
                })),
                total, page, pages: Math.ceil(total / limit)
            }
        });
    } catch (error) { fail(res, error); }
});

// 🔗 ملخّص مستخدم: الأعداد بحالاتها، آخر 7 أيام، والمنع القائم
router.get('/user/:userId/summary', async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.userId)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const user = new mongoose.Types.ObjectId(req.params.userId);
        const [byStatus, last7] = await Promise.all([
            BlockedImage.aggregate([{ $match: { user } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
            BlockedImage.countDocuments({ user, createdAt: { $gte: new Date(Date.now() - 7 * 86400000) }, status: { $ne: 'false_positive' } })
        ]);
        const counts = Object.fromEntries(byStatus.map(b => [b._id, b.n]));
        const u = await require('../models/User').findById(user).select('storyBan restrictions.photoBlocked restrictions.photoBlockedUntil').lean();
        const now = new Date();
        res.json({
            success: true,
            data: {
                total: byStatus.reduce((a, b) => a + b.n, 0),
                pending: counts.pending || 0, confirmed: counts.confirmed || 0, falsePositive: counts.false_positive || 0,
                last7,
                storyBanUntil: u?.storyBan?.until && new Date(u.storyBan.until) > now ? u.storyBan.until : null,
                photoBlockedUntil: u?.restrictions?.photoBlocked && (!u.restrictions.photoBlockedUntil || new Date(u.restrictions.photoBlockedUntil) > now)
                    ? (u.restrictions.photoBlockedUntil || 'permanent') : null
            }
        });
    } catch (error) { fail(res, error); }
});

router.get('/:id/image', validId, async (req, res) => {
    try {
        const item = await BlockedImage.findById(req.params.id).select('file').lean();
        const file = item && blockedFilePath(item.file);
        if (!file || !fs.existsSync(file)) return res.status(404).json({ success: false, message: 'الملف غير موجود' });
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.type('image/jpeg');
        fs.createReadStream(file).pipe(res);
    } catch (error) { fail(res, error); }
});

router.patch('/:id', validId, async (req, res) => {
    try {
        const status = req.body?.status;
        if (!['pending', 'confirmed', 'false_positive'].includes(status)) {
            return res.status(400).json({ success: false, message: 'حالة غير صالحة' });
        }
        const item = await BlockedImage.findByIdAndUpdate(req.params.id, {
            $set: { status, reviewedBy: status === 'pending' ? null : req.user._id, reviewedAt: status === 'pending' ? null : new Date() }
        }, { returnDocument: 'after' }).lean();
        if (!item) return res.status(404).json({ success: false, message: 'غير موجود' });
        // 🔗 «عُري فعلاً» ← مخالفة بدليلها + تصعيد الحساب (مرة لكل صورة؛ التراجع لا يلغي التصعيد)
        let escalated = false;
        if (status === 'confirmed' && item.user) {
            try {
                escalated = await require('../utils/nudity/escalation').onConfirmed(item, req.user._id);
            } catch (e) {
                console.error('⚠️ تصعيد الصورة المؤكّدة:', e.message);
            }
        }
        // ⏸ القصة المحجوبة تُظهَر أو تُحذف، وصورة الملف تُوضع عند «خطأ في الكشف» (utils/nudity/review.js)
        let outcome = {};
        try {
            outcome = await require('../utils/nudity/review').onReviewed(item, status);
        } catch (e) {
            console.error('⚠️ تنفيذ قرار المراجعة:', e.message);
        }
        res.json({ success: true, data: { _id: item._id, status: item.status, escalated, ...outcome } });
    } catch (error) { fail(res, error); }
});

module.exports = router;
