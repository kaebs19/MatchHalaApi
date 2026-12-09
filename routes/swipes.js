// MatchHala - Swipes Routes
// مسارات السوايب

const mongoose = require('mongoose');
const { serializePrompts } = require('../config/profilePrompts');
const express = require('express');
const router = express.Router();
const Swipe = require('../models/Swipe');
const Match = require('../models/Match');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const Notification = require('../models/Notification');
const { protect, adminOnly } = require('../middleware/auth');
const { requirePremium } = require('../middleware/premium');
const { sendNotificationToUser } = require('../services/pushNotificationService');
const { getBlockState } = require('./mobile/helpers');
const NodeCache = require('node-cache');
// ✅ cache لـ /cards endpoint — 60 ثانية لكل user (يقلل CPU)
const cardsCache = new NodeCache({ stdTTL: 60, checkperiod: 90 });
const { countExcluding } = require('../utils/countCache');

// ✅ خريطة كود الدولة (ISO2) → الاسم الإنجليزي الكامل
// تُستخدم في فلتر الدولة لمطابقة السجلات القديمة المخزّنة كاسم كامل
const COUNTRY_CODE_TO_NAME = {
    DZ: 'Algeria', BH: 'Bahrain', CA: 'Canada', KM: 'Comoros', EG: 'Egypt',
    FR: 'France', DE: 'Germany', IQ: 'Iraq', JP: 'Japan', JO: 'Jordan',
    KW: 'Kuwait', LB: 'Lebanon', LY: 'Libya', MA: 'Morocco', OM: 'Oman',
    PS: 'Palestine', QA: 'Qatar', RU: 'Russia', SA: 'Saudi Arabia', ES: 'Spain',
    CH: 'Switzerland', SY: 'Syria', UA: 'Ukraine', AE: 'United Arab Emirates',
    GB: 'United Kingdom', US: 'United States', YE: 'Yemen'
};

// Helper: تحويل المسار النسبي إلى URL كامل
const getFullUrl = (imgPath) => {
    if (!imgPath) return null;
    if (imgPath.startsWith('http')) return imgPath;
    const baseUrl = process.env.BASE_URL || 'https://matchhala.chathala.com';
    return `${baseUrl}${imgPath}`;
};

// Helper: التطابق عند إعجاب متبادل. إلغاء الإعجاب يُبطل التطابق ويُبقي محادثته، فإعادة
// الإعجاب تُحييه بمحادثته نفسها (revived) بلا محادثة مكرّرة ولا «تطابق جديد» في كل ضغطة.
// ⚠️ unmatchedBy = إلغاء تطابق صريح أغلق المحادثة — لا يُحيا.
const findOrCreateMatch = async (swiperId, targetId) => {
    const previous = await Match.findOne({
        users: { $all: [swiperId, targetId] },
        unmatchedBy: null,
        conversation: { $ne: null }
    }).sort({ createdAt: -1 });

    if (previous && await Conversation.exists({ _id: previous.conversation })) {
        if (!previous.isActive) {
            previous.isActive = true;
            await previous.save();
        }
        return { match: previous, conversationId: previous.conversation, revived: true };
    }

    // ⚠️ محادثة قائمة بينهما (طلب محادثة سابق، مقبول أو معلّق أو منتهٍ) تُعاد لا تُنشأ ثانية: كان الإعجاب المتبادل
    //    بعد محادثة عادية يفتح محادثة جديدة كلياً بجانب القديمة (١٤٠٦ زوجاً بمحادثتين، ٤٩٩ خلال ٣٠ يوماً — ١٧ نوفمبر ٢٠٢٦).
    //    الإعجاب المتبادل موافقة من الطرفين ← تُقبل المحادثة وتُعاد نشطة ظاهرة لهما (الحظر يُفحص قبل الوصول هنا).
    let conversation = await Conversation.findOne({
        type: 'private',
        participants: { $all: [swiperId, targetId], $size: 2 }
    }).sort({ updatedAt: -1 });
    if (conversation) {
        if (conversation.status !== 'accepted' || conversation.isActive === false) {
            conversation.status = 'accepted';
            conversation.isActive = true;
            conversation.cancelledBy = null;
            conversation.cancelledAt = null;
            conversation.reinviteAllowedAt = null;
            conversation.requestedAt = null;
        }
        conversation.hiddenFor = (conversation.hiddenFor || []).filter(h => h.reason === 'block');
        await conversation.save();
    } else {
        conversation = await Conversation.create({
            type: 'private',
            participants: [swiperId, targetId],
            status: 'accepted'
        });
    }
    const match = await Match.create({
        users: [swiperId, targetId],
        conversation: conversation._id
    });
    return { match, conversationId: conversation._id, revived: false };
};

