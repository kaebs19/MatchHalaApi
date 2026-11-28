// لوحة التحكم — قصص البروفايل
//   GET    /api/admin/stories                 أحدث القصص (status=active|ended|all، reported=1، userId)
//   GET    /api/admin/stories/user/:userId    قصص مستخدم (النشطة + آخر 30 منتهية) + حالة المنع
//   GET    /api/admin/stories/:id/archived    صورة قصة مؤرشفة (مُبلَّغ عنها) — ?token= لأن <img> بلا هيدر
//   GET    /api/admin/stories/stats           أعداد «كل القصص» (محجوبة، مُبلَّغ عنها، نشطة، في المميّزة)
//   GET    /api/admin/stories/:id/owner-archive صورة قصة من أرشيف صاحبها (منتهية في المميّزة/الأرشيف)
//   DELETE /api/admin/stories/:id             حذف قصة نشطة أو منتهية (removed) — تخرج من المميّزة والأرشيف
//   POST   /api/admin/stories/:id/release     إظهار قصة حُجبت تلقائياً بالبلاغات (heldAt ← null)
//   POST   /api/admin/stories/bulk            { ids, action: remove|release } — حتى 100
//   POST   /api/admin/stories/ban/:userId     منع النشر { days 1…365, reason, removeActive }
//   DELETE /api/admin/stories/ban/:userId     رفع المنع
const express = require('express');
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const router = express.Router();

const { protect, adminOnly } = require('../middleware/auth');
const User = require('../models/User');
const Story = require('../models/Story');
const { endStory } = require('../utils/storySweeper');
const { EXPIRED_DIR } = require('../utils/disappearingMedia');
const pushService = require('../services/pushNotificationService');
const StoryHighlight = require('../models/StoryHighlight');
const storyArchive = require('../utils/storyArchive');

// إبلاغ صاحب القصة بإجراء المشرف — إشعار محفوظ + push. لا يُفشل الإجراء نفسه إن تعذّر.
const notifyStoryOwner = (userId, title, body, type) =>
    pushService.sendNotificationToUser(userId, { title, body }, { type })
        .catch(e => console.error('⚠️ إشعار القصة:', e.message));

const baseUrl = () => process.env.BASE_URL || 'https://matchhala.chathala.com';

const shape = (s) => ({
    _id: s._id,
    kind: s.kind || 'image',
    text: s.text || null,
    background: s.background || 0,
    imageUrl: s.imageUrl ? `${baseUrl()}${s.imageUrl}` : null,
    archivedUrl: s.archivedPath ? `/api/admin/stories/${s._id}/archived` : null,
    // ⭐ نسخة أرشيف صاحبها — ما يراه الناس في المميّزة بعد انتهاء القصة
    ownerArchiveUrl: s.ownerArchiveFile && !s.archiveRemovedAt ? `/api/admin/stories/${s._id}/owner-archive` : null,
    audience: s.audience || 'everyone',
    inHighlights: s.inHighlights || 0,
    status: s.status,
    viewCount: s.viewCount || 0,
    reportCount: s.reportCount || 0,
    heldAt: s.heldAt || null,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
    endedAt: s.endedAt,
    user: s.user && s.user._id ? {
        _id: s.user._id,
        name: s.user.name,
        profileImage: s.user.profileImage ? (String(s.user.profileImage).startsWith('http') ? s.user.profileImage : `${baseUrl()}${s.user.profileImage}`) : null
    } : undefined
});

// <img src> لا يرسل Authorization — التوكن من الهيدر أو ?token=. يُرجع true إن كان مشرفاً (وإلا ردّ بالخطأ)
async function imageAdminGuard(req, res) {
    const bearer = req.headers.authorization?.startsWith('Bearer') ? req.headers.authorization.split(' ')[1] : null;
    const token = bearer || req.query.token;
    if (!token) { res.status(401).json({ success: false, message: 'غير مصرح' }); return false; }
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const admin = await User.findById(decoded.id).select('role').lean();
        if (!admin || admin.role !== 'admin') { res.status(403).json({ success: false, message: 'صلاحيات غير كافية' }); return false; }
    } catch (e) {
        res.status(401).json({ success: false, message: 'توكن غير صالح' }); return false;
    }
    if (!mongoose.isValidObjectId(req.params.id)) { res.status(400).json({ success: false, message: 'معرّف غير صالح' }); return false; }
    return true;
}

