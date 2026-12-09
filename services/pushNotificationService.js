// Push Notification Service
// خدمة إرسال الإشعارات الفورية عبر Firebase Cloud Messaging

const {
    sendToDevice,
    sendToMultipleDevices,
    sendToTopic,
    subscribeToTopic,
    unsubscribeFromTopic
} = require('../config/firebase');
const User = require('../models/User');
const Notification = require('../models/Notification');
const { getTypeMeta, isChannelType, isAdminOnlyType } = require('../config/notificationCategories');
const { resolveDelivery, messageBody } = require('../config/notificationPreferences');

/**
 * تحديث pushHealth للمستخدم — fire-and-forget لتجنب تعطيل الـ flow الرئيسي
 * @param {string} userId
 * @param {object} update - تعديلات على pushHealth
 */
const updatePushHealth = (userId, update) => {
    const updateOps = {};
    if (update.set) updateOps.$set = update.set;
    if (update.inc) updateOps.$inc = update.inc;
    if (update.unset) updateOps.$unset = update.unset;

    User.findByIdAndUpdate(userId, updateOps).exec().catch(err => {
        console.error(`⚠️ pushHealth update failed for ${userId}:`, err.message);
    });
};

/**
 * هل المستخدم ضمن ساعات الهدوء (عدم الإزعاج) الآن؟
 * @param {object} user - مستند المستخدم (يحوي privacySettings.doNotDisturb)
 * @returns {boolean}
 */
const isInQuietHours = (user) => {
    const dnd = user.privacySettings?.doNotDisturb;
    if (!dnd?.enabled) return false;

    const now = new Date();
    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    const startMinutes = (dnd.startHour || 0) * 60 + (dnd.startMinute || 0);
    const endMinutes = (dnd.endHour || 0) * 60 + (dnd.endMinute || 0);

    if (startMinutes === endMinutes) return false; // نافذة فارغة
    if (startMinutes > endMinutes) {
        // تعبر منتصف الليل (مثل 23:00 → 07:00)
        return currentMinutes >= startMinutes || currentMinutes < endMinutes;
    }
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
};

/**
 * 🪪 بطاقة الملف للعرض الموسّع على iOS (امتداد NotificationContent): الإعجاب والزيارة والتطابق.
 * تُضاف حقول card* فقط — لا تغيّر senderImage (مصغّرة الامتداد الآخر).
 * الإعجاب لغير المشترك: cardLocked=1 فتُموَّه الصورة («من أعجب بي» لهلا+).
 */
const CARD_TYPES = new Set(['new_like', 'like', 'super_like', 'superlike', 'profile_view', 'new_match', 'match']);
const LOCKABLE_CARD_TYPES = new Set(['new_like', 'like', 'super_like', 'superlike']);
const buildProfileCard = async (recipient, data) => {
    const type = data.type;
    if (!CARD_TYPES.has(type)) return null;
    const cardUserId = data.fromUserId || data.senderId || data.viewerId;
    if (!cardUserId) return null;
    const u = await User.findById(cardUserId).select('name profileImage photos birthDate country verification.isVerified').lean();
    if (!u) return null;
    const { getBestUserImage } = require('../routes/mobile/helpers');
    const card = { cardUserId: String(u._id), cardName: u.name || '' };
    const image = getBestUserImage(u);
    if (image) card.cardImage = image;
    if (u.birthDate) {
        const age = Math.floor((Date.now() - new Date(u.birthDate).getTime()) / (365.25 * 24 * 3600 * 1000));
        if (age >= 18 && age < 100) card.cardAge = String(age);
    }
    if (u.country) card.cardCountry = u.country;
    if (u.verification?.isVerified) card.cardVerified = '1';
    const premium = !!(recipient.isPremium && recipient.premiumExpiresAt && new Date(recipient.premiumExpiresAt) > new Date());
    if (LOCKABLE_CARD_TYPES.has(type) && !premium) card.cardLocked = '1';
    return card;
};

