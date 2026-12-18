// ⭐ القصص المميّزة (Highlights) — models/StoryHighlight.js
// صاحبها: /stories/highlights/me، إنشاء/تعديل/حذف. الآخرون: /users/:id/highlights ثم /stories/highlights/:id.
// القواعد كقصص الملف: لا شيء بين طرفَي حظر ولا لمحظور كلياً، «الأصدقاء فقط» لأصدقائه، والمحجوبة (heldAt) لصاحبها وحده.

const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const User = require('../../models/User');
const Story = require('../../models/Story');
const StoryHighlight = require('../../models/StoryHighlight');
const { protect } = require('../../middleware/auth');
const { getFullUrl, getBlockState, isUserFullyBanned } = require('./helpers');
const { checkBannedWords } = require('../bannedWords');
const { detectExternalPromotion } = require('../../utils/externalPromotionDetector');
const { areFriends, isCloseFriendOf } = require('../../utils/storyAudience');
const storyArchive = require('../../utils/storyArchive');

const HIGHLIGHT_MAX = { free: 3, premium: 20 };
const HIGHLIGHT_STORIES_MAX = 50;
const TITLE_MAX = 20;

const isPremiumActive = (user) => !!(user?.isPremium && user.premiumExpiresAt && new Date(user.premiumExpiresAt) > new Date());
const maxFor = (user) => (isPremiumActive(user) ? HIGHLIGHT_MAX.premium : HIGHLIGHT_MAX.free);
const isId = (v) => mongoose.isValidObjectId(v);

/** قصة صالحة للتمييز: نشطة، أو منتهية في الأرشيف (لم تُحذف منه، وملفها موجود إن كانت صورة) */
const usableFilter = (userId, extra = {}) => ({
    user: userId,
    $or: [
        { status: 'active', expiresAt: { $gt: new Date() } },
        { status: 'expired', ownerArchive: true, archiveRemovedAt: null, $or: [{ kind: 'text' }, { ownerArchiveFile: { $ne: null } }] }
    ],
    ...extra
});

function serializeStory(story, ownerId, { owner }) {
    const archived = story.status !== 'active';
    return {
        _id: story._id,
        kind: story.kind || 'image',
        text: story.kind === 'text' ? story.text : undefined,
        background: story.kind === 'text' ? (story.background || 0) : undefined,
        imageUrl: story.kind === 'text' ? null
            : getFullUrl(archived ? storyArchive.imagePath(story._id, ownerId) : story.imageUrl),
        width: story.width,
        height: story.height,
        createdAt: story.createdAt,
        expiresAt: story.expiresAt,
        locationTag: story.locationTag?.place ? story.locationTag : undefined,
        // الاستطلاع/«اسألني» مرسومان في الصورة؛ لا تفاعل بعد انتهاء القصة فلا تُرسل الأعداد
        audience: story.audience || 'everyone',
        ...(owner ? { held: !!story.heldAt } : {})
    };
}

/** القصص الظاهرة من مجموعة، بترتيبها. owner يرى المحجوبة */
async function visibleStories(highlight, { owner, friend, close }) {
    if (!highlight.stories?.length) return [];
    const extra = {
        _id: { $in: highlight.stories },
        ...(owner ? {} : { heldAt: null }),
        // «الأصدقاء» لأصدقائه، و«المقرّبون» لقائمته منهم (utils/storyAudience.js)
        ...(owner ? {} : !friend ? { audience: { $nin: ['friends', 'close'] } } : close ? {} : { audience: { $ne: 'close' } })
    };
    const rows = await Story.find(usableFilter(highlight.user, extra)).lean();
    const byId = new Map(rows.map(r => [String(r._id), r]));
    return highlight.stories.map(id => byId.get(String(id))).filter(Boolean);
}

function summary(highlight, stories, ownerId, { owner }) {
    const cover = stories.find(s => String(s._id) === String(highlight.cover)) || stories[0];
    return {
        _id: highlight._id,
        title: highlight.title,
        count: stories.length,
        cover: cover ? serializeStory(cover, ownerId, { owner }) : null,
        ...(owner ? { storyIds: stories.map(s => String(s._id)) } : {})
    };
}

async function titleRefusal(raw) {
    const title = typeof raw === 'string' ? raw.trim() : '';
    if (!title) return { error: { status: 400, message: 'اكتب اسماً للمجموعة', code: 'HIGHLIGHT_INVALID' } };
    if (title.length > TITLE_MAX) return { error: { status: 400, message: `الاسم حتى ${TITLE_MAX} حرفاً`, code: 'HIGHLIGHT_INVALID' } };
    if (detectExternalPromotion(title).detected || (await checkBannedWords(title)).hasBannedWords) {
        return { error: { status: 422, message: 'الاسم يحتوي محتوى غير مسموح — عدّله وأعد المحاولة', code: 'HIGHLIGHT_TEXT_BLOCKED' } };
    }
    return { title };
}