// @route   POST /api/swipes
// @desc    إنشاء سوايب (like/dislike/superlike)
// @access  Protected
router.post('/', protect, async (req, res) => {
    try {
        const { userId, type } = req.body;
        const swiperId = req.user._id;

        // التحقق من البيانات
        if (!userId || !type) {
            return res.status(400).json({
                success: false,
                message: 'معرف المستخدم ونوع السوايب مطلوبان'
            });
        }

        if (!['like', 'dislike', 'superlike'].includes(type)) {
            return res.status(400).json({
                success: false,
                message: 'نوع السوايب غير صالح'
            });
        }

        // لا يمكن السوايب على نفسك
        if (userId === swiperId.toString()) {
            return res.status(400).json({
                success: false,
                message: 'لا يمكنك السوايب على نفسك'
            });
        }

        // التحقق من وجود المستخدم المستهدف
        const targetUser = await User.findById(userId);
        if (!targetUser || !targetUser.isActive) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // 🚫 الحظر — لا إعجاب/سوبر لايك بأي اتجاه (كان يسمح بالوصول لقائمة «من أعجب بي»)
        const blockState = await getBlockState(swiperId, userId);
        if (blockState.blocked) {
            return res.status(403).json({
                success: false,
                code: 'USER_BLOCKED',
                message: blockState.iBlockedThem
                    ? 'لا يمكنك التفاعل مع مستخدم قمت بحظره'
                    : 'لا يمكن التفاعل مع هذا المستخدم'
            });
        }

        // التحقق من عدم وجود سوايب سابق
        const existingSwipe = await Swipe.findOne({ swiper: swiperId, swiped: userId });
        // تخطٍّ سابق ثم إعجاب (من الملف الشخصي مثلاً) — يتحوّل التخطي إعجاباً بدل الرفض بـ 400
        const upgradesDislike = !!existingSwipe && existingSwipe.type === 'dislike' && type !== 'dislike';
        if (existingSwipe && !upgradesDislike) {
            return res.status(400).json({
                success: false,
                message: 'لقد قمت بالسوايب على هذا المستخدم مسبقاً'
            });
        }

        // التحقق من حد السوبر لايك
        if (type === 'superlike') {
            const user = await User.findById(swiperId);
            const now = new Date();
            const lastReset = user.superLikes?.lastReset || new Date(0);

            // إعادة تعيين العداد إذا مر يوم
            if (now - lastReset > 24 * 60 * 60 * 1000) {
                user.superLikes = { daily: 0, lastReset: now };
                await user.save();
            }

            const userIsPremium = user.isPremium && (!user.premiumExpiresAt || user.premiumExpiresAt > new Date());
                const maxSuperLikes = userIsPremium ? 5 : 1;
            if ((user.superLikes?.daily || 0) >= maxSuperLikes) {
                return res.status(400).json({
                    success: false,
                    message: `وصلت للحد الأقصى من السوبر لايك (${maxSuperLikes}/يوم)`
                });
            }

            // زيادة عداد السوبر لايك
            await User.findByIdAndUpdate(swiperId, {
                $inc: { 'superLikes.daily': 1 }
            });
        }

        // إنشاء السوايب (أو ترقية التخطي السابق — createdAt يُجدَّد ليظهر في «المعجبون» كإعجاب جديد)
        let swipe;
        if (upgradesDislike) {
            const now = new Date();
            // عبر المجموعة مباشرة: createdAt غير قابل للتعديل في Mongoose
            const upgraded = await Swipe.collection.updateOne(
                { _id: existingSwipe._id, type: 'dislike' },
                { $set: { type, createdAt: now, updatedAt: now } }
            );
            if (upgraded.modifiedCount !== 1) {
                return res.status(400).json({
                    success: false,
                    message: 'لقد قمت بالسوايب على هذا المستخدم مسبقاً'
                });
            }
            swipe = { _id: existingSwipe._id, type };
        } else {
            swipe = await Swipe.create({
                swiper: swiperId,
                swiped: userId,
                type
            });
        }

        let matchData = null;

        // التحقق من التطابق (like أو superlike)
        if (type === 'like' || type === 'superlike') {
            const reverseSwipe = await Swipe.findOne({
                swiper: userId,
                swiped: swiperId,
                type: { $in: ['like', 'superlike'] }
            });

            if (reverseSwipe) {
                // تطابق! إنشاء Match + Conversation
                const { match, conversationId, revived } = await findOrCreateMatch(swiperId, userId);

                matchData = {
                    matchId: match._id,
                    conversationId,
                    user: {
                        _id: targetUser._id,
                        name: targetUser.name,
                        profileImage: getFullUrl(targetUser.profileImage)
                    }
                };

                // إشعار Socket.IO لكلا المستخدمين
                if (global.io && !revived) {
                    // إشعار للمستخدم الحالي
                    global.io.to(`user:${swiperId}`).emit('new-match', {
                        match: matchData
                    });

                    // إشعار للمستخدم الآخر
                    const currentUser = await User.findById(swiperId).select('name profileImage');
                    global.io.to(`user:${userId}`).emit('new-match', {
                        match: {
                            matchId: match._id,
                            conversationId,
                            user: {
                                _id: currentUser._id,
                                name: currentUser.name,
                                profileImage: getFullUrl(currentUser.profileImage)
                            }
                        }
                    });
                }

                // إشعار Push للمستخدم الآخر
                if (!revived) {
                    try {
                        await sendNotificationToUser(
                            userId,
                            { title: 'تطابق جديد! 🎉', body: `لديك تطابق مع ${req.user.name}` },
                            { type: 'new_match', matchId: match._id.toString(), senderId: req.user._id.toString(), senderName: req.user.name, senderImage: getFullUrl(req.user.profileImage) || '' }
                        );
                    } catch (pushErr) {
                        console.error('خطأ في إرسال إشعار التطابق:', pushErr);
                    }
                }
            }
        }

        // إشعار لايك عادي (بدون match)
        // إشعار Like العادي (بدون match)
        if (type === 'like' && !matchData) {
            try {
                await sendNotificationToUser(
                    userId,
                    { title: 'إعجاب جديد ❤️', body: `${req.user.name} أعجب بك!` },
                    { type: 'new_like', fromUserId: swiperId.toString(), fromName: req.user.name }
                );
            } catch (pushErr) {
                console.error('خطأ في إرسال إشعار اللايك:', pushErr);
            }
        }
        // إشعار سوبر لايك
        if (type === 'superlike') {
            // إشعار Socket.IO
            if (global.io) {
                global.io.to(`user:${userId}`).emit('new-superlike', {
                    from: {
                        _id: swiperId,
                        name: req.user.name,
                        profileImage: getFullUrl(req.user.profileImage)
                    }
                });
            }

            // إنشاء إشعار في قاعدة البيانات
            try {
                await Notification.create({
                    title: 'سوبر لايك جديد ⭐', status: 'sent', sentAt: new Date(),
                    body: `${req.user.name} أعجب بك بشدة!`,
                    type: 'super_like',
                    recipients: 'specific',
                    targetUsers: [userId],
                    sender: swiperId,
                    data: { fromUserId: swiperId.toString() }
                });
            } catch (notifErr) {
                console.error('خطأ في إنشاء إشعار السوبر لايك:', notifErr);
            }

            // إشعار Push
            try {
                await sendNotificationToUser(
                    userId,
                    { title: 'سوبر لايك جديد ⭐', status: 'sent', sentAt: new Date(), body: `${req.user.name} أعجب بك بشدة!` },
                    { type: 'superlike', fromUserId: swiperId.toString() },
                    false  // الإشعار محفوظ أعلاه بنوع super_like — لا تحفظه مرتين
                );
            } catch (pushErr) {
                console.error('خطأ في إرسال إشعار السوبر لايك:', pushErr);
            }
        }

        res.status(201).json({
            success: true,
            message: matchData ? 'تطابق جديد! 🎉' : 'تم السوايب بنجاح',
            data: {
                swipe: {
                    _id: swipe._id,
                    type: swipe.type,
                    swiped: userId
                },
                match: matchData
            }
        });

    } catch (error) {
        console.error('خطأ في إنشاء السوايب:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   DELETE /api/swipes/:userId
// @desc    التراجع عن الإعجاب (إلغاء اللايك)
// @access  Protected
router.delete('/:userId', protect, async (req, res) => {
    try {
        const { userId } = req.params;
        const swiperId = req.user._id;

        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ success: false, message: 'معرف المستخدم غير صالح' });
        }

        // نحذف الإعجاب فقط. الـ dislike يبقى — هو قرار «تخطّي» يمنع إعادة ظهور
        // البطاقة، وحذفه بزرّ القلب سيعيد ظهور من رفضهم المستخدم عمداً.
        const swipe = await Swipe.findOneAndDelete({
            swiper: swiperId,
            swiped: userId,
            type: { $in: ['like', 'superlike'] }
        });

        if (!swipe) {
            return res.status(404).json({ success: false, message: 'لا يوجد إعجاب لإلغائه' });
        }

        // لو كان الإعجاب قد أنتج تطابقاً، يُلغى التطابق أيضاً — إبقاؤه يعني
        // محادثة مفتوحة بين طرفين أحدهما لم يعد معجباً.
        let matchRemoved = false;
        const match = await Match.findOne({ users: { $all: [swiperId, userId] }, isActive: true });
        if (match) {
            match.isActive = false;
            await match.save();
            matchRemoved = true;

            if (global.io) {
                global.io.to(`user:${userId}`).emit('match-removed', { matchId: match._id });
                global.io.to(`user:${swiperId}`).emit('match-removed', { matchId: match._id });
            }
        }

        res.status(200).json({
            success: true,
            message: 'تم إلغاء الإعجاب',
            data: { matchRemoved }
        });

    } catch (error) {
        console.error('خطأ في إلغاء الإعجاب:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر', error: error.message });
    }
});