/**
 * إرسال إشعار لمستخدم واحد
 * @param {string} userId - معرف المستخدم
 * @param {object} notification - بيانات الإشعار
 * @param {object} data - بيانات إضافية للإشعار
 * @param {boolean} saveToDb - حفظ في قاعدة البيانات
 */
// opts.push=false: يُحفظ في قائمة الإشعارات بلا push (المستلم متصل ويرى الحدث داخل التطبيق)
const sendNotificationToUser = async (userId, notification, data = {}, saveToDb = true, opts = {}) => {
    try {
        // 💬 إجراءات الإشراف (حذف صورة/نبذة/قصة، تقييد، إيقاف…) ← نسخة في محادثة «فريق هلا» — من هنا كي لا يفوت مسار.
        //    opts.skipSupport لمن يكتب في المحادثة بنفسه (التصعيد ← postPenalty).
        if (!opts.skipSupport && data && data.type) {
            require('../utils/supportThread').mirrorNotification(userId, notification, data.type);
        }
        const user = await User.findById(userId);

        if (!user) {
            return { success: false, error: 'المستخدم غير موجود' };
        }
        // 🙈 أخفى حسابه — لا إشعارات حتى يعود بتسجيل الدخول
        if (user.selfHidden && user.selfHidden.active && user.isActive === false) {
            return { success: false, skipped: true, error: 'الحساب مخفي بطلب صاحبه' };
        }

        // حفظ الإشعار في قاعدة البيانات
        // ✅ تخطي تلقائياً إذا كان channel type (الرسائل) — يكفي tab المحادثات + push
        const notifType = data.type || 'general';
        if (saveToDb && !isChannelType(notifType)) {
            try {
                await Notification.create({
                    title: notification.title,
                    body: notification.body,
                    type: notifType,
                    recipients: 'specific',
                    targetUsers: [userId],
                    // ⚠️ بلا مرسل = null لا المستلم نفسه: كان الاحتياط userId فتظهر صورة
                    //    المستخدم نفسه على «انتهت المحادثة» و«قُبل طلبك» والتطابق والتذكير
                    sender: data.senderId || data.fromUserId || null,
                    status: 'sent',
                    sentAt: new Date(),
                    sentCount: 1,
                    data: data
                    // category + adminOnly يُعيَّنان تلقائياً عبر pre-save hook
                });
            } catch (saveErr) {
                // لا نوقف push إذا فشل حفظ DB
                console.error('⚠️ Notification save failed:', saveErr.message);
            }
        }

        if (opts.push === false) {
            return { success: true, saved: true, pushed: false, reason: 'in_app' };
        }

        // ✅ admin-only types (flagged_message, report) → لا Push للأدمن في التطبيق
        // الأدمن يراها فقط في لوحة التحكم — Socket.IO يُبلّغ الـ dashboard
        if (isAdminOnlyType(notifType)) {
            return { success: true, saved: true, pushed: false, reason: 'admin_only_no_push' };
        }

        // ✅ تفضيلات الإشعارات الخاصة بالمستخدم (config/notificationPreferences.js)
        // الأنواع الحرجة (تحذيرات/أمان) غير خاضعة للتحكّم فتمرّ دائماً
        const policy = resolveDelivery(notifType, data, user.notificationPreferences || {});
        if (!policy.allowed) {
            if (policy.reason === 'digest') {
                // «ملخّص» — لا push الآن؛ يُعدّ ويصل في الملخّص الدوري (utils/notificationDigest.js)
                const now = new Date();
                const update = {
                    $inc: { [`notificationDigest.${policy.digest}`]: 1 },
                    $min: { 'notificationDigest.pendingSince': now }
                };
                if (!policy.quiet) update.$set = { 'notificationDigest.loud': true };
                User.updateOne({ _id: user._id }, update).exec().catch(err => {
                    console.error('⚠️ digest count failed:', err.message);
                });
                return { success: true, saved: true, pushed: false, reason: 'digest' };
            }
            console.log(`🔕 Push skipped (${policy.reason}) for ${user.name} (type: ${notifType})`);
            return { success: true, saved: true, pushed: false, reason: policy.reason };
        }

        // ✅ ساعات الهدوء (عدم الإزعاج) — للأنواع غير الحرجة فقط
        // التحذيرات/الأمان تتجاوز ساعات الهدوء
        if (policy.controlled && isInQuietHours(user)) {
            console.log(`🌙 Quiet hours — push skipped for ${user.name} (type: ${notifType})`);
            return { success: true, saved: true, pushed: false, reason: 'quiet_hours' };
        }

        // ✅ استخدام deviceToken أو fcmToken (fallback)
        const pushToken = user.deviceToken || user.fcmToken;
        if (!pushToken) {
            console.log(`⚠️ Push skipped — no token for ${user.name} (${user._id})`);
            // تسجيل noTokenSince إذا لم يكن مُسجَّل
            if (!user.pushHealth?.noTokenSince) {
                updatePushHealth(userId, {
                    set: { 'pushHealth.noTokenSince': new Date() }
                });
            }
            return { success: true, saved: true, pushed: false, reason: 'no_token' };
        }

        // إرسال Push Notification
        // بهدوء = مركز الإشعارات بلا صوت · التطابق/قبول الطلب = Time Sensitive
        let card = null;
        try { card = await buildProfileCard(user, data); } catch (cardErr) {
            console.error('⚠️ profile card failed:', cardErr.message);
        }
        // 🔒 ردّ «فريق هلا» كلام خاص أيضاً (قد يذكر بلاغاً) — كنصّ الرسائل
        const shown = notifType === 'support_message'
            ? { ...notification, body: messageBody(notification.body, user.notificationPreferences) }
            : notification;
        const result = await sendToDevice(pushToken, shown, {
            ...data,
            ...(card || {}),
            userId: userId.toString()
        }, {
            interruptionLevel: policy.quiet ? 'passive' : (policy.timeSensitive ? 'time-sensitive' : null),
            silent: policy.quiet
        });

        if (!result.success) {
            console.log(`❌ Push failed for ${user.name} (${user._id}): ${result.error}`);
            // تتبع الفشل
            const newConsec = (user.pushHealth?.consecutiveFailures || 0) + 1;
            const update = {
                set: {
                    'pushHealth.lastFailureAt': new Date(),
                    'pushHealth.lastError': String(result.error || 'unknown').substring(0, 200),
                    'pushHealth.consecutiveFailures': newConsec
                },
                inc: { 'pushHealth.totalFailures': 1 }
            };
            // إذا 5 فشل متتالي → تعطيل
            if (newConsec >= 5) {
                update.set['pushHealth.notificationsDisabled'] = true;
            }
            updatePushHealth(userId, update);
        } else {
            console.log(`✅ Push sent to ${user.name} (type: ${data.type || 'general'})`);
            // تسجيل النجاح + reset counters
            updatePushHealth(userId, {
                set: {
                    'pushHealth.lastSuccessAt': new Date(),
                    'pushHealth.consecutiveFailures': 0,
                    'pushHealth.notificationsDisabled': false,
                    'pushHealth.noTokenSince': null
                },
                inc: { 'pushHealth.totalSuccess': 1 }
            });
        }

        return { success: true, saved: true, pushed: result.success, tokenSource: user.deviceToken ? 'deviceToken' : 'fcmToken' };
    } catch (error) {
        console.error('❌ خطأ في إرسال الإشعار للمستخدم:', error.message);
        return { success: false, error: error.message };
    }
};