/** معرّفات قصصي الصالحة بالترتيب المرسل؛ النشطة تُعلَّم ownerArchive لتبقى صورتها بعد الانتهاء */
async function resolveStoryIds(userId, raw) {
    const ids = [...new Set((Array.isArray(raw) ? raw : []).map(String))].filter(isId).slice(0, HIGHLIGHT_STORIES_MAX);
    if (!ids.length) return [];
    const rows = await Story.find(usableFilter(userId, { _id: { $in: ids } })).select('status ownerArchive').lean();
    const ok = new Set(rows.map(r => String(r._id)));
    const activeToKeep = rows.filter(r => r.status === 'active' && !r.ownerArchive).map(r => r._id);
    if (activeToKeep.length) await Story.updateMany({ _id: { $in: activeToKeep } }, { $set: { ownerArchive: true } });
    return ids.filter(id => ok.has(id)).map(id => new mongoose.Types.ObjectId(id));
}

const limits = (user) => ({ max: maxFor(user), freeMax: HIGHLIGHT_MAX.free, premiumMax: HIGHLIGHT_MAX.premium, storiesMax: HIGHLIGHT_STORIES_MAX });

// @route   GET /api/mobile/stories/highlights/me
router.get('/stories/highlights/me', protect, async (req, res) => {
    try {
        const list = await StoryHighlight.find({ user: req.user._id }).sort({ order: 1, createdAt: 1 }).lean();
        const out = [];
        for (const h of list) {
            const stories = await visibleStories(h, { owner: true });
            out.push({ ...summary(h, stories, req.user._id, { owner: true }), stories: stories.map(s => serializeStory(s, req.user._id, { owner: true })) });
        }
        res.json({ success: true, data: { highlights: out, ...limits(req.user) } });
    } catch (error) {
        console.error('خطأ في جلب المميّزة:', error);
        res.status(500).json({ success: false, message: 'فشل جلب القصص المميّزة' });
    }
});

// @route   POST /api/mobile/stories/highlights { title, storyIds }
router.post('/stories/highlights', protect, async (req, res) => {
    try {
        const count = await StoryHighlight.countDocuments({ user: req.user._id });
        const max = maxFor(req.user);
        if (count >= max) {
            return res.status(429).json({
                success: false,
                message: isPremiumActive(req.user)
                    ? `لديك ${max} مجموعات — احذف واحدة لإضافة غيرها`
                    : `مسموح ${max} مجموعات مميّزة — اشترك في هلا+ لإضافة حتى ${HIGHLIGHT_MAX.premium}`,
                code: 'HIGHLIGHT_LIMIT',
                data: { ...limits(req.user), isPremium: isPremiumActive(req.user) }
            });
        }
        const t = await titleRefusal(req.body?.title);
        if (t.error) return res.status(t.error.status).json({ success: false, message: t.error.message, code: t.error.code });
        const stories = await resolveStoryIds(req.user._id, req.body?.storyIds);
        if (!stories.length) {
            return res.status(400).json({ success: false, message: 'اختر قصة واحدة على الأقل', code: 'HIGHLIGHT_INVALID' });
        }
        const h = await StoryHighlight.create({ user: req.user._id, title: t.title, stories, cover: stories[0], order: count });
        const visible = await visibleStories(h, { owner: true });
        res.status(201).json({ success: true, data: { highlight: { ...summary(h, visible, req.user._id, { owner: true }), stories: visible.map(s => serializeStory(s, req.user._id, { owner: true })) } } });
    } catch (error) {
        console.error('خطأ في إنشاء مجموعة مميّزة:', error);
        res.status(500).json({ success: false, message: 'فشل إنشاء المجموعة' });
    }
});