router.get('/:id/owner-archive', async (req, res) => {
    try {
        if (!(await imageAdminGuard(req, res))) return;
        const story = await Story.findById(req.params.id).select('ownerArchiveFile').lean();
        const file = storyArchive.filePath(story?.ownerArchiveFile);
        if (!file || !fs.existsSync(file)) return res.status(404).json({ success: false, message: 'الملف غير موجود' });
        res.set('Cache-Control', 'private, no-store');
        return res.sendFile(file);
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// قبل protect: <img src> لا يرسل Authorization — التوكن من الهيدر أو ?token=
router.get('/:id/archived', async (req, res) => {
    try {
        const bearer = req.headers.authorization?.startsWith('Bearer') ? req.headers.authorization.split(' ')[1] : null;
        const token = bearer || req.query.token;
        if (!token) return res.status(401).json({ success: false, message: 'غير مصرح' });
        let admin;
        try {
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            admin = await User.findById(decoded.id).select('role').lean();
        } catch (e) {
            return res.status(401).json({ success: false, message: 'توكن غير صالح' });
        }
        if (!admin || admin.role !== 'admin') return res.status(403).json({ success: false, message: 'صلاحيات غير كافية' });
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });

        const story = await Story.findById(req.params.id).select('archivedPath').lean();
        if (!story?.archivedPath) return res.status(404).json({ success: false, message: 'لا يوجد أرشيف لهذه القصة' });
        const filePath = path.join(EXPIRED_DIR, path.basename(story.archivedPath));
        if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, message: 'الملف غير موجود في الأرشيف' });
        return res.sendFile(filePath);
    } catch (error) {
        console.error('خطأ في أرشيف القصة:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.use(protect, adminOnly);

router.get('/stats', async (req, res) => {
    try {
        const now = new Date();
        const highlighted = await StoryHighlight.distinct('stories');
        const live = { $or: [{ status: 'active', expiresAt: { $gt: now } }, { _id: { $in: highlighted } }] };
        const [held, reported, active] = await Promise.all([
            Story.countDocuments({ heldAt: { $ne: null }, status: { $in: ['active', 'expired'] }, ...live }),
            Story.countDocuments({ reportCount: { $gt: 0 }, ...live }),
            Story.countDocuments({ status: 'active', expiresAt: { $gt: now } })
        ]);
        res.json({ success: true, data: { held, reported, active, highlighted: highlighted.length } });
    } catch (error) {
        console.error('خطأ في أعداد القصص (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// 📊 إحصاءات القصص للمشرف — ?days=7|30|90 (التوقيت بالرياض للأيام والساعات)
router.get('/insights', async (req, res) => {
    try {
        const days = [7, 30, 90].includes(parseInt(req.query.days, 10)) ? parseInt(req.query.days, 10) : 30;
        const since = new Date(Date.now() - days * 86400000);
        const tz = 'Asia/Riyadh';
        const match = { createdAt: { $gte: since } };
        const BlockedImage = require('../models/BlockedImage');
        const [totals, daily, hours, top, posters, blocked, highlights] = await Promise.all([
            Story.aggregate([
                { $match: match },
                { $group: {
                    _id: null,
                    stories: { $sum: 1 },
                    posters: { $addToSet: '$user' },
                    views: { $sum: '$viewCount' },
                    reactions: { $sum: '$reactionCount' },
                    screenshots: { $sum: '$screenshotCount' },
                    replies: { $sum: { $ifNull: ['$replyCount', 0] } },
                    reported: { $sum: { $cond: [{ $gt: ['$reportCount', 0] }, 1, 0] } },
                    held: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$heldAt', null] }, null] }, 1, 0] } },
                    removed: { $sum: { $cond: [{ $eq: ['$status', 'removed'] }, 1, 0] } },
                    deletedByOwner: { $sum: { $cond: [{ $eq: ['$status', 'deleted'] }, 1, 0] } },
                    text: { $sum: { $cond: [{ $eq: ['$kind', 'text'] }, 1, 0] } },
                    friendsOnly: { $sum: { $cond: [{ $eq: ['$audience', 'friends'] }, 1, 0] } },
                    withPoll: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$poll.question', null] }, null] }, 1, 0] } },
                    withAsk: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$askBox.prompt', null] }, null] }, 1, 0] } },
                    archived: { $sum: { $cond: ['$ownerArchive', 1, 0] } }
                } },
                { $project: { _id: 0, stories: 1, posters: { $size: '$posters' }, views: 1, reactions: 1, screenshots: 1, replies: 1,
                    reported: 1, held: 1, removed: 1, deletedByOwner: 1, text: 1, friendsOnly: 1, withPoll: 1, withAsk: 1, archived: 1 } }
            ]).option({ maxTimeMS: 10000 }),
            Story.aggregate([
                { $match: match },
                { $group: {
                    _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tz } },
                    stories: { $sum: 1 }, posters: { $addToSet: '$user' }, views: { $sum: '$viewCount' }, reported: { $sum: { $cond: [{ $gt: ['$reportCount', 0] }, 1, 0] } }
                } },
                { $project: { _id: 0, date: '$_id', stories: 1, posters: { $size: '$posters' }, views: 1, reported: 1 } },
                { $sort: { date: 1 } }
            ]).option({ maxTimeMS: 10000 }),
            Story.aggregate([
                { $match: match },
                { $group: { _id: { $hour: { date: '$createdAt', timezone: tz } }, n: { $sum: 1 } } }
            ]).option({ maxTimeMS: 10000 }),
            Story.find(match).sort({ viewCount: -1 }).limit(8).populate('user', 'name profileImage').maxTimeMS(10000).lean(),
            Story.aggregate([
                { $match: match },
                { $group: { _id: '$user', stories: { $sum: 1 }, views: { $sum: '$viewCount' } } },
                { $sort: { stories: -1 } }, { $limit: 8 },
                { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'u', pipeline: [{ $project: { name: 1, profileImage: 1 } }] } },
                { $project: { _id: 0, userId: '$_id', stories: 1, views: 1, name: { $first: '$u.name' }, profileImage: { $first: '$u.profileImage' } } }
            ]).option({ maxTimeMS: 10000 }),
            BlockedImage.countDocuments({ source: 'story', createdAt: { $gte: since } }),
            StoryHighlight.estimatedDocumentCount()
        ]);

        // كل أيام الفترة (حتى الفارغة) بتوقيت الرياض
        const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
        const byDay = new Map(daily.map(d => [d.date, d]));
        const series = [];
        for (let i = days - 1; i >= 0; i--) {
            const date = fmt.format(new Date(Date.now() - i * 86400000));
            series.push(byDay.get(date) || { date, stories: 0, posters: 0, views: 0, reported: 0 });
        }
        const byHour = Array(24).fill(0);
        hours.forEach(h => { byHour[h._id] = h.n; });
        const t = totals[0] || { stories: 0, posters: 0, views: 0, reactions: 0, screenshots: 0, replies: 0, reported: 0, held: 0, removed: 0, deletedByOwner: 0, text: 0, friendsOnly: 0, withPoll: 0, withAsk: 0, archived: 0 };
        const absUrl = (p) => (p ? (String(p).startsWith('http') ? p : `${baseUrl()}${p}`) : null);

        res.json({
            success: true,
            data: {
                days,
                totals: { ...t, blockedNudity: blocked, highlights, avgViews: t.stories ? Math.round(t.views / t.stories) : 0 },
                daily: series,
                byHour,
                topStories: top.map(shape),
                topPosters: posters.map(p => ({ ...p, profileImage: absUrl(p.profileImage) }))
            }
        });
    } catch (error) {
        console.error('خطأ في إحصاءات القصص (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

/** حذف المشرف لقصة نشطة أو منتهية — تخرج من المميّزة، ونسخة أرشيف صاحبها تُمحى. يُرجع القصة أو null */
async function adminRemove(id) {
    const story = await Story.findOne({ _id: id, status: { $in: ['active', 'expired'] } });
    if (!story) return null;
    if (story.status === 'active' && story.expiresAt > new Date()) {
        await endStory(story, 'removed');
    } else {
        storyArchive.removeFile(story.ownerArchiveFile);
        await Story.updateOne({ _id: story._id }, { $set: { status: 'removed', ownerArchiveFile: null, archiveRemovedAt: new Date() } });
        await storyArchive.pullFromHighlights([story._id]);
    }
    return story;
}

const REMOVED_NOTICE = ['🗑️ حُذفت قصتك', 'حذف فريق هلا إحدى قصصك لمخالفتها سياسة المحتوى. تكرار المخالفة قد يؤدي إلى منعك من نشر القصص.', 'story_removed'];

router.post('/bulk', async (req, res) => {
    try {
        const action = req.body?.action;
        const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String))]
            .filter(id => mongoose.isValidObjectId(id)).slice(0, 100);
        if (!ids.length || !['remove', 'release'].includes(action)) {
            return res.status(400).json({ success: false, message: 'طلب غير صالح' });
        }
        let done = 0;
        if (action === 'release') {
            const r = await Story.updateMany({ _id: { $in: ids }, heldAt: { $ne: null }, status: { $in: ['active', 'expired'] } }, { $set: { heldAt: null, heldReason: null } });
            done = r.modifiedCount;
        } else {
            const owners = new Set();
            for (const id of ids) {
                const st = await adminRemove(id);
                if (st) { done++; owners.add(String(st.user)); }
            }
            // إشعار واحد لكل صاحب — لا عشرة لمن حُذفت له عشر قصص
            owners.forEach(u => notifyStoryOwner(u, ...REMOVED_NOTICE));
        }
        res.json({ success: true, message: action === 'remove' ? `حُذفت ${done} قصة` : `أُظهرت ${done} قصة`, data: { done } });
    } catch (error) {
        console.error('خطأ في إجراء جماعي على القصص (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.get('/', async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30));
        const filter = {};
        const now = new Date();
        if (req.query.status === 'active') Object.assign(filter, { status: 'active', expiresAt: { $gt: now } });
        else if (req.query.status === 'ended') filter.status = { $ne: 'active' };
        // ⭐ ما يراه الناس في المميّزة (نشطة أو منتهية) / 🗂️ في أرشيف أصحابها
        else if (req.query.status === 'highlighted') filter._id = { $in: await StoryHighlight.distinct('stories') };
        else if (req.query.status === 'archived') Object.assign(filter, { status: 'expired', ownerArchive: true, archiveRemovedAt: null });
        if (req.query.reported === '1') filter.reportCount = { $gt: 0 };
        if (req.query.held === '1') filter.heldAt = { $ne: null };
        if (req.query.userId && mongoose.isValidObjectId(req.query.userId)) filter.user = req.query.userId;
        // 🔎 نصّ القصة (النصّية/نصّ الصورة) — بلا فهرس، فبمهلة
        const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 60) : '';
        if (q) filter.text = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };

        const [items, total] = await Promise.all([
            Story.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
                .populate('user', 'name profileImage').maxTimeMS(8000).lean(),
            Story.countDocuments(filter).maxTimeMS(8000)
        ]);
        // كم مجموعة مميّزة تعرض كل قصة في الصفحة
        const counts = await StoryHighlight.aggregate([
            { $match: { stories: { $in: items.map(i => i._id) } } },
            { $unwind: '$stories' },
            { $match: { stories: { $in: items.map(i => i._id) } } },
            { $group: { _id: '$stories', n: { $sum: 1 } } }
        ]);
        const byId = new Map(counts.map(c => [String(c._id), c.n]));
        items.forEach(i => { i.inHighlights = byId.get(String(i._id)) || 0; });
        res.json({ success: true, data: { stories: items.map(shape), total, page, pages: Math.ceil(total / limit) } });
    } catch (error) {
        console.error('خطأ في قائمة القصص (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.get('/user/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const user = await User.findById(userId).select('name storyBan').lean();
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        const now = new Date();
        const [active, ended] = await Promise.all([
            Story.find({ user: userId, status: 'active', expiresAt: { $gt: now } }).sort({ createdAt: -1 }).lean(),
            Story.find({ user: userId, $or: [{ status: { $ne: 'active' } }, { expiresAt: { $lte: now } }] })
                .sort({ createdAt: -1 }).limit(60).lean()
        ]);
        const until = user.storyBan?.until && new Date(user.storyBan.until) > now ? user.storyBan.until : null;
        res.json({
            success: true,
            data: {
                active: active.map(shape),
                ended: ended.map(shape),
                ban: until ? { until, reason: user.storyBan.reason || null, at: user.storyBan.at } : null
            }
        });
    } catch (error) {
        console.error('خطأ في قصص المستخدم (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.delete('/:id', async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const story = await adminRemove(req.params.id);
        if (!story) return res.status(404).json({ success: false, message: 'القصة غير موجودة أو حُذفت' });
        // البلاغات المرتبطة بها: لا تُغلق تلقائياً — يقرّر المشرف من صفحة البلاغات
        notifyStoryOwner(story.user, ...REMOVED_NOTICE);
        res.json({ success: true, message: 'تم حذف القصة' });
    } catch (error) {
        console.error('خطأ في حذف قصة (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.post('/:id/release', async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const result = await Story.updateOne(
            { _id: req.params.id, status: { $in: ['active', 'expired'] }, heldAt: { $ne: null } },
            { $set: { heldAt: null, heldReason: null } }
        );
        if (!result.matchedCount) return res.status(404).json({ success: false, message: 'القصة ليست محجوبة أو انتهت' });
        res.json({ success: true, message: 'أُظهرت القصة' });
    } catch (error) {
        console.error('خطأ في إظهار قصة (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.post('/ban/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const days = parseInt(req.body?.days, 10);
        if (!Number.isFinite(days) || days < 1 || days > 365) {
            return res.status(400).json({ success: false, message: 'المدة بين 1 و365 يوماً' });
        }
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : null;
        const until = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
        const updated = await User.updateOne(
            { _id: userId },
            { $set: { storyBan: { until, reason: reason || null, by: req.user._id, at: new Date() } } }
        );
        if (!updated.matchedCount) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });

        let removed = 0;
        if (req.body?.removeActive) {
            const active = await Story.find({ user: userId, status: 'active' });
            for (const s of active) { await endStory(s, 'removed'); removed++; }
        }
        const day = until.toLocaleDateString('ar-SA', { day: 'numeric', month: 'long' });
        notifyStoryOwner(
            userId,
            '🚫 مُنعت من نشر القصص',
            `لا يمكنك نشر قصص حتى ${day} لمخالفة سياسة المحتوى`
                + (reason ? ` — السبب: ${reason}` : '')
                + (removed ? `. حُذفت قصصك النشطة (${removed}).` : '.'),
            'story_banned'
        );
        res.json({ success: true, message: `مُنع من نشر القصص ${days} يوماً`, data: { until, removed } });
    } catch (error) {
        console.error('خطأ في منع القصص (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.delete('/ban/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        await User.updateOne({ _id: userId }, { $set: { 'storyBan.until': null } });
        res.json({ success: true, message: 'رُفع منع القصص' });
    } catch (error) {
        console.error('خطأ في رفع منع القصص (أدمن):', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

module.exports = router;