/**
 * إرسال إشعار لعدة مستخدمين
 * @param {string[]} userIds - قائمة معرفات المستخدمين
 * @param {object} notification - بيانات الإشعار
 * @param {object} data - بيانات إضافية
 * @param {boolean} saveToDb - حفظ في قاعدة البيانات
 */
const sendNotificationToUsers = async (userIds, notification, data = {}, saveToDb = true) => {
    try {
        const users = await User.find({ _id: { $in: userIds } });

        if (users.length === 0) {
            return { success: false, error: 'لم يتم العثور على مستخدمين' };
        }

        // حفظ الإشعارات في قاعدة البيانات
        if (saveToDb) {
            const notifications = users.map(user => ({
                user: user._id,
                title: notification.title,
                message: notification.body,
                type: data.type || 'general',
                data: data
            }));
            await Notification.insertMany(notifications);
        }

        // جمع FCM Tokens
        const tokens = users
            .filter(user => user.deviceToken)
            .map(user => user.deviceToken);

        if (tokens.length === 0) {
            console.log('⚠️ لا يوجد مستخدمين بـ FCM Token');
            return { success: true, saved: true, pushed: false, usersWithoutToken: users.length };
        }

        // إرسال Push Notifications
        const result = await sendToMultipleDevices(tokens, notification, data);

        // تحديث التوكنات الفاشلة (حذفها من المستخدمين)
        if (result.failedTokens && result.failedTokens.length > 0) {
            await User.updateMany(
                { $or: [{ deviceToken: { $in: result.failedTokens } }, { fcmToken: { $in: result.failedTokens } }] },
                { $unset: { deviceToken: 1, fcmToken: 1 } }
            );
            console.log(`🗑️ تم حذف ${result.failedTokens.length} توكنات غير صالحة`);
        }

        return {
            success: true,
            saved: true,
            pushed: result.success,
            successCount: result.successCount,
            failureCount: result.failureCount
        };
    } catch (error) {
        console.error('❌ خطأ في إرسال الإشعارات للمستخدمين:', error.message);
        return { success: false, error: error.message };
    }
};