// @route   POST /api/swipes/batch
// @desc    إرسال مجموعة سوايبات دفعة واحدة
// @access  Protected
router.post('/batch', protect, async (req, res) => {
    try {
        const { swipes } = req.body;
        const swiperId = req.user._id;

        if (!swipes || !Array.isArray(swipes) || swipes.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'مصفوفة السوايبات مطلوبة'
            });
        }

        if (swipes.length > 20) {
            return res.status(400).json({
                success: false,
                message: 'الحد الأقصى 20 سوايب في الطلب الواحد'
            });
        }

        // جلب السوايبات السابقة مرة واحدة
        const targetIds = swipes.map(s => s.targetUserId || s.userId).filter(Boolean);
        const existingSwipes = await Swipe.find({
            swiper: swiperId,
            swiped: { $in: targetIds }
        }).distinct('swiped');
        const existingSet = new Set(existingSwipes.map(id => id.toString()));

        // 🚫 الحظر — استبعد أي هدف بيني وبينه حظر (بأي اتجاه)
        const [meDoc, blockedMeIds] = await Promise.all([
            User.findById(swiperId).select('blockedUsers').lean(),
            User.distinct('_id', { _id: { $in: targetIds }, blockedUsers: swiperId })
        ]);
        const blockedSet = new Set([
            ...((meDoc?.blockedUsers || []).map(String)),
            ...blockedMeIds.map(String)
        ]);

        // جلب المستخدمين المستهدفين مرة واحدة (بدون المحظورين)
        const targetUsers = await User.find({
            _id: { $in: targetIds.filter(id => !blockedSet.has(String(id))) },
            isActive: true
        }).select('name profileImage deviceToken');
        const targetUsersMap = new Map(targetUsers.map(u => [u._id.toString(), u]));

        const results = [];

        for (const swipeData of swipes) {
            // دعم كلا الصيغتين: {targetUserId, direction} أو {userId, type}
            const targetUserId = swipeData.targetUserId || swipeData.userId;
            const rawType = swipeData.direction || swipeData.type;

            // تحويل direction إلى type
            const type = rawType === 'right' ? 'like' : rawType === 'left' ? 'dislike' : rawType;

            if (!targetUserId || !['like', 'dislike', 'superlike'].includes(type)) {
                results.push({ targetUserId, success: false, message: 'بيانات غير صالحة' });
                continue;
            }

            if (targetUserId === swiperId.toString()) {
                results.push({ targetUserId, success: false, message: 'لا يمكنك السوايب على نفسك' });
                continue;
            }

            if (existingSet.has(targetUserId)) {
                results.push({ targetUserId, success: false, message: 'تم السوايب مسبقاً' });
                continue;
            }

            // 🚫 حظر بأي اتجاه → تخطَّ بصمت (لا سوايب ولا إشعار)
            if (blockedSet.has(targetUserId)) {
                results.push({ targetUserId, success: false, code: 'USER_BLOCKED', message: 'لا يمكن التفاعل مع هذا المستخدم' });
                continue;
            }

            const targetUser = targetUsersMap.get(targetUserId);
            if (!targetUser) {
                results.push({ targetUserId, success: false, message: 'المستخدم غير موجود' });
                continue;
            }

            try {
                // إنشاء السوايب
                const swipe = await Swipe.create({
                    swiper: swiperId,
                    swiped: targetUserId,
                    type
                });
                existingSet.add(targetUserId);

                let matchData = null;

                // التحقق من التطابق
                if (type === 'like' || type === 'superlike') {
                    const reverseSwipe = await Swipe.findOne({
                        swiper: targetUserId,
                        swiped: swiperId,
                        type: { $in: ['like', 'superlike'] }
                    });

                    if (reverseSwipe) {
                        const { match, conversationId, revived } = await findOrCreateMatch(swiperId, targetUserId);

                        matchData = {
                            matchId: match._id,
                            conversationId,
                            user: {
                                _id: targetUser._id,
                                name: targetUser.name,
                                profileImage: getFullUrl(targetUser.profileImage)
                            }
                        };

                        // إشعار Socket.IO
                        if (global.io && !revived) {
                            global.io.to(`user:${swiperId}`).emit('new-match', { match: matchData });
                            global.io.to(`user:${targetUserId}`).emit('new-match', {
                                match: {
                                    matchId: match._id,
                                    conversationId,
                                    user: {
                                        _id: swiperId,
                                        name: req.user.name,
                                        profileImage: getFullUrl(req.user.profileImage)
                                    }
                                }
                            });
                        }

                        // Push notification
                        if (!revived) {
                            try {
                                await sendNotificationToUser(
                                    targetUserId,
                                    { title: 'تطابق جديد! 🎉', body: `لديك تطابق مع ${req.user.name}` },
                                    { type: 'new_match', matchId: match._id.toString(), senderId: req.user._id.toString(), senderName: req.user.name, senderImage: getFullUrl(req.user.profileImage) || '' }
                                );
                            } catch (pushErr) {
                                console.error('خطأ في إشعار التطابق:', pushErr);
                            }
                        }
                    }
                }

                results.push({
                    targetUserId,
                    success: true,
                    type,
                    match: matchData
                });

            } catch (swipeErr) {
                results.push({
                    targetUserId,
                    success: false,
                    message: swipeErr.code === 11000 ? 'تم السوايب مسبقاً' : swipeErr.message
                });
            }
        }

        const matchesFound = results.filter(r => r.match).length;

        res.status(201).json({
            success: true,
            message: `تمت معالجة ${results.filter(r => r.success).length}/${swipes.length} سوايبات` +
                (matchesFound > 0 ? ` (${matchesFound} تطابق جديد!)` : ''),
            data: { results }
        });

    } catch (error) {
        console.error('خطأ في batch swipes:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// ═══════════════════════════════════════════════════════════════
// دالة حساب نقاط الترتيب (v4 — نظام طبقات بفجوات كبيرة)
// ═══════════════════════════════════════════════════════════════
// المبدأ: النشاط هو الطبقة الأساس (فجوات 10000 بين الطبقات)، بحيث
// لا يستطيع أي معدّل (Premium/توثيق/صورة/مسافة) أن يقفز فوق طبقة.
// النتيجة المطابقة للمطلوب:
//   1) مشترك + متصل   = 60000 + 4000 + ...  (الأعلى)
//   2) متصل + قريب    = 60000 + قرب
//   3) متصل عادي      = 60000
//   4) مشترك غير متصل = 40000/50000 + 4000  (تحت كل المتصلين)
//   5) كان نشطاً قريباً = طبقات أدنى
// مجموع المعدّلات الموجبة القصوى = 4000+2000+2000+1500 = 9500 < 10000
// فلا يقفز أحد فوق طبقته. Premium معزّز "داخل الطبقة" لا "قافز طبقة".
// ═══════════════════════════════════════════════════════════════
const TIER_GAP = 10000;

function calculateRankScore(user, distanceKm) {
    const now = Date.now();

    // ── 1. طبقة النشاط (الأساس) ──
    const lastLogin = user.lastLogin || user.updatedAt;
    const mins = lastLogin ? (now - new Date(lastLogin).getTime()) / 60000 : Infinity;
    let score;
    if (user.isOnline && mins < 15) score = 60000;   // 🟢 متصل الآن
    else if (mins < 60) score = 50000;                // نشط ≤ ساعة
    else if (mins < 1440) score = 40000;              // نشط ≤ 24 ساعة
    else if (mins < 4320) score = 30000;              // نشط ≤ 3 أيام
    else if (mins < 10080) score = 20000;             // نشط ≤ 7 أيام
    else score = 10000;                                // أقدم

    // ── 2. معدّلات داخل الطبقة (مجموع موجب < TIER_GAP) ──
    if (user.isPremium) score += 4000;                                   // مشترك
    if (user.verification?.isVerified || user.isVerified) score += 2000; // موثّق
    const hasImage = (user.profileImage && user.profileImage !== '' && user.profileImage !== 'default.png')
        || (Array.isArray(user.photos) && user.photos.length > 0);
    if (hasImage) score += 2000;                                          // لديه صورة

    // المسافة: خصم تدريجي 0..-1500 (الأقرب أعلى داخل نفس الطبقة)
    if (distanceKm !== null && distanceKm !== undefined && !Number.isNaN(distanceKm)) {
        score -= Math.min(distanceKm * 5, 1500);
    }

    // عشوائية تنويع صغيرة (0..1500) — variety كل refresh دون كسر الطبقات
    score += Math.random() * 1500;

    // ── 3. throttle للمستخدم الجديد المعلّق (<24h) — ظهور مخفّض لا مخفي ──
    // ينزل ~طبقة ونصف فيبقى ظاهراً لكن بأولوية أدنى حتى تتم مراجعته/مرور 24h
    const createdAt = user.createdAt ? new Date(user.createdAt).getTime() : null;
    const isPendingNewcomer = user.newcomer?.status === 'pending'
        && createdAt && (now - createdAt) < 24 * 60 * 60 * 1000;
    if (isPendingNewcomer) {
        score -= 15000;
    }

    return score;
}

// مدة إخفاء الحساب الجديد المرفوع للمراجعة من الاكتشاف (انظر الفلتر في /cards)
const { FLAGGED_HIDE_DAYS } = require('../utils/newcomerReview');

// @route   GET /api/swipes/cards
// @desc    جلب بطاقات للسوايب مع خوارزمية ذكية (نشاط + عقوبات + مسافة + بروفايل)
// @access  Protected
router.get('/cards', protect, async (req, res) => {
    try {
        const { page = 1, limit = 10, gender, country, minAge, maxAge, lastActiveWithin, latitude, longitude } = req.query;
        const userId = req.user._id;

        // ✅ Cache check (60s TTL per user+filters)
        const cacheKey = "cards_" + userId + "_" + page + "_" + limit + "_" + (gender || "") + "_" + (country || "") + "_" + (minAge || "") + "_" + (maxAge || "") + "_" + (lastActiveWithin || "") + "_" + (latitude || "") + "_" + (longitude || "");
        const cached = cardsCache.get(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);

        // ✅ أسرع: distinct مباشر بدون find
        const swipedIds = await Swipe.distinct('swiped', { swiper: userId });

        // جلب IDs المستخدمين المحظورين — بالاتجاهين:
        // من حظرتهم + من حظروني (الحظر متبادل الأثر في الاكتشاف)
        const currentUser = await User.findById(userId);
        const blockedByOthers = await User.distinct('_id', { blockedUsers: userId });
        const blockedIds = [...(currentUser.blockedUsers || []), ...blockedByOthers];

        // استخدام الموقع من الطلب (أحدث) بدل المحفوظ في DB
        const lat = parseFloat(latitude);
        const lng = parseFloat(longitude);
        if (lat && lng && lat !== 0 && lng !== 0) {
            currentUser.location = {
                type: 'Point',
                coordinates: [lng, lat]
            };
        }

        // --- فلتر الأشباح: آخر 30 يوم (index-friendly) ---
        const ghostCutoff = new Date();
        ghostCutoff.setDate(ghostCutoff.getDate() - 30);

        // ✅ فلتر محسّن:
        // - حذف $ne: 'private' (0 users في هذا العدد يستخدمها)
        // - استبدال $or بـ $gte مباشر (MongoDB يستخدم range scan)
        // - الـ $nin للـ swiped/blocked يُطبّق بعد الـ index filter
        const filter = {
            isActive: true,
            lastLogin: { $gte: ghostCutoff },
            _id: {
                $ne: userId,
                $nin: [...swipedIds, ...blockedIds]
            },
            // ✅ استبعاد المخفيين (مع احتساب انتهاء المدة)
            $and: [
                // ✅ الجدد المخالفون (flagged) يُخفَون FLAGGED_HIDE_DAYS أيام من الرفع ثم يعودون (١٣ نوفمبر ٢٠٢٦):
                //    كان إخفاءً بلا مدة حتى المراجعة — 6300 حساب، والمخالفة نفسها لها سلّمها (حجب الرسالة، إيقاف المحادثات).
                //    العقوبات الفعلية (تعليق/إخفاء/حظر) تستبعدها الشروط الأخرى. flagged بلا تاريخ = قديم ← يظهر.
                {
                    $or: [
                        { 'newcomer.status': { $ne: 'flagged' } },
                        { 'newcomer.flaggedAt': { $not: { $gt: new Date(Date.now() - FLAGGED_HIDE_DAYS * 24 * 60 * 60 * 1000) } } }
                    ]
                },
                {
                    $or: [
                        { 'hidden.isHidden': { $ne: true } },
                        { 'hidden.hiddenUntil': { $ne: null, $lte: new Date() } }
                    ]
                },
                // ✅ استبعاد من أوقف ظهوره مؤقتاً (discoveryPaused) — مع احتساب انتهاء المدة
                {
                    $or: [
                        { 'discoveryPaused.enabled': { $ne: true } },
                        { 'discoveryPaused.until': { $ne: null, $lte: new Date() } }
                    ]
                }
            ]
        };

        // فلتر نشاط مخصص (اختياري) مثل ?lastActiveWithin=30d
        if (lastActiveWithin) {
            const match = lastActiveWithin.match(/^(\d+)(h|d|w|m)$/);
            if (match) {
                const val = parseInt(match[1]);
                const unit = match[2];
                const activeCutoff = new Date();
                if (unit === 'h') activeCutoff.setHours(activeCutoff.getHours() - val);
                else if (unit === 'd') activeCutoff.setDate(activeCutoff.getDate() - val);
                else if (unit === 'w') activeCutoff.setDate(activeCutoff.getDate() - val * 7);
                else if (unit === 'm') activeCutoff.setMonth(activeCutoff.getMonth() - val);
                // استبدال فلتر $or بفلتر أكثر صرامة
                filter.$or = [
                    { lastLogin: { $gte: activeCutoff } }
                ];
            }
        }

        // فلتر الجنس
        if (gender && ['male', 'female'].includes(gender)) {
            filter.gender = gender;
        }

        // فلتر الدولة (يُرسل كود ISO مثل SA / AE)
        // نطابق الكود + الاسم الإنجليزي الكامل (بيانات قديمة مخزّنة كاسم) لضمان الشمول
        if (country && typeof country === 'string' && country.trim()) {
            const c = country.trim();
            const fullName = COUNTRY_CODE_TO_NAME[c.toUpperCase()];
            filter.country = fullName ? { $in: [c, c.toUpperCase(), fullName] } : c;
        }

        // فلتر العمر
        if (minAge || maxAge) {
            filter.birthDate = {};
            if (maxAge) {
                const minDate = new Date();
                minDate.setFullYear(minDate.getFullYear() - parseInt(maxAge) - 1);
                filter.birthDate.$gte = minDate;
            }
            if (minAge) {
                const maxDate = new Date();
                maxDate.setFullYear(maxDate.getFullYear() - parseInt(minAge));
                filter.birthDate.$lte = maxDate;
            }
        }

        let users;
        let totalUsers;

        // نجلب عدد أكبر من المطلوب عشان نعمل scoring ثم نقص
        const fetchMultiplier = 2;
        const fetchLimit = limitNum * fetchMultiplier;

        // Helper: تحويل مستخدم إلى كرت
        const mapUserToCard = (u, distanceKm) => {
            const sortedPhotos = (u.photos || [])
                .slice()
                .sort((a, b) => (a.order || 0) - (b.order || 0));
            const mainPhoto = sortedPhotos[0] || null;
            const photoUrls = sortedPhotos
                .map(p => p.medium || p.original || p.thumbnail)
                .filter(Boolean)
                .map(getFullUrl);
            const rankScore = calculateRankScore(u, distanceKm);
            // ✅ احترام إعداد showDistance
            const hideDistance = u.showDistance === false;
            // ✅ احترام إعداد showLastSeen + stealthMode (premium)
            // لو المستخدم اختار إخفاء آخر ظهوره → نخفي lastLogin + isOnline
            const hidePresence = u.privacySettings?.showLastSeen === false || u.stealthMode === true;
            // ✅ احترام إعداد إخفاء العمر/الدولة
            const hideAge = u.showAge === false;
            const hideCountry = u.showCountry === false;
            return {
                _id: u._id,
                name: u.name,
                profileImage: mainPhoto && (mainPhoto.medium || mainPhoto.original || mainPhoto.thumbnail)
                    ? getFullUrl(mainPhoto.medium || mainPhoto.original || mainPhoto.thumbnail)
                    : getFullUrl(u.profileImage),
                photos: photoUrls,
                birthDate: hideAge ? null : u.birthDate,
                gender: u.gender,
                country: hideCountry ? null : u.country,
                bio: u.bio,
                // 💬 أسئلة التعارف — البطاقة تعرض أولها بزرّ «ردّ»
                prompts: serializePrompts(u.prompts),
                nameStyle: require('../utils/nameStyle').publicNameStyle(u.nameStyle, u.isPremium),
                avatarFrame: require('../utils/avatarFrame').publicAvatarFrame(u.avatarFrame, u.isPremium),
                isOnline: hidePresence ? false : u.isOnline,
                isPremium: u.isPremium,
                isVerified: u.verification?.isVerified || false,
                lastLogin: hidePresence ? null : u.lastLogin,
                distance: hideDistance ? null : distanceKm,
                // شارة الحساب الرسمي: role يُرسَل للمشرفين وحدهم (كالبحث)
                ...((u.role === 'admin' || u.role === 'superadmin') ? { role: u.role } : {}),
                _score: rankScore
            };
        };

        // إذا المستخدم الحالي لديه موقع
        const hasValidLocation = currentUser.location && currentUser.location.coordinates[0] !== 0 && currentUser.location.coordinates[1] !== 0;

        if (hasValidLocation) {
            // 1) جلب المستخدمين القريبين (لديهم موقع) بـ geoNear بدون حد مسافة
            const geoUsers = await User.aggregate([
                {
                    $geoNear: {
                        key: 'location',   // ⚠️ إلزامي: فهرسا 2dsphere على location (القديم + geo_discover) — بدونه يرفض MongoDB الاستعلام
                        near: currentUser.location,
                        distanceField: 'distance',
                        query: filter,
                        spherical: true
                    }
                },
                {
                    $project: {
                        name: 1, profileImage: 1, photos: 1, birthDate: 1,
                        gender: 1, country: 1, bio: 1, prompts: 1, nameStyle: 1, avatarFrame: 1, isOnline: 1,
                        isPremium: 1, distance: 1, lastLogin: 1,
                        createdAt: 1, updatedAt: 1, verification: 1, showDistance: 1,
                        privacySettings: 1, stealthMode: 1, showAge: 1, showCountry: 1,
                        newcomer: 1, role: 1
                    }
                },
                { $limit: fetchLimit }
            ]);

            const geoUserIds = geoUsers.map(u => u._id);

            // 2) جلب المستخدمين الذين لم يظهروا في geoNear (بدون موقع أو موقع [0,0])
            const noGeoFilter = { ...filter };
            noGeoFilter._id = {
                $ne: userId,
                $nin: [...swipedIds, ...blockedIds, ...geoUserIds]
            };

            // ⚠️ مجموعة ثانية **مرتّبة بآخر نشاط ومحدودة**:
            //    - كان limit(Math.max(0, …)) يُنتج 0 = بلا حدّ في MongoDB → ~38 ألف Document في كل
            //      طلب (تجمّد event loop حتى 2.6ث). وحذفها كلياً (e2f2597) جعل المرشّحين أقرب 40 فقط
            //      مهما كان نشاطهم — لمستخدم حقيقي: 0 نشط خلال ساعة و29/40 أقدم من 7 أيام.
            //    - الآن: الأحدث نشاطاً ممن لم يظهر في geoNear، بحدّ يكفي الصفحة المطلوبة (~200ms).
            //      ثم ترتيب الكل بـ calculateRankScore (النشاط أولاً) كما كان.
            const noGeoLimit = Math.min(300, Math.max(fetchLimit, pageNum * limitNum + limitNum)); // سقف: page/limit بلا حدّ من العميل
            const noLocationUsers = await User.find(noGeoFilter)
                .select('name profileImage photos birthDate gender country bio prompts nameStyle avatarFrame isOnline isPremium verification.isVerified lastLogin createdAt updatedAt privacySettings stealthMode showAge showCountry newcomer role')
                .sort({ lastLogin: -1 })
                .limit(noGeoLimit)
                .lean();

            // 3) دمج النتائج
            const geoCards = geoUsers.map(u => {
                const distanceKm = Math.round(u.distance / 1000);
                return mapUserToCard(u, distanceKm);
            });

            // lean: نفس شكل بطاقات geoNear (كائنات خام) — لا toObject
            const noGeoCards = noLocationUsers.map(u => mapUserToCard(u, null));

            users = [...geoCards, ...noGeoCards];

            // ✅ خوارزمية العرض الطبقية: النشاط أولاً، و Premium/التوثيق/القرب معدّلات داخل الطبقة
            users.sort((a, b) => b._score - a._score);

            totalUsers = users.length;
            const startIdx = (pageNum - 1) * limitNum;
            users = users.slice(startIdx, startIdx + limitNum);
            users = users.map(u => { delete u._score; return u; });

        } else {
            // بدون موقع - ترتيب بالنقاط فقط
            const rawUsers = await User.find(filter)
                .select('name profileImage photos birthDate gender country bio prompts nameStyle avatarFrame isOnline isPremium verification.isVerified lastLogin createdAt updatedAt privacySettings stealthMode showAge showCountry newcomer role')
                .limit(fetchLimit);

            users = rawUsers.map(u => mapUserToCard(u.toObject(), null));

            // ✅ ترتيب طبقي بالنقاط (النشاط أولاً)
            users.sort((a, b) => b._score - a._score);

            // عدّ مرشّحي الاكتشاف (~13 ألف مستند مفحوص، ألف مرة/ساعة) لا يتغيّر في دقائق — 10 دقائق لكل مستخدم وفلاتره
            //   بعدّ مشترك بين المستخدمين بنفس الفلاتر ناقص من سحبتهم/حظرتهم (utils/countCache.countExcluding)
            const filtersKey = `${gender || ''}:${country || ''}:${minAge || ''}:${maxAge || ''}:${lastActiveWithin || ''}`;
            totalUsers = await countExcluding(User, filter, [userId, ...swipedIds, ...blockedIds], {
                sharedKey: `cards:all:${filtersKey}`,
                userKey: `cards:${userId}:${filtersKey}:excluded`
            });
            const startIdx = (pageNum - 1) * limitNum;
            users = users.slice(startIdx, startIdx + limitNum);
            users = users.map(u => { delete u._score; return u; });
        }

        const responseData = {
            success: true,
            data: {
                cards: users,
                total: totalUsers,
                currentPage: pageNum,
                totalPages: Math.ceil(totalUsers / limitNum)
            }
        };

        // ✅ تخزين في الـ cache
        cardsCache.set(cacheKey, responseData);

        res.json(responseData);

    } catch (error) {
        console.error('خطأ في جلب البطاقات:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   GET /api/swipes/likes-me
// @desc    من أعجب بي (ميزة بريميوم)
// @access  Protected + Premium
router.get('/likes-me', protect, requirePremium, async (req, res) => {
    try {
        const { page = 1, limit = 20 } = req.query;
        const userId = req.user._id;
        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);

        // جلب من أعجب بي ولم أعمل لهم سوايب بعد
        const mySwipedIds = await Swipe.find({ swiper: userId }).distinct('swiped');

        // 🚫 استبعد المحظورين بالاتجاهين — إعجاب سابق للحظر يجب ألا يظهر بعده
        const [meDoc, blockedMeIds] = await Promise.all([
            User.findById(userId).select('blockedUsers').lean(),
            User.distinct('_id', { blockedUsers: userId })
        ]);
        const excludedSwipers = [
            ...mySwipedIds,
            ...(meDoc?.blockedUsers || []),
            ...blockedMeIds
        ];

        const likesFilter = {
            swiped: userId,
            type: { $in: ['like', 'superlike'] },
            swiper: { $nin: excludedSwipers }
        };

        const likes = await Swipe.find(likesFilter)
            .populate('swiper', 'name profileImage birthDate showAge gender country bio isOnline isPremium verification.isVerified isActive selfHidden.active bannedWords.isBanned suspension.isSuspended suspension.level')
            .sort({ createdAt: -1 })
            .limit(limitNum)
            .skip((pageNum - 1) * limitNum);

        const total = await Swipe.countDocuments(likesFilter);

        const { isUserFullyBanned } = require('./mobile/helpers');
        const formattedLikes = likes.filter(like => like.swiper).map(like => isUserFullyBanned(like.swiper) ? ({
            // مخفي/محظور ← «مستخدم غير متاح» بلا صورة ولا تفاصيل
            _id: like._id,
            type: like.type,
            createdAt: like.createdAt,
            user: {
                _id: like.swiper._id,
                name: like.swiper.selfHidden?.active ? 'مستخدم غير متاح' : 'مستخدم محظور',
                profileImage: null,
                isOnline: false,
                isPremium: false,
                isVerified: false,
                isSuspendedAccount: true,
                ...(like.swiper.selfHidden?.active ? { isDeactivatedAccount: true } : {})
            }
        }) : ({
            _id: like._id,
            type: like.type,
            createdAt: like.createdAt,
            user: {
                _id: like.swiper._id,
                name: like.swiper.name,
                profileImage: getFullUrl(like.swiper.profileImage),
                birthDate: like.swiper.birthDate,
                age: like.swiper.birthDate && like.swiper.showAge !== false
                    ? Math.floor((Date.now() - new Date(like.swiper.birthDate).getTime()) / (365.25 * 24 * 3600 * 1000))
                    : null,
                gender: like.swiper.gender,
                country: like.swiper.country,
                bio: like.swiper.bio,
                isOnline: like.swiper.isOnline,
                isPremium: like.swiper.isPremium,
                isVerified: like.swiper.verification?.isVerified || false
            }
        }));

        res.json({
            success: true,
            data: {
                likes: formattedLikes,
                total,
                currentPage: pageNum,
                totalPages: Math.ceil(total / limitNum)
            }
        });

    } catch (error) {
        console.error('خطأ في جلب الإعجابات:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   GET /api/swipes/my-likes
// @desc    من أعجبت به
// @access  Protected
router.get('/my-likes', protect, async (req, res) => {
    try {
        const { page = 1, limit = 20 } = req.query;
        const userId = req.user._id;
        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);

        const likesFilter = {
            swiper: userId,
            type: { $in: ['like', 'superlike'] }
        };

        const likes = await Swipe.find(likesFilter)
            .populate('swiped', 'name profileImage birthDate gender country bio isOnline isPremium verification.isVerified isActive selfHidden.active bannedWords.isBanned suspension.isSuspended suspension.level')
            .sort({ createdAt: -1 })
            .limit(limitNum)
            .skip((pageNum - 1) * limitNum);

        const total = await Swipe.countDocuments(likesFilter);

        const { isUserFullyBanned } = require('./mobile/helpers');
        const formattedLikes = likes.filter(like => like.swiped).map(like => isUserFullyBanned(like.swiped) ? ({
            // مخفي/محظور ← «مستخدم غير متاح» بلا صورة ولا تفاصيل
            _id: like._id,
            type: like.type,
            createdAt: like.createdAt,
            user: {
                _id: like.swiped._id,
                name: like.swiped.selfHidden?.active ? 'مستخدم غير متاح' : 'مستخدم محظور',
                profileImage: null,
                isOnline: false,
                isPremium: false,
                isVerified: false,
                isSuspendedAccount: true,
                ...(like.swiped.selfHidden?.active ? { isDeactivatedAccount: true } : {})
            }
        }) : ({
            _id: like._id,
            type: like.type,
            createdAt: like.createdAt,
            user: {
                _id: like.swiped._id,
                name: like.swiped.name,
                profileImage: getFullUrl(like.swiped.profileImage),
                birthDate: like.swiped.birthDate,
                gender: like.swiped.gender,
                country: like.swiped.country,
                bio: like.swiped.bio,
                isOnline: like.swiped.isOnline,
                isPremium: like.swiped.isPremium,
                isVerified: like.swiped.verification?.isVerified || false
            }
        }));

        res.json({
            success: true,
            data: {
                likes: formattedLikes,
                total,
                currentPage: pageNum,
                totalPages: Math.ceil(total / limitNum)
            }
        });

    } catch (error) {
        console.error('خطأ في جلب إعجاباتي:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   GET /api/swipes/admin/list
// @desc    قائمة جميع السوايبات (أدمن)
// @access  Admin
router.get('/admin/list', protect, adminOnly, async (req, res) => {
    try {
        const { page = 1, limit = 20, type } = req.query;
        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);

        const filter = {};
        if (type && ['like', 'dislike', 'superlike'].includes(type)) {
            filter.type = type;
        }

        const swipes = await Swipe.find(filter)
            .populate('swiper', 'name email profileImage isPremium verification.isVerified')
            .populate('swiped', 'name email profileImage isPremium verification.isVerified')
            .sort({ createdAt: -1 })
            .limit(limitNum)
            .skip((pageNum - 1) * limitNum);

        const total = await Swipe.countDocuments(filter);

        res.json({
            success: true,
            data: {
                swipes,
                total,
                currentPage: pageNum,
                totalPages: Math.ceil(total / limitNum)
            }
        });

    } catch (error) {
        console.error('خطأ في جلب قائمة السوايبات:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   GET /api/swipes/stats
// @desc    إحصائيات السوايب (أدمن)
// @access  Admin
router.get('/stats', protect, adminOnly, async (req, res) => {
    try {
        const { get, set } = require('../utils/cache');
        const CACHE_KEY = 'swipes_stats';
        const cached = get(CACHE_KEY);
        if (cached) return res.json(cached);

        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        // ⚠️ countDocuments() بلا فلتر كان COLLSCAN على 28 مليون (16ث)، وعدّ dislike يمشي على
        //    ~22 مليون مفتاح — نفس ما أُصلح في routes/stats.js: عدّاد تقديري + اشتقاق بالطرح.
        const [totalSwipes, totalLikes, totalSuperlikes, swipesLast7Days] = await Promise.all([
            Swipe.estimatedDocumentCount(),
            Swipe.countDocuments({ type: 'like' }),
            Swipe.countDocuments({ type: 'superlike' }),
            Swipe.countDocuments({ createdAt: { $gte: sevenDaysAgo } })
        ]);
        const totalDislikes = Math.max(0, totalSwipes - totalLikes - totalSuperlikes);

        const likeRate = totalSwipes > 0
            ? Math.round(((totalLikes + totalSuperlikes) / totalSwipes) * 100)
            : 0;

        const payload = {
            success: true,
            data: { totalSwipes, totalLikes, totalDislikes, totalSuperlikes, swipesLast7Days, likeRate }
        };
        set(CACHE_KEY, payload, 60); // cache 60s
        res.json(payload);

    } catch (error) {
        console.error('خطأ في جلب إحصائيات السوايب:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

module.exports = router;
