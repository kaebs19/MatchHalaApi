const express = require('express');
const router = express.Router();
const User = require('../models/User');
const { protect: auth } = require('../middleware/auth');
const { body, param, validationResult } = require('express-validator');

// ==================== إعدادات الخصوصية العامة ====================

/**
 * @route   GET /api/privacy/settings
 * @desc    الحصول على إعدادات الخصوصية الحالية
 * @access  Private
 */
router.get('/settings', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id)
            .select('privacySettings blockedUsers mutedConversations acceptingRequests premiumOnlyRequests isPremium premiumExpiresAt');

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        res.json({
            success: true,
            data: {
                privacySettings: user.privacySettings,
                blockedUsersCount: user.blockedUsers?.length || 0,
                mutedConversationsCount: user.mutedConversations?.length || 0,
                // 📨 إعدادات الطلبات — الحالة الفعلية من السيرفر (كانت الواجهة تعتمد على
                //    ذاكرة الجهاز فتُظهر «مفعّل» لطلبات موقوفة من جهاز آخر). premiumOnlyRequests
                //    لا يسري إلا مع اشتراك ساري (راجع POST /conversations/request).
                requestSettings: {
                    acceptingRequests: user.acceptingRequests !== false,
                    premiumOnlyRequests: user.premiumOnlyRequests === true,
                    premiumActive: !!(user.isPremium && user.premiumExpiresAt && user.premiumExpiresAt > new Date())
                }
            }
        });
    } catch (error) {
        console.error('خطأ في جلب إعدادات الخصوصية:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

/**
 * @route   PUT /api/privacy/settings
 * @desc    تحديث إعدادات الخصوصية
 * @access  Private
 */
router.put('/settings', [
    auth,
    body('profileVisibility')
        .optional()
        .isIn(['public', 'contacts', 'private'])
        .withMessage('قيمة غير صالحة لإظهار الملف الشخصي'),
    body('showLastSeen')
        .optional()
        .isBoolean()
        .withMessage('يجب أن تكون قيمة منطقية'),
    body('notificationSound')
        .optional()
        .isBoolean()
        .withMessage('يجب أن تكون قيمة منطقية')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { profileVisibility, showLastSeen, notificationSound } = req.body;

        const updateFields = {};
        if (profileVisibility !== undefined) {
            updateFields['privacySettings.profileVisibility'] = profileVisibility;
        }
        if (showLastSeen !== undefined) {
            updateFields['privacySettings.showLastSeen'] = showLastSeen;
        }
        if (notificationSound !== undefined) {
            updateFields['privacySettings.notificationSound'] = notificationSound;
        }

        const user = await User.findByIdAndUpdate(
            req.user.id,
            { $set: updateFields },
            { returnDocument: 'after' }
        ).select('privacySettings');

        res.json({
            success: true,
            message: 'تم تحديث إعدادات الخصوصية بنجاح',
            data: user.privacySettings
        });
    } catch (error) {
        console.error('خطأ في تحديث إعدادات الخصوصية:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

// ==================== إخفاء الملف الشخصي ====================

/**
 * @route   PUT /api/privacy/profile-visibility
 * @desc    تغيير إعداد إظهار الملف الشخصي
 * @access  Private
 */
router.put('/profile-visibility', [
    auth,
    body('visibility')
        .isIn(['public', 'contacts', 'private'])
        .withMessage('القيمة يجب أن تكون: public, contacts, أو private')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { visibility } = req.body;

        await User.findByIdAndUpdate(req.user.id, {
            'privacySettings.profileVisibility': visibility
        });

        const visibilityMessages = {
            'public': 'ملفك الشخصي مرئي للجميع',
            'contacts': 'ملفك الشخصي مرئي لجهات الاتصال فقط',
            'private': 'ملفك الشخصي مخفي'
        };

        res.json({
            success: true,
            message: visibilityMessages[visibility],
            data: { profileVisibility: visibility }
        });
    } catch (error) {
        console.error('خطأ في تغيير إظهار الملف الشخصي:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

// ==================== إخفاء آخر ظهور ====================

/**
 * @route   PUT /api/privacy/last-seen
 * @desc    تفعيل/إلغاء إظهار آخر ظهور
 * @access  Private
 */
router.put('/last-seen', [
    auth,
    body('show')
        .isBoolean()
        .withMessage('يجب أن تكون قيمة منطقية (true/false)')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { show } = req.body;

        await User.findByIdAndUpdate(req.user.id, {
            'privacySettings.showLastSeen': show
        });

        res.json({
            success: true,
            message: show ? 'تم تفعيل إظهار آخر ظهور' : 'تم إخفاء آخر ظهور',
            data: { showLastSeen: show }
        });
    } catch (error) {
        console.error('خطأ في تغيير إعداد آخر ظهور:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

// ==================== حظر المستخدمين ====================

/**
 * @route   GET /api/privacy/blocked
 * @desc    الحصول على قائمة المستخدمين المحظورين
 * @access  Private
 */
router.get('/blocked', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id)
            .populate('blockedUsers', 'name profileImage isOnline');

        res.json({
            success: true,
            data: {
                blockedUsers: user.blockedUsers || [],
                count: user.blockedUsers?.length || 0
            }
        });
    } catch (error) {
        console.error('خطأ في جلب قائمة المحظورين:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

/**
 * @route   POST /api/privacy/block/:userId
 * @desc    حظر مستخدم
 * @access  Private
 */
router.post('/block/:userId', [
    auth,
    param('userId').isMongoId().withMessage('معرف المستخدم غير صالح')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { userId } = req.params;

        // التحقق من عدم حظر النفس
        if (userId === req.user.id) {
            return res.status(400).json({
                success: false,
                message: 'لا يمكنك حظر نفسك'
            });
        }

        // التحقق من وجود المستخدم المراد حظره
        const userToBlock = await User.findById(userId);
        if (!userToBlock) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // التحقق من عدم الحظر مسبقاً
        const currentUser = await User.findById(req.user.id);
        if (currentUser.blockedUsers?.includes(userId)) {
            return res.status(400).json({
                success: false,
                message: 'هذا المستخدم محظور بالفعل'
            });
        }

        // إضافة للقائمة المحظورة (ثنائي الاتجاه)
        await User.findByIdAndUpdate(req.user.id, {
            $addToSet: { blockedUsers: userId }
        });

        // ✅ المحادثة تختفي عند المحظور — هذا هو الحظر نفسه.
        //    ⚠️ كان يضبط status='rejected' وisActive=false، و'rejected' ضمن
        //    الحالات الافتراضية التي تعرضها قائمة المحادثات، فتبقى ظاهرة
        //    للطرفين. وفكّ الحظر لا يلمس status إطلاقاً فالضرر دائم.
        //    الإخفاء عبر hiddenFor قابل للتراجع، ومنع الإرسال مكفول أصلاً
        //    بـ blockGuardForConversation في بوابة الإرسال.
        const Conversation = require('../models/Conversation');
        // ⚠️ (١ أكتوبر ٢٠٢٦) لا إخفاء عند المحظور بعد الآن: تبقى المحادثة للقراءة فقط ويرى
        //    «هذا المستخدم غير متاح» (محايدة — نفسها للحساب المحذوف/الموقوف)، بلا صورة الحاظر
        //    ولا حالته (blockState في GET /mobile/conversations). الإرسال ممنوع بـ blockGuard.
        //    الاختفاء كان يُربك («أين محادثتي؟») ويكشف الحظر أكثر من رسالة محايدة.
        const hideForBlocked = null;
        if (typeof global.invalidatePartnersCache === 'function') {
            global.invalidatePartnersCache(String(req.user.id));
            global.invalidatePartnersCache(String(userId));
        }
        require('../utils/blockStateEvent').emitBlockStateChange(String(req.user.id), String(userId), true);

        // ✅ عند الحاظر تبقى المحادثة افتراضياً — قد يحتاجها إثباتاً عند
        //    الإبلاغ. تُخفى فقط لو طلب ذلك صراحةً من نافذة تأكيد الحظر.
        if (req.body?.deleteConversation === true) {
            await Conversation.updateMany(
                {
                    type: 'private',
                    participants: { $all: [req.user.id, userId] },
                    'hiddenFor.user': { $ne: req.user.id }
                },
                {
                    $push: { hiddenFor: { user: req.user.id, hiddenAt: new Date(), reason: 'block' } }
                }
            );
        }

        // 👥 الحظر يزيل الصداقة/الطلبات القائمة تلقائياً (أي اتجاه) + التنظيف من القوائم والتثبيت
        const Friendship = require('../models/Friendship');
        const FriendList = require('../models/FriendList');
        await Promise.all([
            Friendship.deleteMany({
                $or: [
                    { requester: req.user.id, recipient: userId },
                    { requester: userId, recipient: req.user.id }
                ]
            }),
            FriendList.updateMany({ owner: req.user.id }, { $pull: { members: userId } }),
            FriendList.updateMany({ owner: userId }, { $pull: { members: req.user.id } }),
            User.updateOne({ _id: req.user.id }, { $pull: { pinnedFriends: userId } }),
            User.updateOne({ _id: userId }, { $pull: { pinnedFriends: req.user.id } })
        ]);

        res.json({
            success: true,
            message: `تم حظر ${userToBlock.name} بنجاح. لن يتمكن من رؤيتك أو التواصل معك`,
            data: {
                blockedUserId: userId,
                conversationHidden: (hideForBlocked?.modifiedCount || 0) > 0
            }
        });
    } catch (error) {
        console.error('خطأ في حظر المستخدم:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

/**
 * @route   DELETE /api/privacy/unblock/:userId
 * @desc    إلغاء حظر مستخدم
 * @access  Private
 */
router.delete('/unblock/:userId', [
    auth,
    param('userId').isMongoId().withMessage('معرف المستخدم غير صالح')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { userId } = req.params;

        const user = await User.findById(req.user.id);
        if (!user.blockedUsers?.includes(userId)) {
            return res.status(400).json({
                success: false,
                message: 'هذا المستخدم غير محظور'
            });
        }

        await User.findByIdAndUpdate(req.user.id, {
            $pull: { blockedUsers: userId }
        });

        // ✅ إعادة إظهار المحادثة لمن أُخفيت عنه بسبب الحظر — الطرفين.
        //    بدونها يبقى الإخفاء دائماً ولا يُصلحه فكّ الحظر.
        const Conversation = require('../models/Conversation');
        await Conversation.updateMany(
            {
                type: 'private',
                participants: { $all: [req.user.id, userId] }
            },
            {
                $pull: { hiddenFor: { user: { $in: [req.user.id, userId] }, reason: 'block' } }
            }
        );
        if (typeof global.invalidatePartnersCache === 'function') {
            global.invalidatePartnersCache(String(req.user.id));
            global.invalidatePartnersCache(String(userId));
        }
        require('../utils/blockStateEvent').emitBlockStateChange(String(req.user.id), String(userId), false);

        res.json({
            success: true,
            message: 'تم إلغاء الحظر بنجاح',
            data: { unblockedUserId: userId }
        });
    } catch (error) {
        console.error('خطأ في إلغاء حظر المستخدم:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

/**
 * @route   GET /api/privacy/is-blocked/:userId
 * @desc    التحقق إذا كان مستخدم محظور
 * @access  Private
 */
router.get('/is-blocked/:userId', [
    auth,
    param('userId').isMongoId().withMessage('معرف المستخدم غير صالح')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        // ✅ الحظر متبادل الأثر — نُرجع الاتجاهين حتى يقفل العميل المراسلة في الحالتين
        const [user, target] = await Promise.all([
            User.findById(req.user.id).select('blockedUsers').lean(),
            User.findById(req.params.userId).select('blockedUsers').lean()
        ]);

        const me = String(req.user.id);
        const them = String(req.params.userId);
        const isBlocked = (user?.blockedUsers || []).some(id => String(id) === them);
        const blockedByThem = (target?.blockedUsers || []).some(id => String(id) === me);

        res.json({
            success: true,
            data: {
                isBlocked,                              // أنا حظرته
                blockedByThem,                          // هو حظرني
                cannotContact: isBlocked || blockedByThem
            }
        });
    } catch (error) {
        console.error('خطأ في التحقق من الحظر:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

// ==================== كتم الإشعارات ====================

/**
 * @route   GET /api/privacy/muted
 * @desc    الحصول على قائمة المحادثات المكتومة
 * @access  Private
 */
router.get('/muted', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id)
            .populate('mutedConversations.conversationId');

        // تصفية المحادثات المنتهية كتمها
        const now = new Date();
        const activeMuted = (user.mutedConversations || []).filter(m => {
            return !m.mutedUntil || m.mutedUntil > now;
        });

        res.json({
            success: true,
            data: {
                mutedConversations: activeMuted,
                count: activeMuted.length
            }
        });
    } catch (error) {
        console.error('خطأ في جلب المحادثات المكتومة:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

/**
 * @route   POST /api/privacy/mute/:conversationId
 * @desc    كتم محادثة
 * @access  Private
 */
router.post('/mute/:conversationId', [
    auth,
    param('conversationId').isMongoId().withMessage('معرف المحادثة غير صالح'),
    body('duration')
        .optional()
        .isIn(['1h', '8h', '1d', '7d', 'forever'])
        .withMessage('مدة غير صالحة')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { conversationId } = req.params;
        const { duration = 'forever' } = req.body;

        // حساب تاريخ انتهاء الكتم
        let mutedUntil = null;
        const now = new Date();

        switch (duration) {
            case '1h':
                mutedUntil = new Date(now.getTime() + 60 * 60 * 1000);
                break;
            case '8h':
                mutedUntil = new Date(now.getTime() + 8 * 60 * 60 * 1000);
                break;
            case '1d':
                mutedUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
                break;
            case '7d':
                mutedUntil = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
                break;
            case 'forever':
            default:
                mutedUntil = null;
        }

        // إزالة الكتم السابق إن وجد
        await User.findByIdAndUpdate(req.user.id, {
            $pull: { mutedConversations: { conversationId } }
        });

        // إضافة الكتم الجديد
        await User.findByIdAndUpdate(req.user.id, {
            $push: {
                mutedConversations: {
                    conversationId,
                    mutedUntil
                }
            }
        });

        const durationMessages = {
            '1h': 'ساعة واحدة',
            '8h': '8 ساعات',
            '1d': 'يوم واحد',
            '7d': 'أسبوع',
            'forever': 'دائماً'
        };

        res.json({
            success: true,
            message: `تم كتم المحادثة لمدة ${durationMessages[duration]}`,
            data: {
                conversationId,
                mutedUntil,
                duration
            }
        });
    } catch (error) {
        console.error('خطأ في كتم المحادثة:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

/**
 * @route   DELETE /api/privacy/unmute/:conversationId
 * @desc    إلغاء كتم محادثة
 * @access  Private
 */
router.delete('/unmute/:conversationId', [
    auth,
    param('conversationId').isMongoId().withMessage('معرف المحادثة غير صالح')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { conversationId } = req.params;

        await User.findByIdAndUpdate(req.user.id, {
            $pull: { mutedConversations: { conversationId } }
        });

        res.json({
            success: true,
            message: 'تم إلغاء كتم المحادثة',
            data: { conversationId }
        });
    } catch (error) {
        console.error('خطأ في إلغاء كتم المحادثة:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

/**
 * @route   GET /api/privacy/is-muted/:conversationId
 * @desc    التحقق إذا كانت محادثة مكتومة
 * @access  Private
 */
router.get('/is-muted/:conversationId', [
    auth,
    param('conversationId').isMongoId().withMessage('معرف المحادثة غير صالح')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const user = await User.findById(req.user.id);
        const mutedConv = user.mutedConversations?.find(
            m => m.conversationId.toString() === req.params.conversationId
        );

        let isMuted = false;
        let mutedUntil = null;

        if (mutedConv) {
            if (!mutedConv.mutedUntil || mutedConv.mutedUntil > new Date()) {
                isMuted = true;
                mutedUntil = mutedConv.mutedUntil;
            }
        }

        res.json({
            success: true,
            data: { isMuted, mutedUntil }
        });
    } catch (error) {
        console.error('خطأ في التحقق من كتم المحادثة:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

// ==================== صوت الإشعارات ====================

/**
 * @route   PUT /api/privacy/notification-sound
 * @desc    تفعيل/إلغاء صوت الإشعارات
 * @access  Private
 */
router.put('/notification-sound', [
    auth,
    body('enabled')
        .isBoolean()
        .withMessage('يجب أن تكون قيمة منطقية (true/false)')
], async (req, res) => {
    try {
        const errors = validationResult(req);
        if (!errors.isEmpty()) {
            return res.status(400).json({
                success: false,
                errors: errors.array()
            });
        }

        const { enabled } = req.body;

        await User.findByIdAndUpdate(req.user.id, {
            'privacySettings.notificationSound': enabled
        });

        res.json({
            success: true,
            message: enabled ? 'تم تفعيل صوت الإشعارات' : 'تم إلغاء صوت الإشعارات',
            data: { notificationSound: enabled }
        });
    } catch (error) {
        console.error('خطأ في تغيير إعداد صوت الإشعارات:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

// ==================== عدم الإزعاج ====================

/**
 * @route   PUT /api/privacy/do-not-disturb
 * @desc    تفعيل/إلغاء وضع عدم الإزعاج مع ساعات هادئة
 * @access  Private
 */
router.put('/do-not-disturb', auth, async (req, res) => {
    try {
        const { enabled, startHour, startMinute, endHour, endMinute } = req.body;

        const updateFields = {};
        if (enabled !== undefined) {
            updateFields['privacySettings.doNotDisturb.enabled'] = !!enabled;
        }
        if (startHour !== undefined) {
            updateFields['privacySettings.doNotDisturb.startHour'] = Math.min(23, Math.max(0, parseInt(startHour)));
        }
        if (startMinute !== undefined) {
            updateFields['privacySettings.doNotDisturb.startMinute'] = Math.min(59, Math.max(0, parseInt(startMinute)));
        }
        if (endHour !== undefined) {
            updateFields['privacySettings.doNotDisturb.endHour'] = Math.min(23, Math.max(0, parseInt(endHour)));
        }
        if (endMinute !== undefined) {
            updateFields['privacySettings.doNotDisturb.endMinute'] = Math.min(59, Math.max(0, parseInt(endMinute)));
        }

        const user = await User.findByIdAndUpdate(
            req.user.id,
            { $set: updateFields },
            { returnDocument: 'after' }
        ).select('privacySettings.doNotDisturb');

        res.json({
            success: true,
            message: enabled ? 'تم تفعيل عدم الإزعاج' : 'تم إلغاء عدم الإزعاج',
            data: { doNotDisturb: user.privacySettings.doNotDisturb }
        });
    } catch (error) {
        console.error('خطأ في تغيير إعداد عدم الإزعاج:', error);
        res.status(500).json({
            success: false,
            message: 'حدث خطأ في الخادم'
        });
    }
});

/**
 * @route   GET /api/privacy/do-not-disturb
 * @desc    الحصول على إعدادات عدم الإزعاج
 * @access  Private
 */
router.get('/do-not-disturb', auth, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('privacySettings.doNotDisturb');
        res.json({
            success: true,
            data: {
                doNotDisturb: user.privacySettings?.doNotDisturb || {
                    enabled: false,
                    startHour: 23,
                    startMinute: 0,
                    endHour: 7,
                    endMinute: 0
                }
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'حدث خطأ في الخادم' });
    }
});



// ✅ Premium: invisibleRead toggle
router.put('/invisible-read', auth, async (req, res) => {
    try {
        const { enabled } = req.body;
        const user = await User.findById(req.user._id);
        if (!user || !user.isPremium) {
            return res.status(403).json({ success: false, message: 'هذه الميزة للمشتركين فقط', premiumRequired: true });
        }
        if (!user.privacySettings) user.privacySettings = {};
        user.privacySettings.invisibleRead = !!enabled;
        await user.save();
        res.json({ success: true, data: { invisibleRead: !!enabled } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ✅ Premium: custom name color
router.put('/name-color', auth, async (req, res) => {
    try {
        const { color } = req.body; // hex string like #FF6B9D or null
        const user = await User.findById(req.user._id);
        if (!user || !user.isPremium) {
            return res.status(403).json({ success: false, message: 'هذه الميزة للمشتركين فقط', premiumRequired: true });
        }
        if (color && !/^#[0-9A-Fa-f]{6}$/.test(color)) {
            return res.status(400).json({ success: false, message: 'صيغة اللون غير صالحة' });
        }
        user.customNameColor = color || null;
        await user.save();
        res.json({ success: true, data: { customNameColor: user.customNameColor } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});



// ✅ Privacy: قبول/إيقاف طلبات المحادثة الجديدة
router.put('/accepting-requests', auth, async (req, res) => {
    try {
        const { enabled } = req.body;
        await User.findByIdAndUpdate(req.user._id, { acceptingRequests: !!enabled });
        res.json({ success: true, data: { acceptingRequests: !!enabled } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// 👥 Privacy: من يستطيع إرسال طلب صداقة لي؟ everyone | contacts | nobody
router.put('/friend-requests', auth, async (req, res) => {
    try {
        const { friendRequests } = req.body;
        if (!['everyone', 'contacts', 'nobody'].includes(friendRequests)) {
            return res.status(400).json({ success: false, message: 'قيمة غير صالحة (everyone/contacts/nobody)' });
        }
        await User.findByIdAndUpdate(req.user._id, {
            $set: { 'privacySettings.friendRequests': friendRequests }
        });
        res.json({ success: true, data: { friendRequests } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// 👥 Privacy: إشعار أصدقائي عند اتصالي
router.put('/notify-friends-online', auth, async (req, res) => {
    try {
        const { enabled } = req.body;
        await User.findByIdAndUpdate(req.user._id, {
            $set: { 'privacySettings.notifyFriendsOnline': !!enabled }
        });
        res.json({ success: true, data: { notifyFriendsOnline: !!enabled } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// 📊 Privacy: إظهار أرقام الملف (الأصدقاء والإعجابات) للآخرين
router.put('/show-profile-stats', auth, async (req, res) => {
    try {
        const { enabled } = req.body;
        await User.updateOne({ _id: req.user._id }, { $set: { 'privacySettings.showProfileStats': !!enabled } });
        res.json({ success: true, data: { showProfileStats: !!enabled } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ✅ Privacy: Premium-only requests
router.put('/premium-only-requests', auth, async (req, res) => {
    try {
        const { enabled } = req.body;
        const user = await User.findById(req.user._id);
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        if (enabled && !user.isPremium) {
            return res.status(403).json({ success: false, message: 'هذه الميزة للمشتركين فقط', premiumRequired: true });
        }
        user.premiumOnlyRequests = !!enabled;
        await user.save();
        res.json({ success: true, data: { premiumOnlyRequests: !!enabled } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ✅ Privacy: إخفاء العمر
router.put('/show-age', auth, async (req, res) => {
    try {
        const { show } = req.body;
        await User.findByIdAndUpdate(req.user._id, { showAge: !!show });
        res.json({ success: true, data: { showAge: !!show } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});


// ✅ Privacy: إخفاء الدولة
router.put('/show-country', auth, async (req, res) => {
    try {
        const { show } = req.body;
        await User.findByIdAndUpdate(req.user._id, { showCountry: !!show });
        res.json({ success: true, data: { showCountry: !!show } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ✅ Phase 2: المستخدم يفعّل/يطفئ السماح بعرض المحتوى الحساس
// PUT /privacy/sensitive-content
router.put('/sensitive-content', auth, async (req, res) => {
    try {
        const { enabled } = req.body;
        const user = await User.findById(req.user._id);
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });

        // فحص العمر — لا يُسمح للقاصرين بتفعيل الإعداد
        if (enabled === true) {
            const Settings = require('../models/Settings');
            const settings = await Settings.getSettings();
            const sc = settings.sensitiveContent || {};
            const minAge = sc.minAge || 18;

            if (!user.birthDate) {
                return res.status(400).json({
                    success: false,
                    message: 'الرجاء إكمال تاريخ الميلاد أولاً',
                    code: 'NO_BIRTHDATE'
                });
            }

            const ageMs = Date.now() - new Date(user.birthDate).getTime();
            const userAge = Math.floor(ageMs / (365.25 * 24 * 60 * 60 * 1000));
            if (userAge < minAge) {
                return res.status(403).json({
                    success: false,
                    message: `هذا الخيار للبالغين فقط (${minAge}+)`,
                    code: 'AGE_RESTRICTED'
                });
            }

            // فحص الميزة مفعّلة من admin
            if (!sc.featureEnabled) {
                return res.status(403).json({
                    success: false,
                    message: 'الميزة غير متاحة حالياً',
                    code: 'FEATURE_DISABLED'
                });
            }
        }

        if (!user.privacySettings) user.privacySettings = {};
        user.privacySettings.allowSensitiveContent = !!enabled;
        user.privacySettings.sensitiveContentEnabledAt = enabled ? new Date() : null;
        await user.save();

        res.json({
            success: true,
            data: {
                allowSensitiveContent: !!enabled,
                sensitiveContentEnabledAt: user.privacySettings.sensitiveContentEnabledAt
            }
        });
    } catch (error) {
        console.error('Update sensitive-content (user) error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

module.exports = router;