/**
 * إرسال إشعار لجميع المستخدمين (Broadcast)
 * @param {object} notification - بيانات الإشعار
 * @param {object} data - بيانات إضافية
 * @param {object} filter - تصفية المستخدمين (اختياري)
 */
const broadcastNotification = async (notification, data = {}, filter = {}) => {
    try {
        // البحث عن المستخدمين النشطين
        const users = await User.find({
            isActive: true,
            deviceToken: { $exists: true, $ne: null },
            ...filter
        }).select('_id deviceToken name');

        if (users.length === 0) {
            return { success: false, error: 'لا يوجد مستخدمين للإرسال' };
        }

        // حفظ الإشعارات في قاعدة البيانات
        // ⚠️ الحقول يجب أن تطابق مخطّط Notification. كانت user/message — لا يعرفهما
        // المخطّط (strict) وbody المطلوب مفقود، فيرمي insertMany ويُجهض البثّ كله
        // قبل حلقة الإرسال: لا حفظ ولا push. لذلك الحفظ الآن معزول في try خاص.
        // وinsertMany لا يشغّل pre('save')، لذا category/adminOnly يُضبطان يدوياً.
        try {
            const meta = getTypeMeta(data.type || 'broadcast');
            await Notification.insertMany(users.map(user => ({
                title: notification.title,
                body: notification.body,
                type: data.type || 'broadcast',
                recipients: 'specific',
                targetUsers: [user._id],
                category: meta.category,
                adminOnly: meta.adminOnly,
                status: 'sent',
                sentAt: new Date(),
                sentCount: 1,
                data
            })), { ordered: false });
        } catch (saveErr) {
            console.error('⚠️ Broadcast DB save failed:', saveErr.message);
        }

        // إرسال على دفعات (500 توكن في كل مرة)
        const batchSize = 500;
        const tokens = users.map(user => user.deviceToken);
        let totalSuccess = 0;
        let totalFailure = 0;
        const allFailedTokens = [];

        for (let i = 0; i < tokens.length; i += batchSize) {
            const batch = tokens.slice(i, i + batchSize);
            const result = await sendToMultipleDevices(batch, notification, data);

            if (result.success) {
                totalSuccess += result.successCount;
                totalFailure += result.failureCount;
                if (result.failedTokens) {
                    allFailedTokens.push(...result.failedTokens);
                }
            }
        }

        // تنظيف التوكنات الفاشلة
        if (allFailedTokens.length > 0) {
            await User.updateMany(
                { $or: [{ deviceToken: { $in: allFailedTokens } }, { fcmToken: { $in: allFailedTokens } }] },
                { $unset: { deviceToken: 1, fcmToken: 1 } }
            );
        }

        console.log(`📢 Broadcast: نجاح ${totalSuccess}، فشل ${totalFailure} من ${tokens.length}`);

        return {
            success: true,
            totalUsers: users.length,
            successCount: totalSuccess,
            failureCount: totalFailure
        };
    } catch (error) {
        console.error('❌ خطأ في البث العام:', error.message);
        return { success: false, error: error.message };
    }
};