// @route   PATCH /api/mobile/stories/highlights/:id { title?, storyIds?, coverId? }
router.patch('/stories/highlights/:id', protect, async (req, res) => {
    try {
        if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const h = await StoryHighlight.findOne({ _id: req.params.id, user: req.user._id });
        if (!h) return res.status(404).json({ success: false, message: 'المجموعة غير موجودة', code: 'HIGHLIGHT_NOT_FOUND' });
        if (req.body?.title !== undefined) {
            const t = await titleRefusal(req.body.title);
            if (t.error) return res.status(t.error.status).json({ success: false, message: t.error.message, code: t.error.code });
            h.title = t.title;
        }
        if (req.body?.storyIds !== undefined) {
            const stories = await resolveStoryIds(req.user._id, req.body.storyIds);
            if (!stories.length) {
                return res.status(400).json({ success: false, message: 'المجموعة تحتاج قصة واحدة على الأقل — أو احذفها', code: 'HIGHLIGHT_INVALID' });
            }
            h.stories = stories;
            if (!stories.some(id => String(id) === String(h.cover))) h.cover = stories[0];
        }
        if (req.body?.coverId !== undefined && h.stories.some(id => String(id) === String(req.body.coverId))) {
            h.cover = req.body.coverId;
        }
        await h.save();
        const visible = await visibleStories(h, { owner: true });
        res.json({ success: true, data: { highlight: { ...summary(h, visible, req.user._id, { owner: true }), stories: visible.map(s => serializeStory(s, req.user._id, { owner: true })) } } });
    } catch (error) {
        console.error('خطأ في تعديل مجموعة مميّزة:', error);
        res.status(500).json({ success: false, message: 'فشل تعديل المجموعة' });
    }
});

// @route   DELETE /api/mobile/stories/highlights/:id — القصص تبقى في الأرشيف
router.delete('/stories/highlights/:id', protect, async (req, res) => {
    try {
        if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const r = await StoryHighlight.deleteOne({ _id: req.params.id, user: req.user._id });
        if (!r.deletedCount) return res.status(404).json({ success: false, message: 'المجموعة غير موجودة', code: 'HIGHLIGHT_NOT_FOUND' });
        res.json({ success: true, message: 'حُذفت المجموعة — قصصها باقية في أرشيفك' });
    } catch (error) {
        console.error('خطأ في حذف مجموعة مميّزة:', error);
        res.status(500).json({ success: false, message: 'فشل حذف المجموعة' });
    }
});

/** هل يرى req.user مميّزة صاحب الملف؟ يُرجع { ok, friend } */
async function viewerAccess(req, ownerId) {
    if (String(ownerId) === String(req.user._id)) return { ok: true, owner: true };
    const owner = await User.findById(ownerId).select('isActive bannedWords suspension').lean();
    if (!owner || isUserFullyBanned(owner)) return { ok: false };
    const block = await getBlockState(req.user._id, ownerId);
    if (block.blocked) return { ok: false };
    const friend = await areFriends(ownerId, req.user._id);
    return { ok: true, owner: false, friend, close: friend && (await isCloseFriendOf(ownerId, req.user._id)) };
}

// @route   GET /api/mobile/users/:userId/highlights — أغلفة المجموعات الظاهرة لي
router.get('/users/:userId/highlights', protect, async (req, res) => {
    try {
        const { userId } = req.params;
        if (!isId(userId)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const access = await viewerAccess(req, userId);
        if (!access.ok) return res.json({ success: true, data: { highlights: [] } });
        const list = await StoryHighlight.find({ user: userId }).sort({ order: 1, createdAt: 1 }).lean();
        const out = [];
        for (const h of list) {
            const stories = await visibleStories(h, access);
            if (stories.length) out.push(summary(h, stories, userId, access));
        }
        res.json({ success: true, data: { highlights: out } });
    } catch (error) {
        console.error('خطأ في جلب مميّزة مستخدم:', error);
        res.status(500).json({ success: false, message: 'فشل جلب القصص المميّزة' });
    }
});

// @route   GET /api/mobile/stories/highlights/:id — قصص مجموعة للعرض
router.get('/stories/highlights/:id', protect, async (req, res) => {
    try {
        if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const h = await StoryHighlight.findById(req.params.id).lean();
        if (!h) return res.status(404).json({ success: false, message: 'المجموعة غير موجودة', code: 'HIGHLIGHT_NOT_FOUND' });
        const access = await viewerAccess(req, h.user);
        const stories = access.ok ? await visibleStories(h, access) : [];
        if (!stories.length) return res.status(404).json({ success: false, message: 'المجموعة غير متاحة', code: 'HIGHLIGHT_NOT_FOUND' });
        res.json({ success: true, data: { _id: h._id, title: h.title, stories: stories.map(s => serializeStory(s, h.user, access)) } });
    } catch (error) {
        console.error('خطأ في جلب مجموعة مميّزة:', error);
        res.status(500).json({ success: false, message: 'فشل جلب المجموعة' });
    }
});

module.exports = router;
module.exports.HIGHLIGHT_MAX = HIGHLIGHT_MAX;