/**
 * إرسال إشعار رسالة جديدة
 * @param {string} recipientId - معرف المستلم
 * @param {string} senderName - اسم المرسل
 * @param {string} messagePreview - معاينة الرسالة
 * @param {string} conversationId - معرف المحادثة
 */
const sendNewMessageNotification = async (recipientId, senderName, messagePreview, conversationId, senderImage = null, senderId = null, messageId = null, options = {}) => {
    try {
        // التحقق من كتم المحادثة
        const user = await User.findById(recipientId);
        if (!user) {
            return { success: false, error: 'المستخدم غير موجود' };
        }

        // فحص قائمة المحادثات المكتومة
        const mutedConv = user.mutedConversations?.find(
            m => m.conversationId && m.conversationId.toString() === conversationId.toString()
        );

        if (mutedConv) {
            // تحقق إذا انتهت مدة الكتم
            if (mutedConv.mutedUntil && new Date() > new Date(mutedConv.mutedUntil)) {
                // انتهت مدة الكتم - أزل من القائمة
                await User.findByIdAndUpdate(recipientId, {
                    $pull: { mutedConversations: { conversationId: conversationId } }
                });
                console.log(`🔔 انتهت مدة كتم المحادثة ${conversationId} للمستخدم ${user.name}`);
            } else {
                // لا تزال مكتومة - لا ترسل إشعار
                console.log(`🔇 المحادثة ${conversationId} مكتومة للمستخدم ${user.name}`);
                return { success: true, skipped: true, reason: 'muted' };
            }
        }

        // ملاحظة: فحص ساعات الهدوء (عدم الإزعاج) صار مركزياً في sendNotificationToUser

        // 🔒 options.isText: كلام كتبه المرسل — لا يُرسل للجوال إلا لمن فعّل إظهاره
        const body = options.isText
            ? messageBody(messagePreview, user.notificationPreferences, { storyReply: options.data?.storyReply === '1' })
            : messagePreview;

        const notification = {
            // options.title: إشعارات الألعاب تحمل عنواناً خاصاً (🎮 …) بدل اسم المرسل
            title: options.title || senderName,
            body: body.length > 100 ? body.substring(0, 100) + '...' : body
        };

        // تحويل صورة المرسل لـ URL كامل
        let fullSenderImage = senderImage || '';
        if (fullSenderImage && !fullSenderImage.startsWith('http')) {
            const baseUrl = process.env.BASE_URL || 'https://matchhala.chathala.com';
            fullSenderImage = `${baseUrl}${fullSenderImage}`;
        }

        // Debug removed — was filling logs

        const data = {
            type: 'message',
            conversationId: conversationId.toString(),
            senderName,
            senderImage: fullSenderImage,
            senderId: senderId ? senderId.toString() : '',
            threadId: conversationId.toString(),
            messageId: messageId ? messageId.toString() : '',
            ...(options.data || {})
        };

        const result = await sendNotificationToUser(recipientId, notification, data, true);

        // ✅ قبول FCM للإشعار = الرسالة وصلت لجهاز المستلم → علّمها «مُسلَّمة».
        //    بدون هذا يبقى السهم الواحد حتى يفتح المستلم المحادثة، رغم وصول
        //    الإشعار إليه فعلاً — وهو ما يلاحظه المستخدمون.
        if (result?.pushed && messageId) {
            try {
                const Message = require('../models/Message');
                const updated = await Message.findOneAndUpdate(
                    { _id: messageId, status: 'sent' },
                    { $set: { status: 'delivered' } }
                ).select('sender').lean();

                if (updated && global.io) {
                    const payload = {
                        messageId: messageId.toString(),
                        conversationId: conversationId.toString()
                    };
                    // بثّ واحد لغرفتين — لا يصل من فيهما مرتين
                    global.io.to([`user:${updated.sender}`, `conversation-${conversationId}`]).emit('message-delivered', payload);
                }
            } catch (e) {
                console.error('⚠️ تعليم الرسالة كمُسلَّمة بعد الـ push فشل:', e.message);
            }
        }

        return result;
    } catch (error) {
        console.error('❌ خطأ في إرسال إشعار الرسالة:', error.message);
        return { success: false, error: error.message };
    }
};

/**
 * إرسال إشعار متابعة جديدة
 * @param {string} userId - المستخدم الذي تمت متابعته
 * @param {string} followerName - اسم المتابع
 * @param {string} followerId - معرف المتابع
 */
const sendNewFollowerNotification = async (userId, followerName, followerId) => {
    const notification = {
        title: 'متابع جديد',
        body: `${followerName} بدأ بمتابعتك`
    };

    const data = {
        type: 'new_follower',
        followerId: followerId.toString(),
        followerName
    };

    return sendNotificationToUser(userId, notification, data, true);
};

/**
 * إرسال إشعار إعجاب
 * @param {string} userId - صاحب المنشور
 * @param {string} likerName - اسم المعجب
 * @param {string} postId - معرف المنشور
 */
const sendLikeNotification = async (userId, likerName, postId) => {
    const notification = {
        title: 'إعجاب جديد',
        body: `${likerName} أعجب بمنشورك`
    };

    const data = {
        type: 'like',
        postId: postId.toString(),
        likerName
    };

    return sendNotificationToUser(userId, notification, data, true);
};

/**
 * إرسال إشعار تعليق
 * @param {string} userId - صاحب المنشور
 * @param {string} commenterName - اسم المعلق
 * @param {string} postId - معرف المنشور
 * @param {string} commentPreview - معاينة التعليق
 */
const sendCommentNotification = async (userId, commenterName, postId, commentPreview) => {
    const notification = {
        title: `تعليق من ${commenterName}`,
        body: commentPreview.length > 100 ? commentPreview.substring(0, 100) + '...' : commentPreview
    };

    const data = {
        type: 'comment',
        postId: postId.toString(),
        commenterName
    };

    return sendNotificationToUser(userId, notification, data, true);
};

/**
 * إدارة اشتراكات المواضيع
 */
const manageTopicSubscription = async (userId, topic, subscribe = true) => {
    try {
        const user = await User.findById(userId);

        if (!user || !user.deviceToken) {
            return { success: false, error: 'المستخدم ليس لديه FCM Token' };
        }

        if (subscribe) {
            return await subscribeToTopic(user.deviceToken, topic);
        } else {
            return await unsubscribeFromTopic(user.deviceToken, topic);
        }
    } catch (error) {
        console.error('❌ خطأ في إدارة اشتراك الموضوع:', error.message);
        return { success: false, error: error.message };
    }
};

module.exports = {
    sendNotificationToUser,
    isInQuietHours,
    sendNotificationToUsers,
    broadcastNotification,
    sendNewMessageNotification,
    sendNewFollowerNotification,
    sendLikeNotification,
    sendCommentNotification,
    manageTopicSubscription,
    sendToTopic
};
