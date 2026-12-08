// HalaChat Dashboard - Users Routes
// المسارات الخاصة بإدارة المستخدمين (للأدمن فقط)

const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Report = require('../models/Report');
const { protect, adminOnly } = require('../middleware/auth');
const { get, set, CACHE_KEYS, CACHE_TTL, invalidateUsers } = require('../utils/cache');
const { checkSignals: checkFpNoise, NOISE_THRESHOLD } = require('../utils/deviceFingerprintNoise');
const upload = require('../config/multer');
const { processImage } = require('../utils/imageProcessor');
const { withExpiredPhotoForAdmin } = require('../utils/expiredPhotoAdmin');

// @route   GET /api/users
// @desc    الحصول على جميع المستخدمين
// @access  Private/Admin
// 🔗 لكل صفّ في قائمة المستخدمين: هل جهازه محظور؟ كم حساباً على الجهاز نفسه؟ — ثم تُحذف المعرّفات من الردّ.
//    الربط بـ keychainToken وحده: البصمة تتصادم بين أجهزة بنفس الموديل. Keychain لا «ضوضاء» فيه للعرض:
//    كثرة الحسابات عليه = شخص يُنشئ حسابات متتالية (القياس: 93/51/49… بأسماء Momo/Mooo/«اسم مخالف»)، لا تصادم.
// قائمة Keychain للأجهزة المحظورة النشطة (~1200) — كاش دقيقة لفلتر «على جهاز محظور»
let bannedKcCache = { at: 0, list: [] };
async function bannedKeychains() {
    if (Date.now() - bannedKcCache.at < 60 * 1000) return bannedKcCache.list;
    const BannedDevice = require('../models/BannedDevice');
    const list = await BannedDevice.distinct('keychainToken', { isActive: true, keychainToken: { $type: 'string' } });
    bannedKcCache = { at: Date.now(), list };
    return list;
}

async function attachDeviceLinks(users) {
    const BannedDevice = require('../models/BannedDevice');
    const kcs = [...new Set(users.map(u => u.keychainToken).filter(Boolean))];
    const [counts, banned] = kcs.length ? await Promise.all([
        User.aggregate([
            { $match: { keychainToken: { $in: kcs } } },
            { $group: { _id: '$keychainToken', n: { $sum: 1 } } }
        ]),
        BannedDevice.find({ isActive: true, keychainToken: { $in: kcs } }).select('keychainToken').lean()
    ]) : [[], []];
    const countBy = new Map(counts.map(c => [c._id, c.n]));
    const bannedSet = new Set(banned.map(b => b.keychainToken));
    for (const u of users) {
        const kc = u.keychainToken;
        const n = kc ? (countBy.get(kc) || 1) : 0;
        u.deviceLink = {
            hasDevice: !!(u.keychainToken || u.deviceFingerprint || u.vendorId),
            sameDevice: kc ? n - 1 : 0,
            deviceBanned: !!(kc && bannedSet.has(kc))
        };
        delete u.keychainToken;
        delete u.deviceFingerprint;
        delete u.vendorId;
    }
    // 🛡️ صور منعها كشف العُري لكل صفّ (عدا «خطأ في الكشف») — شارة في القائمة (utils/nudity/escalation.js)
    try {
        const BlockedImage = require('../models/BlockedImage');
        const week = new Date(Date.now() - 7 * 86400000);
        const rows = users.length ? await BlockedImage.aggregate([
            { $match: { user: { $in: users.map(u => u._id) }, status: { $ne: 'false_positive' } } },
            { $group: { _id: '$user', total: { $sum: 1 }, last7: { $sum: { $cond: [{ $gte: ['$createdAt', week] }, 1, 0] } } } }
        ]) : [];
        const by = new Map(rows.map(r => [String(r._id), r]));
        for (const u of users) {
            const r = by.get(String(u._id));
            if (r) u.blockedImages = { total: r.total, last7: r.last7 };
        }
    } catch (e) {
        console.error('⚠️ عدّ الصور الممنوعة للقائمة:', e.message);
    }
}

router.get('/', protect, adminOnly, async (req, res) => {
    try {
        const { page = 1, limit = 20, search, sort = 'createdAt', order = 'desc', filter } = req.query;
        const pageNum = parseInt(page);
        const limitNum = Math.min(parseInt(limit) || 20, 100);

        const queryFilter = {};
        if (search && search.trim().length >= 1) {
            const q = search.trim();
            const qEsc = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const orConditions = [
                { name: { $regex: qEsc, $options: 'i' } },
                { email: { $regex: qEsc, $options: 'i' } },
                { halaId: { $regex: qEsc, $options: 'i' } }
            ];
            // البحث بالمعرف الكامل (MongoDB ObjectId)
            if (q.match(/^[0-9a-fA-F]{24}$/)) {
                orConditions.push({ _id: q });
            }
            // ✅ البحث بآخر حروف ObjectId — المعرف الظاهر في التطبيق (آخر 6 hex)
            // مثال: ينسخ المستخدم "ecce12" من بروفايله → يتطابق مع user._id ينتهي بـ "ecce12"
            if (q.match(/^[0-9a-fA-F]{4,23}$/)) {
                orConditions.push({
                    $expr: {
                        $regexMatch: {
                            input: { $toString: '$_id' },
                            regex: qEsc + '$',
                            options: 'i'
                        }
                    }
                });
            }
            queryFilter.$or = orConditions;
        }
        if (filter === 'active') queryFilter.isActive = true;
        else if (filter === 'inactive') queryFilter.isActive = false;
        else if (filter === 'suspended') queryFilter['suspension.isSuspended'] = true;
        else if (filter === 'premium') queryFilter.isPremium = true;
        else if (filter === 'online') queryFilter.isOnline = true;

        // فلاتر اللوحة — كانت تُطبَّق في المتصفح على الصفحة المحمّلة وحدها (20 مستخدماً)،
        // فـ«محظورين» و«مخالفين» تبحث في أحدث 20 فقط من ~70 ألفاً.
        const { role, auth, banned, gender, premium, online, newToday, source, device } = req.query;
        // 🕵️ مصدر التسجيل (signupMeta يُحفظ منذ ١٢ نوفمبر ٢٠٢٦) + حسابات بلا أي معرّف جهاز
        if (['web', 'ios', 'android'].includes(source)) queryFilter['signupMeta.source'] = source;
        if (device === 'none') {
            queryFilter.keychainToken = null;
            queryFilter.deviceFingerprint = null;
            queryFilter.vendorId = null;
        } else if (device === 'banned' || device === 'banned_open') {
            // 📵 حسابات على جهاز محظور (Keychain) — banned_open: غير المعلّقة/المحظورة فقط (ما يحتاج إجراءً)
            queryFilter.keychainToken = { $in: await bannedKeychains() };
            if (device === 'banned_open') {
                queryFilter['suspension.isSuspended'] = { $ne: true };
                queryFilter['bannedWords.isBanned'] = { $ne: true };
            }
        }
        if (role === 'admin' || role === 'user') queryFilter.role = role;
        if (auth === 'app') queryFilter.authProvider = { $in: ['app', null] };
        else if (['google', 'apple', 'facebook'].includes(auth)) queryFilter.authProvider = auth;
        if (banned === 'banned') queryFilter['bannedWords.isBanned'] = true;
        else if (banned === 'suspended') queryFilter['suspension.isSuspended'] = true;
        else if (banned === 'violations') queryFilter['bannedWords.violations'] = { $gt: 0 };
        else if (banned === 'clean') {
            queryFilter['bannedWords.isBanned'] = { $ne: true };
            queryFilter['suspension.isSuspended'] = { $ne: true };
            queryFilter['bannedWords.violations'] = { $not: { $gt: 0 } };
        }
        if (gender === 'male' || gender === 'female') queryFilter.gender = gender;
        if (premium === 'premium') queryFilter.isPremium = true;
        else if (premium === 'free') queryFilter.isPremium = { $ne: true };
        if (online === 'online') queryFilter.isOnline = true;
        else if (online === 'offline') queryFilter.isOnline = { $ne: true };
        if (newToday === 'true') {
            const startOfDay = new Date();
            startOfDay.setHours(0, 0, 0, 0);
            queryFilter.createdAt = { $gte: startOfDay };
        }

        const filtersKey = JSON.stringify({ role, auth, banned, gender, premium, online, newToday, source, device });
        const cacheKey = `users_list_${pageNum}_${limitNum}_${search || ''}_${sort}_${order}_${filter || ''}_${filtersKey}`;
        const cachedData = get(cacheKey);
        if (cachedData) {
            return res.status(200).json(cachedData);
        }

        const sortObj = {};
        sortObj[sort] = order === 'asc' ? 1 : -1;

        const [users, total] = await Promise.all([
            User.find(queryFilter)
                .select('name email profileImage role isActive createdAt lastLogin isOnline suspension.isSuspended isPremium verification.isVerified halaId authProvider deviceInfo.platform deviceInfo.osVersion deviceInfo.appVersion deviceInfo.deviceModel gender bannedWords.isBanned bannedWords.violations country city gpsLocation ipLocation location signupMeta.source +keychainToken +deviceFingerprint +vendorId')
                .sort(sortObj)
                .limit(limitNum)
                .skip((pageNum - 1) * limitNum)
                .lean(),
            User.countDocuments(queryFilter)
        ]);
        await attachDeviceLinks(users);

        // إحصاءات الشريط العلوي لكل المستخدمين — كانت تُعدّ من الصفحة المحمّلة فقط
        let stats = get('users_list_stats');
        if (!stats) {
            const startOfDay = new Date();
            startOfDay.setHours(0, 0, 0, 0);
            const [all, active, onlineNow, premiumCount, violations, bannedCount, today] = await Promise.all([
                User.estimatedDocumentCount(),
                User.countDocuments({ isActive: true }),
                User.countDocuments({ isOnline: true }),
                User.countDocuments({ isPremium: true }),
                User.countDocuments({ 'bannedWords.violations': { $gt: 0 } }),
                User.countDocuments({ 'bannedWords.isBanned': true }),
                User.countDocuments({ createdAt: { $gte: startOfDay } })
            ]);
            stats = { total: all, active, online: onlineNow, premium: premiumCount, violations, banned: bannedCount, today };
            set('users_list_stats', stats, 300);
        }

        const responseData = {
            success: true,
            data: {
                users,
                stats,
                page: pageNum,
                totalPages: Math.ceil(total / limitNum),
                total
            }
        };

        set(cacheKey, responseData, 60);
        res.status(200).json(responseData);

    } catch (error) {
        console.error('خطأ في جلب المستخدمين:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});

// @route   GET /api/users/premium
// @desc    قائمة المستخدمين المميزين
// @access  Private/Admin
router.get('/premium', protect, adminOnly, async (req, res) => {
    try {
        const {
            page = 1,
            limit = 20,
            plan,
            expired,
            search,
            sort = 'expiry-desc',
            signupPeriod,      // 'week' | 'month' | 'all'
            expiringSoon       // 'true' = ينتهي خلال 7 أيام
        } = req.query;

        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);

        const now = new Date();
        const in7days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

        const filter = { isPremium: true };

        if (plan && ['weekly', 'monthly', 'quarterly'].includes(plan)) {
            filter.premiumPlan = plan;
        }

        // حالة الاشتراك — expiringSoon يتقدم على expired/active لو أُرسل
        if (expiringSoon === 'true') {
            filter.premiumExpiresAt = { $gte: now, $lte: in7days };
        } else if (expired === 'true') {
            filter.premiumExpiresAt = { $lt: now };
        } else if (expired === 'false') {
            filter.premiumExpiresAt = { $gte: now };
        }

        // فترة الاشتراك (الجدد)
        if (signupPeriod === 'week') {
            filter.createdAt = { $gte: weekAgo };
        } else if (signupPeriod === 'month') {
            filter.createdAt = { $gte: monthAgo };
        }

        // بحث بالاسم/البريد
        if (search && search.trim()) {
            const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(escaped, 'i');
            filter.$or = [{ name: regex }, { email: regex }];
        }

        const sortMap = {
            'expiry-desc':  { premiumExpiresAt: -1 },
            'expiry-asc':   { premiumExpiresAt: 1 },
            'created-desc': { createdAt: -1 },
            'created-asc':  { createdAt: 1 },
            'name-asc':     { name: 1 }
        };
        const sortQuery = sortMap[sort] || sortMap['expiry-desc'];

        const users = await User.find(filter)
            .select('name email profileImage isPremium premiumPlan premiumExpiresAt verification.isVerified createdAt lastLogin')
            .sort(sortQuery)
            .limit(limitNum)
            .skip((pageNum - 1) * limitNum);

        const total = await User.countDocuments(filter);

        // إحصائيات
        const stats = {
            total:         await User.countDocuments({ isPremium: true }),
            active:        await User.countDocuments({ isPremium: true, premiumExpiresAt: { $gte: now } }),
            expired:       await User.countDocuments({ isPremium: true, premiumExpiresAt: { $lt: now } }),
            expiringSoon:  await User.countDocuments({ isPremium: true, premiumExpiresAt: { $gte: now, $lte: in7days } }),
            newThisWeek:   await User.countDocuments({ isPremium: true, createdAt: { $gte: weekAgo } }),
            newThisMonth:  await User.countDocuments({ isPremium: true, createdAt: { $gte: monthAgo } }),
            weekly:        await User.countDocuments({ isPremium: true, premiumPlan: 'weekly' }),
            monthly:       await User.countDocuments({ isPremium: true, premiumPlan: 'monthly' }),
            quarterly:     await User.countDocuments({ isPremium: true, premiumPlan: 'quarterly' })
        };

        res.json({
            success: true,
            data: {
                users,
                stats,
                page: pageNum,
                totalPages: Math.ceil(total / limitNum),
                total
            }
        });
    } catch (error) {
        console.error('خطأ في جلب المستخدمين المميزين:', error);
        res.status(500).json({ success: false, message: 'فشل في جلب المستخدمين المميزين' });
    }
});

// @route   PUT /api/users/:id/premium
// @desc    تعديل اشتراك مستخدم يدوياً
// @access  Private/Admin
// ═══════════════════════════════════════════════════════════
// 🎁 منح هلا+ من لوحة التحكم — POST يمنح/يمدّد، DELETE يسحب
//    { days } أو { until } (ISO)، و reason اختياري. التطبيق يقرأ الحالة من
//    /subscription/status عند الفتح فيتفعّل بلا شراء. الانتهاء يمرّ بالمسار العادي.
// ═══════════════════════════════════════════════════════════
const GRANT_MAX_DAYS = 366;
const planForDays = (days) => (days <= 7 ? 'weekly' : days <= 31 ? 'monthly' : 'quarterly');

router.post('/:id/premium-grant', protect, adminOnly, async (req, res) => {
    try {
        const user = await User.findById(req.params.id)
            .select('name isPremium premiumPlan premiumExpiresAt premiumGrant subscriptionProvider subscriptionOriginalTransactionId');
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });

        const now = new Date();
        const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 200) : '';
        const currentlyActive = user.isPremium && user.premiumExpiresAt && user.premiumExpiresAt > now;

        let until;
        if (req.body.until) {
            until = new Date(req.body.until);
            if (isNaN(until.getTime()) || until <= now) {
                return res.status(400).json({ success: false, message: 'تاريخ الانتهاء يجب أن يكون في المستقبل' });
            }
        } else {
            const days = parseInt(req.body.days, 10);
            if (!days || days < 1 || days > GRANT_MAX_DAYS) {
                return res.status(400).json({ success: false, message: `المدة من 1 إلى ${GRANT_MAX_DAYS} يوماً` });
            }
            // التمديد يبدأ من نهاية الاشتراك الحالي إن كان سارياً
            const base = currentlyActive ? user.premiumExpiresAt : now;
            until = new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
        }
        if (until.getTime() - now.getTime() > GRANT_MAX_DAYS * 24 * 60 * 60 * 1000) {
            return res.status(400).json({ success: false, message: `لا يتجاوز المنح ${GRANT_MAX_DAYS} يوماً من اليوم` });
        }

        const action = currentlyActive ? 'extend' : 'grant';
        const days = Math.max(1, Math.round((until - now) / 86400000));
        user.isPremium = true;
        user.premiumExpiresAt = until;
        // خطة المتجر تبقى كما هي؛ الممنوح يتبع المدة المتبقية
        if (!(user.subscriptionProvider || user.subscriptionOriginalTransactionId) || !user.premiumPlan) user.premiumPlan = planForDays(days);
        user.premiumGrant = user.premiumGrant || {};
        user.premiumGrant.active = true;
        user.premiumGrant.by = req.user._id;
        user.premiumGrant.byName = req.user.name || null;
        user.premiumGrant.at = now;
        user.premiumGrant.until = until;
        user.premiumGrant.reason = reason || null;
        user.premiumGrant.history = [
            ...(user.premiumGrant.history || []),
            { action, by: req.user._id, byName: req.user.name || null, at: now, until, reason: reason || null }
        ].slice(-30);
        await user.save();

        try {
            const pushNotificationService = require('../services/pushNotificationService');
            const untilAr = until.toLocaleDateString('ar-SA-u-ca-gregory', { day: 'numeric', month: 'long', year: 'numeric' });
            await pushNotificationService.sendNotificationToUser(user._id, {
                title: action === 'extend' ? '🎁 تم تمديد اشتراكك في هلا+' : '🎁 حصلت على هلا+',
                body: `استمتع بكل مزايا هلا+ حتى ${untilAr}. افتح التطبيق لتفعيلها.`
            }, { type: 'system' });
        } catch (e) {
            console.error('Premium grant notification error:', e.message);
        }

        res.json({
            success: true,
            message: action === 'extend' ? 'تم تمديد هلا+' : 'تم منح هلا+',
            data: {
                isPremium: true,
                premiumPlan: user.premiumPlan,
                premiumExpiresAt: user.premiumExpiresAt,
                premiumGrant: user.premiumGrant,
                // اشتراك المتجر قد يعيد كتابة تاريخ الانتهاء عند تجديده
                hasStoreSubscription: Boolean(user.subscriptionProvider || user.subscriptionOriginalTransactionId)
            }
        });
    } catch (error) {
        console.error('خطأ في منح هلا+:', error);
        res.status(500).json({ success: false, message: 'فشل منح هلا+' });
    }
});

router.delete('/:id/premium-grant', protect, adminOnly, async (req, res) => {
    try {
        const user = await User.findById(req.params.id).select('name isPremium premiumPlan premiumExpiresAt premiumGrant stealthMode customNameColor privacySettings');
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        const now = new Date();
        user.isPremium = false;
        user.premiumPlan = null;
        user.premiumExpiresAt = null;
        user.stealthMode = false;
        user.customNameColor = null;
        if (user.privacySettings) {
            user.privacySettings.invisibleRead = false;
            user.privacySettings.stealthMode = false;
            user.privacySettings.premiumOnlyRequests = false;
        }
        user.premiumGrant = user.premiumGrant || {};
        user.premiumGrant.active = false;
        user.premiumGrant.history = [
            ...(user.premiumGrant.history || []),
            { action: 'revoke', by: req.user._id, byName: req.user.name || null, at: now, until: null, reason: null }
        ].slice(-30);
        await user.save();
        if (global.io) global.io.to(`user:${user._id}`).emit('premium-expired');
        res.json({ success: true, message: 'تم سحب هلا+', data: { isPremium: false, premiumGrant: user.premiumGrant } });
    } catch (error) {
        console.error('خطأ في سحب هلا+:', error);
        res.status(500).json({ success: false, message: 'فشل سحب هلا+' });
    }
});

router.put('/:id/premium', protect, adminOnly, async (req, res) => {
    try {
        const { isPremium, premiumPlan, premiumExpiresAt } = req.body;

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        if (typeof isPremium === 'boolean') user.isPremium = isPremium;
        if (premiumPlan !== undefined) user.premiumPlan = premiumPlan;
        if (premiumExpiresAt) user.premiumExpiresAt = new Date(premiumExpiresAt);

        // ✅ إذا تم إلغاء Premium → مسح كل مميزات الاشتراك (نفس سلوك auto-expire في auth middleware)
        if (isPremium === false) {
            user.premiumPlan = null;
            user.premiumExpiresAt = null;
            user.stealthMode = false;
            user.customNameColor = null;
            if (user.privacySettings) {
                user.privacySettings.invisibleRead = false;
                user.privacySettings.stealthMode = false;
                user.privacySettings.premiumOnlyRequests = false;
            }
        }

        await user.save();

        // ✅ إشعار المستخدم بإلغاء اشتراكه
        if (isPremium === false) {
            try {
                const pushNotificationService = require('../services/pushNotificationService');
                await pushNotificationService.sendNotificationToUser(user._id, {
                    title: 'انتهى اشتراكك المميز',
                    body: 'تم إلغاء اشتراكك المميز. المميزات الإضافية لم تعد متاحة.'
                }, { type: 'system' });

                if (global.io) {
                    global.io.to(`user:${user._id}`).emit('premium-expired');
                }
            } catch (e) {
                console.error('Premium expiry notification error:', e.message);
            }
        }

        res.json({
            success: true,
            message: isPremium === false ? 'تم إلغاء الاشتراك وإزالة جميع المميزات' : 'تم تحديث الاشتراك بنجاح',
            data: {
                _id: user._id,
                name: user.name,
                isPremium: user.isPremium,
                premiumPlan: user.premiumPlan,
                premiumExpiresAt: user.premiumExpiresAt
            }
        });
    } catch (error) {
        console.error('خطأ في تعديل الاشتراك:', error);
        res.status(500).json({ success: false, message: 'فشل في تعديل الاشتراك' });
    }
});

// @route   PUT /api/users/:id/vip-badge
// @desc    منح/سحب شارة VIP (X) يدوياً من الأدمن
// @access  Private/Admin
router.put('/:id/vip-badge', protect, adminOnly, async (req, res) => {
    try {
        const { grant, note } = req.body; // grant: true | false

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        user.vipBadge = user.vipBadge || {};

        if (grant) {
            user.vipBadge.grantedByAdmin = true;
            user.vipBadge.grantedByAdminAt = new Date();
            user.vipBadge.grantedByAdminId = req.user._id;
            user.vipBadge.note = note || null;
        } else {
            user.vipBadge.grantedByAdmin = false;
            user.vipBadge.grantedByAdminAt = null;
            user.vipBadge.grantedByAdminId = null;
            user.vipBadge.note = null;
        }

        await user.save();

        // إشعار المستخدم
        try {
            const pushNotificationService = require('../services/pushNotificationService');
            await pushNotificationService.sendNotificationToUser(user._id, {
                title: grant ? '✨ تهانينا — حصلت على شارة VIP' : 'تم سحب شارة VIP',
                body: grant
                    ? 'منحتك الإدارة شارة VIP المميّزة — ستظهر على ملفك الشخصي.'
                    : 'تم سحب شارة VIP من حسابك.'
            }, { type: 'system' });
        } catch (e) {
            console.error('VIP badge notification error:', e.message);
        }

        res.json({
            success: true,
            message: grant ? `تم منح VIP لـ ${user.name}` : `تم سحب VIP من ${user.name}`,
            data: { vipBadge: user.vipBadge }
        });
    } catch (error) {
        console.error('VIP badge error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/stats/devices
// @desc    إحصائيات الأجهزة والمواقع
// @access  Private/Admin
router.get('/stats/devices', protect, adminOnly, async (req, res) => {
    try {
        const [
            platformStats,
            deviceModelStats,
            countryStats,
            cityStats,
            languageStats,
            totalUsers,
            onlineUsers,
            activeToday
        ] = await Promise.all([
            User.aggregate([
                { $match: { 'deviceInfo.platform': { $ne: null } } },
                { $group: { _id: '$deviceInfo.platform', count: { $sum: 1 } } },
                { $sort: { count: -1 } }
            ]),
            User.aggregate([
                { $match: { 'deviceInfo.deviceModel': { $ne: null } } },
                { $group: { _id: '$deviceInfo.deviceModel', count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 15 }
            ]),
            User.aggregate([
                { $match: { country: { $ne: null } } },
                { $group: { _id: '$country', count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 20 }
            ]),
            User.aggregate([
                { $match: { city: { $ne: null } } },
                { $group: { _id: '$city', count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 20 }
            ]),
            User.aggregate([
                { $match: { 'deviceInfo.language': { $ne: null } } },
                { $group: { _id: '$deviceInfo.language', count: { $sum: 1 } } },
                { $sort: { count: -1 } }
            ]),
            User.countDocuments({}),
            User.countDocuments({ isOnline: true }),
            User.countDocuments({ lastLogin: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } })
        ]);

        res.json({
            success: true,
            data: {
                overview: { totalUsers, onlineUsers, activeToday },
                platforms: platformStats.map(p => ({ name: p._id, count: p.count })),
                deviceModels: deviceModelStats.map(d => ({ name: d._id, count: d.count })),
                countries: countryStats.map(c => ({ name: c._id, count: c.count })),
                cities: cityStats.map(c => ({ name: c._id, count: c.count })),
                languages: languageStats.map(l => ({ name: l._id, count: l.count }))
            }
        });
    } catch (error) {
        console.error('خطأ في إحصائيات الأجهزة:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/featured
// @desc    مستخدمين مميزين للصفحة الرئيسية (بدون auth)
// @access  Public
router.get('/featured', async (req, res) => {
    try {
        const cacheKey = 'featured_users';
        const cached = get(cacheKey);
        if (cached) return res.json(cached);

        const users = await User.find({
            isActive: true,
            profileImage: { $exists: true, $ne: null, $ne: '' },
            name: { $exists: true, $ne: '' }
        })
        .select('name profileImage country isOnline isPremium verification.isVerified')
        .sort({ lastLogin: -1 })
        .limit(12)
        .lean();

        const getFullUrl = (path) => {
            if (!path || typeof path !== 'string') return null;
            if (path.startsWith('http')) return path;
            const baseUrl = process.env.BASE_URL || 'https://matchhala.chathala.com';
            return `${baseUrl}${path.startsWith('/') ? '' : '/'}${path}`;
        };
        const result = users.map(u => ({
            name: u.name,
            profileImage: getFullUrl(u.profileImage),
            country: u.country || null,
            isOnline: u.isOnline || false,
            isPremium: u.isPremium || false,
            isVerified: u.verification?.isVerified || false
        }));

        const response = { success: true, data: { users: result } };
        set(cacheKey, response, 300); // cache 5 minutes
        res.json(response);
    } catch (error) {
        console.error('خطأ في المستخدمين المميزين:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id/profile
// @desc    عرض بروفايل مستخدم (عام لأي مستخدم مسجّل)
// @access  Private
router.get('/:id/profile', protect, async (req, res) => {
    try {
        const user = await User.findById(req.params.id)
            .select('name profileImage photos birthDate gender country city bio interests isOnline isPremium verification halaId lastLogin createdAt');

        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // Helper: تحويل المسار النسبي إلى URL كامل
        const getFullUrl = (path) => {
            if (!path) return null;
            if (typeof path !== 'string') return null;
            if (path.startsWith('http')) return path;
            const baseUrl = process.env.BASE_URL || 'https://matchhala.chathala.com';
            return `${baseUrl}${path.startsWith('/') ? '' : '/'}${path}`;
        };

        // استخراج أفضل صورة من photos array
        let mainImage = user.profileImage;
        if (user.photos && user.photos.length > 0) {
            const mainPhoto = user.photos.find(p => p.order === 0) || user.photos[0];
            if (mainPhoto?.original) mainImage = mainPhoto.original;
            else if (mainPhoto?.thumbnail) mainImage = mainPhoto.thumbnail;
        }

        // تحويل photos array إلى URLs
        const photoUrls = user.photos
            ? user.photos.map(p => getFullUrl(typeof p === 'string' ? p : (p.original || p.thumbnail))).filter(Boolean)
            : [];

        const profileData = {
            _id: user._id,
            name: user.name,
            profileImage: getFullUrl(mainImage),
            photos: photoUrls,
            birthDate: user.birthDate,
            gender: user.gender,
            country: user.country,
            city: user.city,
            bio: user.bio,
            interests: user.interests || [],
            isOnline: user.isOnline || false,
            isPremium: user.isPremium || false,
            isVerified: user.verification?.isVerified || false,
            halaId: user.halaId,
            lastLogin: user.lastLogin,
            createdAt: user.createdAt
        };

        res.status(200).json({ success: true, data: { user: profileData } });
    } catch (error) {
        console.error('خطأ في عرض البروفايل:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id
// @desc    الحصول على مستخدم واحد
// @access  Private/Admin
router.get('/:id', protect, adminOnly, async (req, res) => {
    try {
        const user = await User.findById(req.params.id)
            .select('-password -resetPasswordToken -resetPasswordExpire +lastIP');

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // إحصائيات إضافية للأدمن
        const Conversation = require('../models/Conversation');
        const Message = require('../models/Message');
        const FlaggedMessage = require('../models/FlaggedMessage');
        const Friendship = require('../models/Friendship');

        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const [conversationCount, messageCount, flaggedCount,
               friendsCount, pendingSentCount, pendingReceivedCount, requestsSentToday] = await Promise.all([
            Conversation.countDocuments({ participants: user._id }),
            Message.countDocuments({ sender: user._id }),
            FlaggedMessage.countDocuments({ sender: user._id }),
            // 👥 نظام الأصدقاء
            Friendship.countDocuments({ status: 'accepted', $or: [{ requester: user._id }, { recipient: user._id }] }),
            Friendship.countDocuments({ status: 'pending', requester: user._id }),
            Friendship.countDocuments({ status: 'pending', recipient: user._id }),
            Friendship.countDocuments({ requester: user._id, createdAt: { $gte: startOfDay } })
        ]);

        res.status(200).json({
            success: true,
            data: {
                user,
                stats: {
                    conversations: conversationCount,
                    messages: messageCount,
                    flaggedMessages: flaggedCount,
                    // 👥 الأصدقاء — لكشف أنماط السبام (requestsSentToday المرتفع = مؤشر)
                    friends: friendsCount,
                    friendRequestsSent: pendingSentCount,
                    friendRequestsReceived: pendingReceivedCount,
                    friendRequestsSentToday: requestsSentToday
                }
            }
        });

    } catch (error) {
        console.error('خطأ في جلب المستخدم:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});

// @route   DELETE /api/users/:id
// @desc    حذف مستخدم
// @access  Private/Admin
router.delete('/:id', protect, adminOnly, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // 🧹 تنظيف شامل: تمريرات/إعجابات/زيارات/مطابقات/إشعارات/أصدقاء/قوائم/ملفات صور
        const cleanupDeletedUser = require('../utils/cleanupDeletedUser');
        await cleanupDeletedUser(user._id, user);

        await user.deleteOne();

        // إبطال الـ Cache
        invalidateUsers();

        res.status(200).json({
            success: true,
            message: 'تم حذف المستخدم بنجاح'
        });

    } catch (error) {
        console.error('خطأ في حذف المستخدم:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});

// @route   PUT /api/users/:id
// @desc    تعديل بيانات مستخدم
// @access  Private/Admin
router.put('/:id', protect, adminOnly, async (req, res) => {
    try {
        const { name, email, role } = req.body;

        // التحقق من وجود المستخدم
        const user = await User.findById(req.params.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // التحقق من عدم تكرار البريد الإلكتروني
        if (email && email !== user.email) {
            const emailExists = await User.findOne({ email });
            if (emailExists) {
                return res.status(400).json({
                    success: false,
                    message: 'البريد الإلكتروني مستخدم بالفعل'
                });
            }
        }

        // تحديث البيانات
        if (name) user.name = name;
        if (email) user.email = email;
        if (role) user.role = role;

        // ✅ تحديث النبذة (حذف أو تعديل من الأدمن)
        if (req.body.hasOwnProperty('bio')) {
            const oldBio = user.bio;
            user.bio = req.body.bio || '';

            // لو تم حذف النبذة (كان فيها محتوى وصارت فاضية) → مخالفة + إشعار
            if (oldBio && oldBio.trim() && !user.bio.trim()) {
                const currentViolations = user.bannedWords?.violations || 0;
                user.set('bannedWords.violations', currentViolations + 1);
                user.set('bannedWords.lastViolationDate', new Date());

                // إشعار المستخدم
                try {
                    const pushNotificationService = require('../services/pushNotificationService');
                    await pushNotificationService.sendNotificationToUser(user._id, {
                        title: '⚠️ تم حذف النبذة تلقائياً',
                        body: 'اكتشف نظام الحماية مخالفة في النبذة الشخصية، وتمّت إزالتها تلقائياً. مخالفة ' + (currentViolations + 1) + ' — يُرجى الالتزام بالشروط.'
                    }, { type: 'warning' });
                } catch(e) { console.error('Push error:', e.message); }
            }
        }

        await user.save();

        // إبطال الـ Cache
        invalidateUsers();

        res.status(200).json({
            success: true,
            message: 'تم تحديث بيانات المستخدم بنجاح',
            data: {
                user: {
                    _id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    isActive: user.isActive
                }
            }
        });

    } catch (error) {
        console.error('خطأ في تحديث المستخدم:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});

// @route   DELETE /api/users/:id/prompts/:key
// @desc    💬 حذف جواب سؤال تعارف مخالف (adminOnly ← يُسجَّل في سجلّ الإشراف) + إشعار لصاحبه
router.delete('/:id/prompts/:key', protect, adminOnly, async (req, res) => {
    try {
        const r = await User.updateOne({ _id: req.params.id }, { $pull: { prompts: { key: req.params.key } } });
        if (!r.modifiedCount) return res.status(404).json({ success: false, message: 'الجواب غير موجود' });
        require('../services/pushNotificationService').sendNotificationToUser(req.params.id, {
            title: '🗑️ حُذف أحد أجوبتك',
            body: 'حذف فريق هلا جواباً من «أسئلة التعارف» في ملفك لمخالفته سياسة المحتوى.'
        }, { type: 'photo_action' }).catch(() => null);
        res.json({ success: true, message: 'حُذف الجواب' });
    } catch (error) {
        console.error('خطأ في حذف جواب التعارف:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   DELETE /api/users/:id/status
// @desc    💭 حذف حالة مخالفة (adminOnly ← سجلّ الإشراف) + إشعار لصاحبها
router.delete('/:id/status', protect, adminOnly, async (req, res) => {
    try {
        const r = await User.updateOne({ _id: req.params.id, userStatus: { $exists: true } }, { $unset: { userStatus: 1 } });
        if (!r.modifiedCount) return res.status(404).json({ success: false, message: 'لا حالة لهذا المستخدم' });
        require('../services/pushNotificationService').sendNotificationToUser(req.params.id, {
            title: '🗑️ حُذفت حالتك',
            body: 'حذف فريق هلا حالتك لمخالفتها سياسة المحتوى.'
        }, { type: 'photo_action' }).catch(() => null);
        res.json({ success: true, message: 'حُذفت الحالة' });
    } catch (error) {
        console.error('خطأ في حذف الحالة:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/bio-action
// @desc    Ban or restore user bio (admin)
// @access  Private/Admin
router.put('/:id/bio-action', protect, adminOnly, async (req, res) => {
    try {
        const { action, reason } = req.body;
        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        if (action === 'ban') {
            // Save original bio before banning
            const originalBio = user.bio || '';
            user.bioStatus = {
                status: 'banned',
                originalBio,
                reason: reason || 'نبذة مخالفة',
                bannedAt: new Date()
            };
            user.bio = '';

            // Increment violations
            const currentViolations = user.bannedWords?.violations || 0;
            const newViolations = currentViolations + 1;
            user.set('bannedWords.violations', newViolations);
            user.set('bannedWords.lastViolationDate', new Date());

            // ✅ تطبيق فترة تهدئة تصاعدية: لا يمكن إضافة نبذة جديدة إلا بعدها
            //   24 ساعة للمخالفة الأولى، +24 لكل تكرار، بحدّ أقصى أسبوع
            const cooldownHours = Math.min(24 * newViolations, 168);
            const bioBlockedUntil = new Date(Date.now() + cooldownHours * 60 * 60 * 1000);
            user.restrictions = user.restrictions || {};
            user.set('restrictions.bioBlocked', true);
            user.set('restrictions.bioBlockedUntil', bioBlockedUntil);
            user.set('restrictions.bioBlockedReason', reason || 'نبذة مخالفة');

            // Send notification
            try {
                const durText = cooldownHours >= 168 ? 'أسبوع' : `${cooldownHours} ساعة`;
                const pushNotificationService = require('../services/pushNotificationService');
                await pushNotificationService.sendNotificationToUser(user._id, {
                    title: '⚠️ تم حذف النبذة تلقائياً',
                    body: `اكتشف نظام الحماية مخالفة في النبذة، وتمّت إزالتها. لا يمكنك إضافة نبذة جديدة قبل ${durText}. مخالفة ${newViolations} — يُرجى الالتزام بالشروط.`
                }, { type: 'warning' });
            } catch(e) { console.error('Push error:', e.message); }

            // ✅ تسجيل Violation مع النبذة الأصلية كـ دليل
            try {
                const Violation = require('../models/Violation');
                await Violation.create({
                    user: user._id,
                    type: 'bio',
                    reason: reason || 'نبذة مخالفة',
                    action: 'bio_reset',
                    source: 'admin',
                    admin: req.user._id,
                    evidence: {
                        kind: 'bio',
                        text: originalBio
                    }
                });
            } catch (e) { console.error('violation (bio) error:', e.message); }

        } else if (action === 'restore') {
            // Restore original bio
            if (user.bioStatus?.originalBio) {
                user.bio = user.bioStatus.originalBio;
            }
            user.bioStatus = {
                status: 'active',
                originalBio: null,
                reason: null,
                bannedAt: null
            };
            // ✅ رفع تهدئة النبذة عند الاستعادة
            user.set('restrictions.bioBlocked', false);
            user.set('restrictions.bioBlockedUntil', null);
            user.set('restrictions.bioBlockedReason', null);
        } else {
            return res.status(400).json({ success: false, message: 'إجراء غير صالح' });
        }

        await user.save();
        invalidateUsers();

        // ✅ Socket event يُبلغ iOS فوراً → يُحدّث البروفايل في كل الشاشات
        if (global.io) {
            global.io.to(`user:${user._id}`).emit('profile-updated', {
                type: 'bio',
                action: action,                  // 'ban' أو 'restore'
                bio: user.bio,
                bioStatus: user.bioStatus,
                reason: reason || null
            });
        }

        res.status(200).json({
            success: true,
            message: action === 'ban' ? 'تم حظر النبذة بنجاح' : 'تم إعادة النبذة بنجاح',
            data: { bio: user.bio, bioStatus: user.bioStatus }
        });
    } catch (error) {
        console.error('خطأ في إجراء النبذة:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/bio
// @desc    Edit user bio (admin) — تعديل/استبدال النبذة مباشرة
// @access  Private/Admin
router.put('/:id/bio', protect, adminOnly, async (req, res) => {
    try {
        const { bio } = req.body;
        if (typeof bio !== 'string') {
            return res.status(400).json({ success: false, message: 'النبذة مطلوبة (نص)' });
        }
        const trimmed = bio.trim();
        if (trimmed.length > 500) {
            return res.status(400).json({ success: false, message: 'النبذة طويلة جداً (الحد 500 حرف)' });
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // ✅ التعديل المباشر — بدون فحص banned words (الأدمن مسؤول عن المحتوى)
        user.bio = trimmed;
        // ✅ استعادة الحالة لو كانت محظورة
        if (user.bioStatus?.status === 'banned') {
            user.bioStatus = {
                status: 'active',
                originalBio: null,
                reason: null,
                bannedAt: null
            };
        }
        await user.save();
        invalidateUsers();

        // ✅ Socket — يُحدّث iOS فوراً
        if (global.io) {
            global.io.to(`user:${user._id}`).emit('profile-updated', {
                type: 'bio',
                bio: user.bio,
                bioStatus: user.bioStatus,
                editedByAdmin: true
            });
        }

        res.status(200).json({
            success: true,
            message: 'تم تحديث النبذة بنجاح',
            data: { bio: user.bio, bioStatus: user.bioStatus }
        });
    } catch (error) {
        console.error('خطأ في تعديل النبذة:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/toggle-active
// @desc    تفعيل/إلغاء تفعيل مستخدم
// @access  Private/Admin
router.put('/:id/toggle-active', protect, adminOnly, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        user.isActive = !user.isActive;
        await user.save();

        // إبطال الـ Cache
        invalidateUsers();

        res.status(200).json({
            success: true,
            message: user.isActive ? 'تم تفعيل المستخدم' : 'تم إلغاء تفعيل المستخدم',
            data: {
                user
            }
        });

    } catch (error) {
        console.error('خطأ في تحديث المستخدم:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});

// @route   GET /api/users/:id/activity
// @desc    الحصول على نشاط مستخدم محدد
// @access  Private/Admin
router.get('/:id/activity', protect, adminOnly, async (req, res) => {
    try {
        const Conversation = require('../models/Conversation');
        const Message = require('../models/Message');
        const Swipe = require('../models/Swipe');
        const ProfileView = require('../models/ProfileView');
        const Appeal = require('../models/Appeal');
        const SpamReport = require('../models/SpamReport');

        const userId = req.params.id;
        const user = await User.findById(userId).select('-password');

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // إحصائيات المحادثات والرسائل
        const [userConversations, userMessages] = await Promise.all([
            Conversation.find({ participants: userId })
                .populate('lastMessage')
                .populate('participants', 'name email profileImage halaId isOnline lastLogin')
                .sort({ updatedAt: -1 }),  // ✅ الأحدث أولاً
            Message.find({ sender: userId, isDeleted: false })
                .sort({ createdAt: -1 })   // ✅ الأحدث أولاً (بدل insertion order)
                .limit(50)                 // قيد سريع للأداء
        ]);

        // إحصائيات السوايب
        const [likesGiven, dislikesGiven, superlikesGiven, likesReceived, superlikesReceived] = await Promise.all([
            Swipe.countDocuments({ swiper: userId, type: 'like' }),
            Swipe.countDocuments({ swiper: userId, type: 'dislike' }),
            Swipe.countDocuments({ swiper: userId, type: 'superlike' }),
            Swipe.countDocuments({ swiped: userId, type: 'like' }),
            Swipe.countDocuments({ swiped: userId, type: 'superlike' })
        ]);

        // إحصائيات زيارات البروفايل
        const [profileViewsReceived, profileViewsGiven] = await Promise.all([
            ProfileView.countDocuments({ viewed: userId }),
            ProfileView.countDocuments({ viewer: userId })
        ]);

        // إحصائيات البلاغات
        const [reportsReceived, reportsSent, recentReportsReceived] = await Promise.all([
            Report.countDocuments({ reportedUser: userId }),
            Report.countDocuments({ reportedBy: userId }),
            Report.find({ reportedUser: userId })
                .sort({ createdAt: -1 })
                .limit(5)
                .populate('reportedBy', 'name halaId profileImage')
                .select('reportedBy category status createdAt')
                .lean()
        ]);

        // الاستئنافات
        const appeals = await Appeal.find({ user: userId }).sort({ createdAt: -1 }).lean();

        // بلاغات السبام
        const spamReportsCount = await SpamReport.countDocuments({ userId: userId });

        // 👥 إحصائيات الأصدقاء (لكشف أنماط السبام — sentToday المرتفع = مؤشر)
        const Friendship = require('../models/Friendship');
        const friendsStartOfDay = new Date();
        friendsStartOfDay.setHours(0, 0, 0, 0);
        const [friendsCount, friendRequestsSent, friendRequestsReceived, friendRequestsSentToday] = await Promise.all([
            Friendship.countDocuments({ status: 'accepted', $or: [{ requester: userId }, { recipient: userId }] }),
            Friendship.countDocuments({ status: 'pending', requester: userId }),
            Friendship.countDocuments({ status: 'pending', recipient: userId }),
            Friendship.countDocuments({ requester: userId, createdAt: { $gte: friendsStartOfDay } })
        ]);

        // حساب الإحصائيات
        const stats = {
            totalConversations: userConversations.length,
            activeConversations: userConversations.filter(c => c.isActive).length,
            totalMessagesSent: userMessages.length,
            lastActivity: user.lastLogin || user.updatedAt,
            // إحصائيات السوايب
            likesGiven,
            dislikesGiven,
            superlikesGiven,
            likesReceived,
            superlikesReceived,
            // إحصائيات زيارات البروفايل
            profileViewsReceived,
            profileViewsGiven,
            // إحصائيات البلاغات
            reportsReceived,
            reportsSent,
            spamReportsCount,
            // 👥 الأصدقاء
            friendsCount,
            friendRequestsSent,
            friendRequestsReceived,
            friendRequestsSentToday
        };

        // ✅ عدد مخالفات لكل محادثة (banned_word violations)
        const Violation = require('../models/Violation');
        const convIds = userConversations.map(c => c._id);
        const violationCountsByConv = await Violation.aggregate([
            { $match: { user: user._id, 'evidence.conversationId': { $in: convIds } } },
            { $group: { _id: '$evidence.conversationId', count: { $sum: 1 } } }
        ]);
        const violationMap = {};
        violationCountsByConv.forEach(v => { violationMap[String(v._id)] = v.count; });

        const conversationsWithViolations = userConversations.map(c => {
            const obj = c.toObject ? c.toObject() : c;
            obj.violationsCount = violationMap[String(c._id)] || 0;
            return obj;
        });

        res.status(200).json({
            success: true,
            data: {
                user,
                // 💬 أسئلة التعارف بنصّ السؤال (المخزَّن مفتاح وجواب)
                promptsView: require('../config/profilePrompts').serializePrompts(user.prompts),
                // 💭 الحالة السارية (null إن انتهت)
                statusView: require('../utils/userStatus').publicStatus(user.userStatus),
                stats,
                conversations: conversationsWithViolations,
                // ✅ زيادة من 10 إلى 30 + كشف الصور المؤقتة المنتهية للإشراف
                recentMessages: userMessages.slice(0, 30).map(withExpiredPhotoForAdmin),
                recentReportsReceived,
                appeals
            }
        });

    } catch (error) {
        console.error('خطأ في جلب نشاط المستخدم:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});


// @route   PUT /api/users/:id/ban
// @desc    حظر/إلغاء حظر مستخدم
// @access  Private/Admin
router.put('/:id/ban', protect, adminOnly, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        const isBanned = user.bannedWords?.isBanned;

        if (isBanned) {
            // إلغاء الحظر
            user.set('bannedWords.isBanned', false);
            user.set('bannedWords.bannedAt', null);
            user.set('bannedWords.banReason', null);
            // ✅ مسح التعليق أيضاً — وإلا يبقى المستخدم مقنّعاً «مستخدم موقوف»
            // للطرف الآخر إذا كان معلقاً نهائياً (isSuspended + level 5)
            user.set('suspension.isSuspended', false);
            user.set('suspension.suspendedUntil', null);
            user.set('suspension.reason', null);
            user.isActive = true;
        } else {
            // حظر
            user.set('bannedWords.isBanned', true);
            user.set('bannedWords.bannedAt', new Date());
            user.set('bannedWords.banReason', req.body.reason || 'حظر يدوي من الأدمن');
            user.isActive = false;
        }

        await user.save();
        invalidateUsers();

        res.json({
            success: true,
            message: isBanned ? 'تم إلغاء حظر المستخدم' : 'تم حظر المستخدم',
            data: { user }
        });
    } catch (error) {
        console.error('خطأ في حظر المستخدم:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// ═══════════════════════════════════════════════════════════════════
// ✅ ميزات جديدة: تعليق + إشعارات + مخالفات + أسماء + صور
// ═══════════════════════════════════════════════════════════════════

const pushNotificationService = require('../services/pushNotificationService');
const Notification = require('../models/Notification');
const { hideUser, unhideUser, DURATIONS, isCurrentlyHidden } = require('../utils/hideManager');

// ══════════════════════════════════════════════════════════
// @route   POST /api/users/:id/hide
// @desc    إخفاء حساب مستخدم من Explore/Search كعقوبة
// @access  Private/Admin
// @body    { duration: '24h'|'3d'|'7d'|'30d'|'permanent', reason }
// ══════════════════════════════════════════════════════════
router.post('/:id/hide', protect, adminOnly, async (req, res) => {
    try {
        const { duration = '7d', reason = '' } = req.body;
        if (!Object.keys(DURATIONS).includes(duration)) {
            return res.status(400).json({ success: false, message: 'مدة غير صالحة' });
        }

        const user = await hideUser(req.params.id, {
            duration,
            reason: reason.trim(),
            adminId: req.user._id
        });

        // إشعار المستخدم بأن حسابه أُخفي
        try {
            const title = '🙈 حسابك مخفي عن العام';
            const untilTxt = user.hidden.hiddenUntil
                ? `حتى ${new Date(user.hidden.hiddenUntil).toLocaleDateString('ar')}`
                : 'بشكل دائم';
            const body = `حسابك لن يظهر في الاكتشاف والبحث ${untilTxt}. يمكنك الاستئناف من تطبيقك.`;

            await pushNotificationService.sendNotificationToUser(String(user._id), {
                title, body
            }, { type: 'account_hidden' }).catch(() => {});

            await Notification.create({
                title, body,
                type: 'system',
                sender: req.user._id,
                recipients: 'specific',
                targetUsers: [user._id],
                status: 'sent',
                sentAt: new Date()
            });

            user.hidden.notified = true;
            await user.save();

            // Socket event للعميل ليُحدّث UI فوراً
            if (global.io) {
                global.io.to(`user:${String(user._id)}`).emit('account-hidden', {
                    hiddenUntil: user.hidden.hiddenUntil,
                    reason: user.hidden.reason
                });
            }
        } catch (notifErr) {
            console.error('hide notify error:', notifErr.message);
        }

        invalidateUsers();
        res.json({
            success: true,
            message: 'تم إخفاء الحساب وتنبيه المستخدم',
            data: {
                userId: user._id,
                hiddenUntil: user.hidden.hiddenUntil,
                reason: user.hidden.reason
            }
        });
    } catch (error) {
        console.error('hide user error:', error);
        res.status(500).json({ success: false, message: error.message || 'خطأ في السيرفر' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   POST /api/users/:id/unhide
// @desc    فك إخفاء حساب
// @access  Private/Admin
// ══════════════════════════════════════════════════════════
router.post('/:id/unhide', protect, adminOnly, async (req, res) => {
    try {
        const user = await unhideUser(req.params.id, { adminId: req.user._id, source: 'admin' });

        // إشعار المستخدم
        try {
            const title = '✅ تم إعادة حسابك للظهور';
            const body = 'حسابك ظاهر الآن في الاكتشاف والبحث. مرحباً بعودتك!';
            await pushNotificationService.sendNotificationToUser(String(user._id), {
                title, body
            }, { type: 'account_unhidden' }).catch(() => {});

            await Notification.create({
                title, body,
                type: 'system',
                sender: req.user._id,
                recipients: 'specific',
                targetUsers: [user._id],
                status: 'sent',
                sentAt: new Date()
            });

            if (global.io) {
                global.io.to(`user:${String(user._id)}`).emit('account-unhidden');
            }
        } catch (e) { /* fail-silent */ }

        invalidateUsers();
        res.json({ success: true, message: 'تم فك إخفاء الحساب', data: { userId: user._id } });
    } catch (error) {
        console.error('unhide user error:', error);
        res.status(500).json({ success: false, message: error.message || 'خطأ في السيرفر' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   GET /api/users/me/hide-status
// @desc    حالة إخفاء حسابي (للعميل ليعرض الشريط + خيار الاستئناف)
// @access  Private
// ══════════════════════════════════════════════════════════
const getHideStatus = async (req, res) => {
    try {
        const user = await User.findById(req.user._id).select('hidden').lean();
        const active = isCurrentlyHidden(user);
        res.json({
            success: true,
            data: {
                isHidden: active,
                hiddenUntil: user?.hidden?.hiddenUntil || null,
                reason: user?.hidden?.reason || null,
                hiddenAt: user?.hidden?.hiddenAt || null
            }
        });
    } catch (error) {
        console.error('hide-status error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
};
router.get('/me/hide-status', protect, getHideStatus);

// ══════════════════════════════════════════════════════════
// @route   POST /api/users/:id/clear-reports
// @desc    تصفير كل البلاغات المفتوحة على المستخدم + تنبيهه
// @access  Private/Admin
// @body    { reason?, includeResolved? }  افتراضي: pending + reviewing فقط
// ══════════════════════════════════════════════════════════
router.post('/:id/clear-reports', protect, adminOnly, async (req, res) => {
    try {
        const { reason = '', includeResolved = false } = req.body;
        const userId = req.params.id;

        const user = await User.findById(userId).select('_id name');
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // ✅ تصفير كل البلاغات غير الملغاة سابقاً (شامل: pending+reviewing+resolved+rejected)
        // المستخدم البريء الذي تراكمت عليه بلاغات يستحق تصفير الشارة كاملاً
        const Report = require('../models/Report');
        const filter = {
            reportedUser: userId,
            status: { $nin: ['cancelled'] }
        };

        const reports = await Report.find(filter).select('_id reportedBy');
        const totalReports = reports.length;

        if (totalReports === 0) {
            return res.json({
                success: true,
                message: 'لا توجد بلاغات مفتوحة لتصفيرها',
                data: { clearedCount: 0, notifiedReporters: 0 }
            });
        }

        // تحديث كل البلاغات → cancelled
        await Report.updateMany(filter, {
            $set: {
                status: 'cancelled',
                'cancelled.cancelledAt': new Date(),
                'cancelled.cancelledBy': req.user._id,
                'cancelled.reason': reason.trim() || 'تصفير جماعي من الأدمن',
                'cancelled.notified': true,
                resolvedBy: req.user._id,
                resolvedAt: new Date()
            }
        });

        // ═══════════════════════════════════════════════════════
        // 1. تنبيه المستخدم صاحب الحساب (الذي تم تصفير بلاغاته)
        // ═══════════════════════════════════════════════════════
        try {
            const title = '✅ تم تصفير البلاغات عن حسابك';
            const body = `تم تصفير ${totalReports} بلاغ عن حسابك. نشكرك على الالتزام بسياسة التطبيق.`;

            await pushNotificationService.sendNotificationToUser(String(user._id), {
                title, body
            }, { type: 'report_cancelled' }).catch(() => {});

            await Notification.create({
                title, body,
                type: 'system',
                sender: req.user._id,
                recipients: 'specific',
                targetUsers: [user._id],
                status: 'sent',
                sentAt: new Date()
            });

            if (global.io) {
                global.io.to(`user:${String(user._id)}`).emit('reports-cleared', {
                    count: totalReports
                });
            }
        } catch (notifErr) {
            console.error('clear-reports notify user error:', notifErr.message);
        }

        // ✅ تنبيه المستخدم فقط — لا تنبيه للمُبلِّغين (حسب طلب الأدمن)
        res.json({
            success: true,
            message: `تم تصفير ${totalReports} بلاغ + تنبيه المستخدم`,
            data: {
                clearedCount: totalReports,
                userId: String(user._id)
            }
        });
    } catch (error) {
        console.error('clear-reports error:', error);
        res.status(500).json({ success: false, message: error.message || 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/violations
// @desc    تحديد عدد مخالفات الكلمات المحظورة يدوياً
// @access  Private/Admin
router.put('/:id/violations', protect, adminOnly, async (req, res) => {
    try {
        const { violations } = req.body;

        if (violations === undefined || violations < 0) {
            return res.status(400).json({ success: false, message: 'عدد المخالفات مطلوب (0 أو أكثر)' });
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        user.set('bannedWords.violations', violations);

        // ✅ جلب الحد من الإعدادات (افتراضي 5)
        const Settings = require('../models/Settings');
        const appSettings = await Settings.getSettings();
        const maxViolations = appSettings?.maxBannedWordViolations || 5;

        // إلغاء الحظر التلقائي إذا تم تقليل المخالفات
        if (violations < maxViolations && user.bannedWords?.isBanned) {
            user.set('bannedWords.isBanned', false);
            user.set('bannedWords.bannedAt', null);
            user.set('bannedWords.banReason', null);
            user.isActive = true;
        }

        // حظر تلقائي إذا تم زيادة المخالفات للحد
        if (violations >= maxViolations && !user.bannedWords?.isBanned) {
            user.set('bannedWords.isBanned', true);
            user.set('bannedWords.bannedAt', new Date());
            user.set('bannedWords.banReason', 'حظر تلقائي - تحديد مخالفات من الأدمن');
            user.isActive = false;
        }

        await user.save();
        invalidateUsers();

        // ✅ إشعار المستخدم عند زيادة المخالفات
        if (violations > 0) {
            try {
                const pushNotificationService = require('../services/pushNotificationService');
                const Settings = require('../models/Settings');
                const appSettings = await Settings.getSettings();
                const maxV = appSettings?.maxBannedWordViolations || 5;

                await pushNotificationService.sendNotificationToUser(user._id, {
                    title: violations >= maxV ? '🚫 تم إيقاف حسابك' : '⚠️ مخالفة',
                    body: violations >= maxV
                        ? 'تم إيقاف حسابك بسبب تجاوز حد المخالفات المسموح. تواصل مع الإدارة.'
                        : `تم تسجيل مخالفة جديدة على حسابك (${violations} من ${maxV}). تجاوز الحد يؤدي لإيقاف الحساب.`
                }, { type: 'warning' });
            } catch(e) { console.error('Push error:', e.message); }
        }

        res.json({
            success: true,
            message: `تم تحديد المخالفات إلى ${violations}`,
            data: {
                _id: user._id,
                name: user.name,
                bannedWords: user.bannedWords
            }
        });
    } catch (error) {
        console.error('خطأ في تحديد المخالفات:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   POST /api/users/send-notification
// @desc    إرسال إشعار لمستخدم معين (بالبريد/الاسم/المعرف)
// @access  Private/Admin
router.post('/send-notification', protect, adminOnly, async (req, res) => {
    try {
        const { title, body, identifier, identifierType = 'id', type = 'system', data = {} } = req.body;

        if (!title || !body) {
            return res.status(400).json({ success: false, message: 'العنوان والمحتوى مطلوبان' });
        }
        if (!identifier) {
            return res.status(400).json({ success: false, message: 'معرف المستخدم مطلوب (id أو email أو name)' });
        }

        // البحث عن المستخدم حسب النوع
        let user;
        switch (identifierType) {
            case 'email':
                user = await User.findOne({ email: identifier.toLowerCase().trim() });
                break;
            case 'name':
                user = await User.findOne({ name: { $regex: new RegExp(`^${identifier.trim()}$`, 'i') } });
                break;
            case 'id':
            default:
                user = await User.findById(identifier);
                break;
        }

        if (!user) {
            return res.status(404).json({
                success: false,
                message: `المستخدم غير موجود (${identifierType}: ${identifier})`
            });
        }

        // إرسال الإشعار
        const result = await pushNotificationService.sendNotificationToUser(
            user._id,
            { title, body },
            { type, ...data, fromAdmin: true, adminId: req.user._id.toString() },
            true
        );

        // إرسال عبر Socket.IO أيضاً
        if (global.io) {
            global.io.to(`user-${user._id}`).emit('notification', {
                title, body, type, data, fromAdmin: true
            });
        }

        res.json({
            success: true,
            message: `تم إرسال الإشعار لـ ${user.name} (${user.email})`,
            data: {
                user: { _id: user._id, name: user.name, email: user.email },
                result
            }
        });
    } catch (error) {
        console.error('خطأ في إرسال الإشعار:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   PUT /api/users/:id/suspend
// @desc    تعليق/إلغاء تعليق عضوية مستخدم — نظام تدريجي
// @access  Private/Admin
//
// Body Parameters:
//   duration: '24h' | '48h' | '3d' | '7d' | 'permanent' | 'auto' | 'unsuspend' | عدد أيام
//   reason:   سبب التعليق (اختياري)
//   notify:   إرسال إشعار للمستخدم (default: true)
//   source:   'admin' | 'auto' — مصدر التعليق (default: 'admin')
//
// 'auto' → يختار المستوى التالي تلقائياً بناءً على level الحالي
//   المستوى 0→1: 24h | 1→2: 48h | 2→3: 3d | 3→4: 7d | 4→5: دائم
//
// Response: يرجع بيانات المستخدم مع suspension (level, totalSuspensions, history)
// ══════════════════════════════════════════════════════════
router.put('/:id/suspend', protect, adminOnly, async (req, res) => {
    try {
        const { duration, reason, notify = true, source = 'admin' } = req.body;
        // duration: 'escalate', 'warn-1', 'warn-2', 'restrict-new', 'restrict-all',
        //           '24h', '48h', '3d', '7d', 'permanent', 'auto', 'unsuspend', 'unrestrict', عدد أيام

        // ✅ تصعيد موحّد — يرفع المستوى تلقائياً
        if (duration === 'escalate') {
            const { escalateUser } = require('../middleware/escalation');
            const result = await escalateUser(req.params.id, reason || 'إجراء إداري', 'admin');
            return res.json({
                success: result.success,
                message: result.message,
                data: result
            });
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // ═══ تحذيرات ═══
        if (duration === 'warn-1' || duration === 'warn-2') {
            const warnLevel = duration === 'warn-1' ? 1 : 2;
            user.set('warnings.level', warnLevel);
            user.set('warnings.lastWarningAt', new Date());
            const history = user.warnings?.history || [];
            history.push({
                level: warnLevel,
                reason: reason || 'مخالفة سياسة الاستخدام',
                issuedBy: req.user._id,
                source: source,
                at: new Date()
            });
            user.set('warnings.history', history);
            await user.save();

            // إشعار المستخدم
            if (notify) {
                const isFirst = warnLevel === 1;
                const pushNotificationService = require('../services/pushNotificationService');
                await pushNotificationService.sendNotificationToUser(user._id, {
                    title: isFirst ? '⚠️ تنبيه أول' : '🔴 تنبيه أخير!',
                    body: isFirst
                        ? 'تم رصد مخالفة لسياسة الاستخدام. هذا تنبيه أول — يرجى الالتزام بالشروط.'
                        : 'تنبيه أخير — تم رصد مخالفة متكررة. المخالفة القادمة ستؤدي لتقييد حسابك تلقائياً.'
                }, { type: 'warning', warningLevel: warnLevel });

                if (global.io) {
                    global.io.to(`user:${user._id}`).emit('account-warning', {
                        level: warnLevel, reason: reason || 'مخالفة سياسة الاستخدام'
                    });
                }
            }

            return res.json({
                success: true,
                message: `تم إرسال تحذير ${warnLevel === 1 ? 'أول' : 'أخير'} لـ ${user.name}`,
                data: { user: { _id: user._id, name: user.name, warnings: user.warnings } }
            });
        }

        // ═══ تقييد المراسلة ═══
        if (duration === 'restrict-new' || duration === 'restrict-all') {
            const restrictLevel = duration === 'restrict-new' ? 'new_only' : 'all';
            const hours = restrictLevel === 'new_only' ? 24 : 48;
            const until = new Date(Date.now() + hours * 60 * 60 * 1000);

            user.set('restrictions.messagingRestricted', true);
            user.set('restrictions.messagingRestrictedUntil', until);
            user.set('restrictions.messagingRestrictedLevel', restrictLevel);
            user.set('restrictions.restrictionReason', reason || 'مخالفة سياسة الاستخدام');
            await user.save();

            if (notify) {
                const pushNotificationService = require('../services/pushNotificationService');
                const msg = restrictLevel === 'new_only'
                    ? 'تم تقييد حسابك مؤقتاً بسبب مخالفات. لا يمكنك بدء محادثات جديدة لمدة 24 ساعة.'
                    : 'تم تقييد حسابك بسبب مخالفات متكررة. لا يمكنك إرسال أي رسائل لمدة 48 ساعة.';

                await pushNotificationService.sendNotificationToUser(user._id, {
                    title: restrictLevel === 'new_only' ? '🔒 تقييد مؤقت' : '🔒 تقييد كامل',
                    body: msg
                }, { type: 'account_restricted', restrictLevel, until: until.toISOString() });

                if (global.io) {
                    global.io.to(`user:${user._id}`).emit('account-restricted', {
                        level: restrictLevel,
                        until: until.toISOString(),
                        reason: reason || 'مخالفة سياسة الاستخدام'
                    });
                }
            }

            return res.json({
                success: true,
                message: `تم تقييد ${user.name} — ${restrictLevel === 'new_only' ? 'محادثات جديدة' : 'كل الرسائل'} لمدة ${hours} ساعة`,
                data: { user: { _id: user._id, name: user.name, restrictions: user.restrictions } }
            });
        }

        // ═══ فك التقييد ═══
        if (duration === 'unrestrict') {
            user.set('restrictions.messagingRestricted', false);
            user.set('restrictions.messagingRestrictedUntil', null);
            user.set('restrictions.messagingRestrictedLevel', null);
            user.set('restrictions.restrictionReason', null);
            // ✅ فك قيود الصورة/الاسم/النبذة أيضاً
            user.set('restrictions.photoBlocked', false);
            user.set('restrictions.photoBlockedUntil', null);
            user.set('restrictions.photoBlockedReason', null);
            user.set('restrictions.nameBlocked', false);
            user.set('restrictions.nameBlockedUntil', null);
            user.set('restrictions.nameBlockedReason', null);
            user.set('restrictions.bioBlocked', false);
            user.set('restrictions.bioBlockedUntil', null);
            user.set('restrictions.bioBlockedReason', null);
            user.set('warnings.level', 0);
            // ✅ نظّف قيود external promo أيضاً (bio lock + counter)
            user.set('externalPromo.bioLockedUntil', null);
            user.set('externalPromo.violations', 0);
            user.set('externalPromo.lastViolationAt', null);
            user.isActive = true;
            await user.save();
            invalidateUsers();

            // ✅ Socket events — التطبيق يمسح شاشة التقييد فوراً + يفك قفل المرفقات
            if (global.io) {
                global.io.to(`user:${user._id}`).emit('account-unsuspended');
                global.io.to(`user:${user._id}`).emit('account-unrestricted');
            }

            // ✅ إشعار push
            if (notify) {
                try {
                    const pushNotificationService = require('../services/pushNotificationService');
                    await pushNotificationService.sendNotificationToUser(user._id, {
                        title: '✅ تم فك التقييد',
                        body: 'تم فك التقييد عن حسابك. يمكنك الآن استخدام التطبيق بشكل طبيعي. شكراً لالتزامك.'
                    }, { type: 'account_unsuspended' });
                } catch(e) { console.error('Push error:', e.message); }
            }

            return res.json({
                success: true,
                message: `تم فك تقييد ${user.name} ومسح التحذيرات`
            });
        }

        // إلغاء التعليق
        if (duration === 'unsuspend') {
            user.set('suspension.isSuspended', false);
            user.set('suspension.suspendedUntil', null);
            user.set('suspension.reason', null);
            // ✅ مسح حظر الكلمات أيضاً — وإلا يبقى المستخدم مقنّعاً «مستخدم موقوف»
            // للطرف الآخر (isUserFullyBanned يفحص bannedWords.isBanned)
            user.set('bannedWords.isBanned', false);
            user.set('bannedWords.bannedAt', null);
            user.set('bannedWords.banReason', null);
            user.isActive = true;
            await user.save();
            invalidateUsers();

            // ✅ فك حظر الأجهزة المرتبطة بهذا المستخدم تلقائياً
            // (السيناريو: الأدمن فك التعليق لكن لم يفك حظر الجهاز يدوياً)
            try {
                const BannedDevice = require('../models/BannedDevice');
                const deviceResult = await BannedDevice.updateMany(
                    { originalUserId: user._id, isActive: true },
                    { $set: { isActive: false } }
                );
                if (deviceResult.modifiedCount > 0) {
                    console.log(`[unsuspend] auto-unban ${deviceResult.modifiedCount} device(s) for user ${user._id}`);
                }
            } catch (devErr) {
                console.error('Auto-unban device error:', devErr.message);
            }

            if (notify) {
                await pushNotificationService.sendNotificationToUser(user._id, {
                    title: '✅ تم إلغاء تعليق حسابك',
                    body: 'يمكنك الآن استخدام التطبيق بشكل طبيعي. مرحباً بعودتك!'
                }, { type: 'account_unsuspended' });

                await Notification.create({
                    title: '✅ تم إلغاء تعليق حسابك',
                    body: 'يمكنك الآن استخدام التطبيق بشكل طبيعي. مرحباً بعودتك!',
                    type: 'system',
                    recipients: 'specific',
                    targetUsers: [user._id],
                    sender: req.user._id,
                    data: { type: 'account_unsuspended', userId: user._id.toString() },
                    status: 'sent',
                    sentAt: new Date()
                });
            }

            if (global.io) {
                global.io.to(`user:${user._id}`).emit('account-unsuspended');
            }

            return res.json({
                success: true,
                message: 'تم إلغاء تعليق المستخدم',
                data: { user }
            });
        }

        // ======= حساب المدة والمستوى =======

        // خريطة المستويات: level → { hours, duration code, text }
        const SUSPENSION_LEVELS = {
            1: { hours: 24, code: '24h', text: '24 ساعة' },
            2: { hours: 48, code: '48h', text: '48 ساعة' },
            3: { hours: 72, code: '3d', text: '3 أيام' },
            4: { hours: 168, code: '7d', text: '7 أيام' },
            5: { hours: null, code: 'permanent', text: 'دائم' }
        };

        let suspendedUntil = null;
        let durationText = '';
        let newLevel = user.suspension?.level || 0;

        if (duration === 'auto') {
            // ✅ تعليق تلقائي تدريجي — المستوى التالي
            newLevel = Math.min((user.suspension?.level || 0) + 1, 5);
            const levelInfo = SUSPENSION_LEVELS[newLevel];
            suspendedUntil = levelInfo.hours
                ? new Date(Date.now() + levelInfo.hours * 60 * 60 * 1000)
                : null;
            durationText = levelInfo.text;
        } else {
            // تعليق يدوي من الأدمن
            switch (duration) {
                case '24h':
                    suspendedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
                    durationText = '24 ساعة';
                    newLevel = 1;
                    break;
                case '48h':
                    suspendedUntil = new Date(Date.now() + 48 * 60 * 60 * 1000);
                    durationText = '48 ساعة';
                    newLevel = 2;
                    break;
                case '3d':
                    suspendedUntil = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
                    durationText = '3 أيام';
                    newLevel = 3;
                    break;
                case '7d':
                    suspendedUntil = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
                    durationText = 'أسبوع';
                    newLevel = 4;
                    break;
                case 'permanent':
                    suspendedUntil = null;
                    durationText = 'دائم';
                    newLevel = 5;
                    break;
                default:
                    const days = parseInt(duration);
                    if (isNaN(days) || days <= 0) {
                        return res.status(400).json({
                            success: false,
                            message: 'المدة غير صحيحة. استخدم: 24h, 48h, 3d, 7d, permanent, auto, أو عدد أيام'
                        });
                    }
                    suspendedUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
                    durationText = `${days} يوم`;
                    // تحديد المستوى بناءً على عدد الأيام
                    if (days <= 1) newLevel = 1;
                    else if (days <= 2) newLevel = 2;
                    else if (days <= 3) newLevel = 3;
                    else if (days <= 7) newLevel = 4;
                    else newLevel = 5;
                    break;
            }
        }

        // ✅ حفظ في السجل قبل التحديث
        const historyEntry = {
            level: newLevel,
            reason: reason || 'مخالفة شروط الاستخدام',
            suspendedAt: new Date(),
            suspendedUntil: suspendedUntil,
            suspendedBy: req.user?._id || null,
            source: source
        };

        const currentHistory = user.suspension?.history || [];
        const totalSuspensions = (user.suspension?.totalSuspensions || 0) + 1;

        user.set('suspension', {
            isSuspended: true,
            suspendedAt: new Date(),
            suspendedUntil: suspendedUntil,
            reason: reason || 'مخالفة شروط الاستخدام',
            suspendedBy: req.user?._id || null,
            level: newLevel,
            totalSuspensions: totalSuspensions,
            history: [...currentHistory, historyEntry]
        });
        user.isActive = false;
        await user.save();
        invalidateUsers();

        // ⚠️ التعليق — حتى الدائم — يعلّق الحساب فقط ولا يحظر الجهاز.
        //    حظر الجهاز قرار منفصل بزرّه الصريح (POST /:id/ban-device).
        //    كان هنا استدعاءٌ يحظر الجهاز تلقائياً (f2197b2) بُني على قراءة
        //    معكوسة لشكوى المالك، وأُزيل في اليوم نفسه.
        // ✅ إشعار المستخدم
        if (notify) {
            const suspendTitle = '⚠️ تم تعليق حسابك';
            const suspendBody = `تم تعليق حسابك لمدة ${durationText}.\nالسبب: ${reason || 'مخالفة شروط الاستخدام'}`;

            await pushNotificationService.sendNotificationToUser(user._id, {
                title: suspendTitle,
                body: suspendBody
            }, { type: 'account_suspended', suspendedUntil, reason, level: newLevel });

            await Notification.create({
                title: suspendTitle,
                body: suspendBody,
                type: 'system',
                recipients: 'specific',
                targetUsers: [user._id],
                sender: req.user?._id || null,
                data: {
                    type: 'account_suspended',
                    suspendedUntil, reason,
                    level: newLevel,
                    userId: user._id.toString()
                },
                status: 'sent',
                sentAt: new Date()
            });
        }

        // Socket.IO
        if (global.io) {
            global.io.to(`user-${user._id}`).emit('account-suspended', {
                suspendedUntil, reason, duration: durationText, level: newLevel
            });
        }

        res.json({
            success: true,
            message: `تم تعليق ${user.name} لمدة ${durationText} (المستوى ${newLevel})`,
            data: {
                user: {
                    _id: user._id,
                    name: user.name,
                    suspension: user.suspension
                }
            }
        });
    } catch (error) {
        console.error('خطأ في تعليق المستخدم:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   POST /api/users/:id/escalate
// @desc    تصعيد تلقائي — يرفع مستوى العقوبة تلقائياً
// @access  Private/Admin
router.post("/:id/escalate", protect, adminOnly, async (req, res) => {
    try {
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ success: false, message: "المستخدم غير موجود" });

        const { reason = "تصعيد من لوحة التحكم" } = req.body;
        const currentLevel = user.suspension?.level || 0;
        const nextLevel = Math.min(currentLevel + 1, 5);

        // حساب المدة بناءً على المستوى
        const durations = { 1: 24, 2: 48, 3: 72, 4: 168, 5: null };
        const hours = durations[nextLevel];
        const suspendedUntil = hours ? new Date(Date.now() + hours * 60 * 60 * 1000) : null;

        user.isActive = nextLevel >= 3;
        if (nextLevel >= 3) user.isActive = false;
        user.set("suspension", {
            isSuspended: nextLevel >= 3,
            suspendedAt: nextLevel >= 3 ? new Date() : user.suspension?.suspendedAt,
            suspendedUntil,
            reason,
            level: nextLevel,
            totalSuspensions: (user.suspension?.totalSuspensions || 0) + (nextLevel >= 3 ? 1 : 0),
            history: [...(user.suspension?.history || []), { level: nextLevel, reason, suspendedAt: new Date(), source: "admin_escalate" }]
        });
        await user.save();


        const labels = { 1: "تحذير أول", 2: "تحذير أخير", 3: "تقييد 3 أيام", 4: "تعليق 7 أيام", 5: "حظر نهائي" };

        // إشعار push
        try {
            const pushNotificationService = require("../services/pushNotificationService");
            await pushNotificationService.sendNotificationToUser(user._id, {
                title: nextLevel <= 2 ? "⚠️ تحذير" : "🚫 إجراء على حسابك",
                body: labels[nextLevel] + ": " + reason
            }, { type: "account_warning" });
        } catch(e) {}

        // طرد عبر Socket لو معلّق
        if (nextLevel >= 3 && global.io) {
            global.io.to("user:" + user._id).emit("account-suspended", { suspendedUntil, reason, level: nextLevel });
        }

        res.json({ success: true, message: "تم التصعيد إلى المستوى " + nextLevel + ": " + labels[nextLevel], data: { level: nextLevel, label: labels[nextLevel] } });
    } catch (error) {
        console.error("Escalate error:", error);
        res.status(500).json({ success: false, message: "خطأ في الخادم" });
    }
});

// @route   POST /api/users/:id/ban-device
// @desc    حظر جهاز المستخدم — يمنع إنشاء حسابات جديدة من نفس الجهاز
// @access  Private/Admin
// ══════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════
// ⛔ القائمة السوداء (utils/blacklist.js): إيقاف الحساب + منع التسجيل بجهازه وهويته لمدة
// ══════════════════════════════════════════════════════════
router.get('/blacklist/list', protect, adminOnly, async (req, res) => {
    try {
        const BannedDevice = require('../models/BannedDevice');
        const { status = 'active', page = 1, limit = 50 } = req.query;
        const now = new Date();
        const filter = { blacklist: true };
        if (status === 'active') filter.isActive = true;
        else if (status === 'ended') filter.isActive = false;
        const lim = Math.min(Number(limit) || 50, 100);
        const skip = (Math.max(Number(page) || 1, 1) - 1) * lim;
        const [items, total, active, permanent] = await Promise.all([
            BannedDevice.find(filter).sort({ createdAt: -1 }).skip(skip).limit(lim)
                .select('originalUserId reasonDetails until isActive liftedAt createdAt adminId keychainToken vendorId identityHashes rejectedAttempts')
                .populate('originalUserId', 'name email profileImage').populate('adminId', 'name').lean(),
            BannedDevice.countDocuments(filter),
            BannedDevice.countDocuments({ blacklist: true, isActive: true }),
            BannedDevice.countDocuments({ blacklist: true, isActive: true, until: null })
        ]);
        res.json({
            success: true,
            data: {
                items: items.map((e) => ({
                    _id: e._id,
                    user: e.originalUserId || null,
                    reason: e.reasonDetails,
                    until: e.until,
                    isActive: e.isActive && (!e.until || e.until > now),
                    liftedAt: e.liftedAt,
                    createdAt: e.createdAt,
                    admin: e.adminId ? { _id: e.adminId._id, name: e.adminId.name } : null,
                    hasDevice: !!(e.keychainToken || e.vendorId),
                    identities: (e.identityHashes || []).length,
                    attempts: (e.rejectedAttempts || []).length,
                    lastAttempt: (e.rejectedAttempts || []).slice(-1)[0] || null
                })),
                total, page: Number(page) || 1, pages: Math.ceil(total / lim),
                stats: { active, permanent }
            }
        });
    } catch (error) {
        console.error('blacklist list error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

router.delete('/blacklist/:entryId', protect, adminOnly, async (req, res) => {
    try {
        const entry = await require('../utils/blacklist').liftBlacklist(req.params.entryId, { unsuspend: req.query.unsuspend !== '0' });
        if (!entry) return res.status(404).json({ success: false, message: 'السجلّ غير موجود' });
        invalidateUsers();
        res.json({ success: true, message: 'أُزيل من القائمة السوداء' });
    } catch (error) {
        console.error('blacklist lift error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

router.post('/:id/blacklist', protect, adminOnly, async (req, res) => {
    try {
        const { duration, reason } = req.body || {};
        const entry = await require('../utils/blacklist').addToBlacklist(req.params.id, { duration, reason, adminId: req.user._id });
        invalidateUsers();
        res.json({
            success: true,
            message: entry.until ? `أُضيف للقائمة السوداء حتى ${require('../utils/blacklist').formatUntilAr(entry.until)}` : 'أُضيف للقائمة السوداء نهائياً',
            data: { entryId: entry._id, until: entry.until, hasDevice: !entry.pendingFingerprint }
        });
    } catch (error) {
        if (error.status) return res.status(error.status).json({ success: false, message: error.message });
        console.error('blacklist add error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// حالة القائمة السوداء لمستخدم (لصفحة المستخدم)
router.get('/:id/blacklist', protect, adminOnly, async (req, res) => {
    try {
        const BannedDevice = require('../models/BannedDevice');
        const e = await BannedDevice.findOne({ blacklist: true, originalUserId: req.params.id, isActive: true })
            .select('until reasonDetails createdAt').lean();
        res.json({ success: true, data: e ? { _id: e._id, until: e.until, reason: e.reasonDetails, createdAt: e.createdAt } : null });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

router.post('/:id/ban-device', protect, adminOnly, async (req, res) => {
    try {
        const BannedDevice = require('../models/BannedDevice');
        const user = await User.findById(req.params.id).select('+deviceFingerprint +keychainToken +vendorId +deviceDetails');

        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        const { reason = 'manual', details = '' } = req.body;

        // ✅ لا يوجد fingerprint → نُنشئ سجل pending مرتبط بالمستخدم
        // عند تسجيل الدخول التالي، الـ login handler يربط الـ fingerprint تلقائيًا
        const hasFingerprint = !!(user.deviceFingerprint || user.keychainToken || user.vendorId);

        const matchConditions = [{ originalUserId: user._id }];
        if (user.deviceFingerprint) matchConditions.push({ deviceFingerprint: user.deviceFingerprint });
        if (user.keychainToken) matchConditions.push({ keychainToken: user.keychainToken });
        if (user.vendorId) matchConditions.push({ vendorId: user.vendorId });

        const setFields = {
            originalUserId: user._id,
            deviceInfo: user.deviceDetails || {},
            reason,
            reasonDetails: details,
            bannedBy: 'admin',
            adminId: req.user._id,
            isActive: true,
            pendingFingerprint: !hasFingerprint
        };
        if (user.deviceFingerprint) setFields.deviceFingerprint = user.deviceFingerprint;
        if (user.keychainToken) setFields.keychainToken = user.keychainToken;
        if (user.vendorId) setFields.vendorId = user.vendorId;

        const bannedDevice = await BannedDevice.findOneAndUpdate(
            { $or: matchConditions },
            { $set: setFields },
            { upsert: true, returnDocument: "after" }
        );

        // ✅ تعليق الحساب + طرد فوري عبر Socket
        user.isActive = false;
        user.set('suspension', {
            isSuspended: true,
            suspendedAt: new Date(),
            suspendedUntil: null, // دائم
            reason: details || 'حظر الجهاز',
            level: 5,
            totalSuspensions: (user.suspension?.totalSuspensions || 0) + 1,
            history: [
                ...(user.suspension?.history || []),
                { level: 5, reason: `حظر جهاز: ${details || reason}`, suspendedAt: new Date(), suspendedUntil: null, source: 'admin' }
            ]
        });
        await user.save();

        // ✅ طرد فوري — Socket event يطرده من التطبيق مباشرة
        if (global.io) {
            global.io.to(`user:${user._id}`).emit('account-suspended', {
                suspendedUntil: null,
                reason: 'تم حظر حسابك وجهازك بشكل نهائي',
                level: 5
            });
            // قطع الاتصال
            const sockets = await global.io.in(`user:${user._id}`).fetchSockets();
            sockets.forEach(s => s.disconnect(true));
        }

        // ✅ إشعار push
        try {
            const pushNotificationService = require('../services/pushNotificationService');
            await pushNotificationService.sendNotificationToUser(user._id, {
                title: '🚫 تم إيقاف حسابك نهائياً',
                body: 'تم إيقاف حسابك وحظر جهازك بشكل نهائي بسبب مخالفات لسياسة الاستخدام.'
            }, { type: 'account_suspended' });
        } catch(e) { console.error('Push error:', e.message); }

        invalidateUsers();

        res.json({
            success: true,
            message: hasFingerprint
                ? `تم حظر جهاز ${user.name} + إيقاف الحساب + طرد فوري`
                : `تم إيقاف الحساب + جهاز قيد الانتظار (سيُحظر عند تسجيل الدخول التالي)`,
            data: {
                bannedDevice: {
                    id: bannedDevice._id,
                    fingerprint: bannedDevice.deviceFingerprint
                        ? bannedDevice.deviceFingerprint.substring(0, 12) + '...'
                        : '(pending)',
                    reason: bannedDevice.reason,
                    pendingFingerprint: bannedDevice.pendingFingerprint
                }
            }
        });
    } catch (error) {
        console.error('Ban device error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   GET /api/users/banned-devices
// @desc    قائمة الأجهزة المحظورة
// @access  Private/Admin
// ══════════════════════════════════════════════════════════
router.get('/banned-devices/list', protect, adminOnly, async (req, res) => {
    try {
        const BannedDevice = require('../models/BannedDevice');
        const { search = '', page = 1, limit = 50, source = 'all' } = req.query;
        const skip = (Number(page) - 1) * Number(limit);

        // ✅ هذه الصفحة للأجهزة المحظورة صراحةً. السجلات التي تبعت تعليقاً
        //    دائماً (viaSuspension، ومنها backfill القديم بلا العلم) لها صفحتها:
        //    «الحسابات المحظورة دائماً». خلطُهما أغرق الصفحة بـ ١٣١٩ حساباً.
        const notViaSuspension = {
            viaSuspension: { $ne: true },
            reasonDetails: { $not: /^backfill:/ }
        };
        const viaSuspension = {
            $or: [{ viaSuspension: true }, { reasonDetails: /^backfill:/ }]
        };

        // ✅ بناء الفلتر مع البحث + مصدر الحظر
        let filter = { isActive: true, ...notViaSuspension };
        let userIds = null;

        // ✅ فلتر مصدر الحظر (manual/admin أو auto/spam_system)
        if (source === 'manual') {
            filter.bannedBy = 'admin';
        } else if (source === 'auto') {
            filter.bannedBy = { $in: ['auto', 'spam_system'] };
        }

        if (search && search.trim()) {
            const cleanSearch = search.trim().replace(/[^a-zA-Z0-9@.\-\s\u0600-\u06FF]/g, "");
            const searchRegex = new RegExp(cleanSearch, "i");
            // ابحث عن المستخدمين أولاً
            const matchedUsers = await User.find({
                $or: [
                    { name: searchRegex },
                    { email: searchRegex }
                ]
            }).select('_id').lean();
            userIds = matchedUsers.map(u => u._id);

            // فلتر: إما fingerprint يطابق أو user يطابق
            filter.$or = [
                { deviceFingerprint: searchRegex },
                { originalUserId: { $in: userIds } }
            ];
        }

        // ✅ إحصائيات (قبل pagination) — أجهزة صريحة فقط
        const now = new Date();
        const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        const base = { isActive: true, ...notViaSuspension };

        const [totalActive, today, thisWeek, thisMonth, manualCount, autoCount, totalCount, viaSuspensionCount] = await Promise.all([
            BannedDevice.countDocuments(base),
            BannedDevice.countDocuments({ ...base, createdAt: { $gte: dayAgo } }),
            BannedDevice.countDocuments({ ...base, createdAt: { $gte: weekAgo } }),
            BannedDevice.countDocuments({ ...base, createdAt: { $gte: monthAgo } }),
            BannedDevice.countDocuments({ ...base, bannedBy: 'admin' }),
            BannedDevice.countDocuments({ ...base, bannedBy: { $in: ['auto', 'spam_system'] } }),
            BannedDevice.countDocuments(filter),
            BannedDevice.countDocuments({ isActive: true, ...viaSuspension })
        ]);

        const devices = await BannedDevice.find(filter)
            .populate('originalUserId', 'name email profileImage halaId gender country city age createdAt lastLogin isPremium suspension bannedWords')
            .populate('adminId', 'name')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(Number(limit))
            .lean();

        // ✅ لكل جهاز: احسب كم حساب يطابق بصمته/keychain → اكتشف الضوضائية
        const enriched = await Promise.all(devices.map(async (d) => {
            const noise = await checkFpNoise({
                deviceFingerprint: d.deviceFingerprint,
                keychainToken: d.keychainToken
            });
            return {
                id: d._id,
                fingerprint: d.deviceFingerprint?.substring(0, 16) + '...',
                fullFingerprint: d.deviceFingerprint,
                user: d.originalUserId,
                deviceInfo: d.deviceInfo,
                reason: d.reason,
                reasonDetails: d.reasonDetails,
                bannedBy: d.bannedBy,
                pendingFingerprint: d.pendingFingerprint || false,
                admin: d.adminId,
                rejectedAttempts: d.rejectedAttempts?.length || 0,
                lastAttempt: d.rejectedAttempts?.slice(-1)[0],
                createdAt: d.createdAt,
                // ✅ تشخيص الضوضاء
                fingerprintMatchCount: noise.deviceFingerprint.count,
                keychainMatchCount: noise.keychainToken.count,
                noisyFingerprint: noise.deviceFingerprint.noisy,
                noisyKeychain: noise.keychainToken.noisy,
                isNoisyOnly: (noise.deviceFingerprint.noisy || !d.deviceFingerprint)
                    && (noise.keychainToken.noisy || !d.keychainToken)
                    && !d.vendorId
            };
        }));

        res.json({
            success: true,
            data: {
                total: totalCount,
                page: Number(page),
                totalPages: Math.ceil(totalCount / Number(limit)),
                noiseThreshold: NOISE_THRESHOLD,
                stats: {
                    totalActive,
                    today,
                    thisWeek,
                    thisMonth,
                    manualCount,
                    autoCount,
                    // سجلات تبعت تعليقاً دائماً — مخفية هنا، لها صفحتها
                    viaSuspensionCount
                },
                devices: enriched
            }
        });
    } catch (error) {
        console.error('banned-devices/list error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   GET /api/users/permanent-suspensions/list
// @desc    الحسابات المعلّقة دائماً + حالة حظر جهاز كلٍّ منها
// @access  Private/Admin
//
// ⚠️ صفحة مستقلة عن «الأجهزة المحظورة»: هناك يُدار الجهاز، هنا يُدار
//    الحساب. الخلط كان يُظهر ٦٠٪ من الموقوفين كـ«أجهزة» بعد الـ backfill.
// ══════════════════════════════════════════════════════════
router.get('/permanent-suspensions/list', protect, adminOnly, async (req, res) => {
    try {
        const BannedDevice = require('../models/BannedDevice');
        const { search = '', page = 1, limit = 50, device = 'all', source = 'all' } = req.query;

        const base = { 'suspension.isSuspended': true, 'suspension.suspendedUntil': null };

        // ⚠️ تغطية الجهاز تُقاس بالبصمة لا بمعرّف الحساب وحده: حين يتشارك
        //    حسابان جهازاً واحداً يملك السجلَ أولُهما، والثاني محظورٌ فعلاً
        //    (البصمة تطابق) لكن لا سجل يحمل معرّفه. القياس بالمعرّف وحده
        //    أظهر ٦٨١ «بلا حظر جهاز» بعد backfill لم يتخطّ أحداً.
        const [users, bans] = await Promise.all([
            User.find(base)
                .select('name email halaId profileImage gender country city age createdAt lastLogin isPremium suspension bannedWords +deviceFingerprint +keychainToken +vendorId')
                .populate('suspension.suspendedBy', 'name')
                .sort({ 'suspension.suspendedAt': -1 })
                .lean(),
            BannedDevice.find({ isActive: true })
                .select('originalUserId deviceFingerprint keychainToken vendorId pendingFingerprint bannedBy viaSuspension reasonDetails rejectedAttempts createdAt')
                .lean()
        ]);

        const byUser = new Map(), byFp = new Map(), byKt = new Map(), byVid = new Map();
        const put = (map, key, b) => {
            if (!key) return;
            const k = String(key);
            const cur = map.get(k);
            // السجل الفعلي يغلب المعلّق
            if (!cur || (cur.pendingFingerprint && !b.pendingFingerprint)) map.set(k, b);
        };
        for (const b of bans) {
            put(byUser, b.originalUserId, b);
            put(byFp, b.deviceFingerprint, b);
            put(byKt, b.keychainToken, b);
            put(byVid, b.vendorId, b);
        }

        const deviceOf = (u) => {
            const own = byUser.get(String(u._id));
            const shared = byFp.get(u.deviceFingerprint) || byKt.get(u.keychainToken) || byVid.get(u.vendorId);
            // سجل فعلي (غير معلّق) من أي طريق يغلب سجلاً معلّقاً باسمه
            const b = (own && !own.pendingFingerprint) ? own : (shared && !shared.pendingFingerprint) ? shared : (own || shared);
            if (!b) return { status: 'none' };
            return {
                status: b.pendingFingerprint ? 'pending' : 'banned',
                sharedRecord: !own || String(b.originalUserId) !== String(u._id),
                bannedBy: b.bannedBy,
                viaSuspension: b.viaSuspension === true || /^backfill:/.test(b.reasonDetails || ''),
                rejectedAttempts: b.rejectedAttempts?.length || 0,
                lastAttempt: b.rejectedAttempts?.slice(-1)[0] || null,
                bannedAt: b.createdAt
            };
        };

        const enriched = users.map(u => ({ u, device: deviceOf(u) }));

        const now = Date.now();
        const dayAgo = new Date(now - 24 * 60 * 60 * 1000);
        const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
        const stats = {
            total: enriched.length,
            today: enriched.filter(e => e.u.suspension?.suspendedAt >= dayAgo).length,
            thisWeek: enriched.filter(e => e.u.suspension?.suspendedAt >= weekAgo).length,
            byAdmin: enriched.filter(e => e.u.suspension?.suspendedBy).length,
            withoutDevice: enriched.filter(e => e.device.status === 'none').length,
            withDevice: enriched.filter(e => e.device.status === 'banned').length,
            pendingCount: enriched.filter(e => e.device.status === 'pending').length
        };
        stats.byAuto = stats.total - stats.byAdmin;

        let list = enriched;
        if (source === 'admin') list = list.filter(e => e.u.suspension?.suspendedBy);
        if (source === 'auto') list = list.filter(e => !e.u.suspension?.suspendedBy);
        if (device !== 'all') list = list.filter(e => e.device.status === device);
        if (search && search.trim()) {
            const clean = search.trim().replace(/[^a-zA-Z0-9@.\-\s\u0600-\u06FF]/g, '');
            const rx = new RegExp(clean, 'i');
            list = list.filter(e => rx.test(e.u.name || '') || rx.test(e.u.email || '') || rx.test(e.u.halaId || ''));
        }

        const totalCount = list.length;
        const skip = (Number(page) - 1) * Number(limit);
        const pageItems = list.slice(skip, skip + Number(limit));

        const accounts = pageItems.map(({ u, device }) => ({
            id: u._id,
            user: {
                _id: u._id, name: u.name, email: u.email, halaId: u.halaId,
                profileImage: u.profileImage, gender: u.gender, country: u.country,
                city: u.city, age: u.age, createdAt: u.createdAt, lastLogin: u.lastLogin,
                isPremium: u.isPremium, bannedWords: u.bannedWords
            },
            reason: u.suspension?.reason || null,
            suspendedAt: u.suspension?.suspendedAt || null,
            suspendedBy: u.suspension?.suspendedBy || null,   // null = تلقائي
            level: u.suspension?.level || 0,
            totalSuspensions: u.suspension?.totalSuspensions || 0,
            hasFingerprint: !!(u.deviceFingerprint || u.keychainToken || u.vendorId),
            device
        }));

        res.json({
            success: true,
            data: {
                total: totalCount,
                page: Number(page),
                totalPages: Math.max(1, Math.ceil(totalCount / Number(limit))),
                stats,
                accounts
            }
        });
    } catch (error) {
        console.error('permanent-suspensions/list error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   POST /api/users/banned-devices/unban-bulk
// @desc    فك حظر جماعي حسب المصدر (auto فقط أو الكل)
// @access  Private/Admin
// ══════════════════════════════════════════════════════════
router.post('/banned-devices/unban-bulk', protect, adminOnly, async (req, res) => {
    try {
        const BannedDevice = require('../models/BannedDevice');
        const { source = 'auto' } = req.body;

        if (!['auto', 'all'].includes(source)) {
            return res.status(400).json({
                success: false,
                message: 'المصدر غير صالح — auto أو all فقط'
            });
        }

        const filter = { isActive: true };
        if (source === 'auto') {
            filter.bannedBy = { $in: ['auto', 'spam_system'] };
        }

        // قائمة المستخدمين المتأثرين قبل التعطيل (لإرسال إشعارات + فك تعليق)
        const affectedDevices = await BannedDevice.find(filter)
            .select('originalUserId')
            .lean();
        const affectedUserIds = [...new Set(
            affectedDevices.map(d => d.originalUserId).filter(Boolean).map(String)
        )];

        // تعطيل سجلات BannedDevice
        const result = await BannedDevice.updateMany(filter, { $set: { isActive: false } });

        // فك تعليق المستخدمين المتأثرين
        let unsuspended = 0;
        if (affectedUserIds.length > 0) {
            const userResult = await User.updateMany(
                {
                    _id: { $in: affectedUserIds },
                    'suspension.isSuspended': true
                },
                {
                    $set: {
                        isActive: true,
                        'suspension.isSuspended': false,
                        'suspension.suspendedUntil': null,
                        'suspension.reason': null
                    }
                }
            );
            unsuspended = userResult.modifiedCount;
            invalidateUsers();

            // Socket events لكل المستخدمين المتأثرين
            if (global.io) {
                affectedUserIds.forEach(uid => {
                    global.io.to(`user:${uid}`).emit('account-unsuspended');
                });
            }

            // إشعارات push (best-effort)
            try {
                const pushNotificationService = require('../services/pushNotificationService');
                affectedUserIds.forEach(uid => {
                    pushNotificationService.sendNotificationToUser(uid, {
                        title: 'تم فك الحظر',
                        body: 'تم فك حظر حسابك وجهازك. مرحباً بعودتك!'
                    }, { type: 'account_unsuspended' }).catch(() => {});
                });
            } catch (e) { /* fail-silent */ }
        }

        res.json({
            success: true,
            message: source === 'auto'
                ? `تم فك حظر ${result.modifiedCount} جهاز تلقائي + ${unsuspended} حساب`
                : `تم فك حظر ${result.modifiedCount} جهاز + ${unsuspended} حساب`,
            data: {
                unbannedDevices: result.modifiedCount,
                unsuspendedUsers: unsuspended,
                source
            }
        });
    } catch (error) {
        console.error('Bulk unban error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   POST /api/users/banned-devices/unban-noisy
// @desc    فك حظر كل الأجهزة ذات البصمة الضوضائية (collision-only)
// @access  Private/Admin
// المعيار: deviceFingerprint و keychainToken كلاهما ضوضائي (أو null)،
// ولا يوجد vendorId — أي لا توجد إشارة فريدة موثوقة.
// ══════════════════════════════════════════════════════════
router.post('/banned-devices/unban-noisy', protect, adminOnly, async (req, res) => {
    try {
        const BannedDevice = require('../models/BannedDevice');
        const { dryRun = false } = req.body;

        const all = await BannedDevice.find({ isActive: true })
            .select('_id deviceFingerprint keychainToken vendorId originalUserId')
            .lean();

        // فحص كل جهاز: هل كل إشاراته ضوضائية؟
        const noisyOnlyIds = [];
        const noisyOnlyUserIds = [];
        for (const d of all) {
            if (d.vendorId) continue; // vendorId إشارة فريدة → نتركها
            const noise = await checkFpNoise({
                deviceFingerprint: d.deviceFingerprint,
                keychainToken: d.keychainToken
            });
            const fpNoisyOrEmpty = !d.deviceFingerprint || noise.deviceFingerprint.noisy;
            const keyNoisyOrEmpty = !d.keychainToken || noise.keychainToken.noisy;
            if (fpNoisyOrEmpty && keyNoisyOrEmpty
                && (d.deviceFingerprint || d.keychainToken)) {
                noisyOnlyIds.push(d._id);
                if (d.originalUserId) noisyOnlyUserIds.push(String(d.originalUserId));
            }
        }

        if (dryRun) {
            return res.json({
                success: true,
                data: {
                    wouldUnbanDevices: noisyOnlyIds.length,
                    wouldUnsuspendUsers: [...new Set(noisyOnlyUserIds)].length,
                    threshold: NOISE_THRESHOLD,
                    dryRun: true
                }
            });
        }

        if (noisyOnlyIds.length === 0) {
            return res.json({
                success: true,
                message: 'لا توجد أجهزة ضوضائية لفك حظرها',
                data: { unbannedDevices: 0, unsuspendedUsers: 0 }
            });
        }

        const result = await BannedDevice.updateMany(
            { _id: { $in: noisyOnlyIds } },
            { $set: { isActive: false } }
        );

        // فك تعليق الحسابات المتأثرة (لو suspended بسبب الحظر)
        const uniqueUserIds = [...new Set(noisyOnlyUserIds)];
        let unsuspended = 0;
        if (uniqueUserIds.length > 0) {
            const userResult = await User.updateMany(
                { _id: { $in: uniqueUserIds }, 'suspension.isSuspended': true },
                {
                    $set: {
                        isActive: true,
                        'suspension.isSuspended': false,
                        'suspension.suspendedUntil': null,
                        'suspension.reason': null
                    }
                }
            );
            unsuspended = userResult.modifiedCount;
            invalidateUsers();

            if (global.io) {
                uniqueUserIds.forEach(uid => {
                    global.io.to(`user:${uid}`).emit('account-unsuspended');
                });
            }
        }

        res.json({
            success: true,
            message: `تم فك حظر ${result.modifiedCount} جهاز ضوضائي + ${unsuspended} حساب`,
            data: {
                unbannedDevices: result.modifiedCount,
                unsuspendedUsers: unsuspended,
                threshold: NOISE_THRESHOLD
            }
        });
    } catch (error) {
        console.error('Unban-noisy error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   DELETE /api/users/:id/unban-device
// @desc    فك حظر جهاز المستخدم
// @access  Private/Admin
// ══════════════════════════════════════════════════════════
router.delete('/:id/unban-device', protect, adminOnly, async (req, res) => {
    try {
        const BannedDevice = require('../models/BannedDevice');
        const user = await User.findById(req.params.id).select('+deviceFingerprint +keychainToken');

        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        const result = await BannedDevice.updateMany(
            {
                $or: [
                    { originalUserId: user._id },
                    ...(user.deviceFingerprint ? [{ deviceFingerprint: user.deviceFingerprint }] : []),
                    ...(user.keychainToken ? [{ keychainToken: user.keychainToken }] : [])
                ]
            },
            { $set: { isActive: false } }
        );

        // ✅ فك تعليق الحساب أيضاً
        user.isActive = true;
        user.set('suspension.isSuspended', false);
        user.set('suspension.suspendedUntil', null);
        user.set('suspension.reason', null);
        await user.save();
        invalidateUsers();

        // ✅ Socket event — التطبيق يمسح شاشة الحظر فوراً
        if (global.io) {
            global.io.to(`user:${user._id}`).emit('account-unsuspended');
        }

        // ✅ إشعار push
        try {
            const pushNotificationService = require('../services/pushNotificationService');
            await pushNotificationService.sendNotificationToUser(user._id, {
                title: '✅ تم فك الحظر',
                body: 'تم فك حظر حسابك وجهازك. يمكنك الآن استخدام التطبيق بشكل طبيعي. مرحباً بعودتك!'
            }, { type: 'account_unsuspended' });
        } catch(e) { console.error('Push error:', e.message); }

        res.json({
            success: true,
            message: `تم فك حظر جهاز ${user.name} + فك تعليق الحساب`,
            data: { unbannedCount: result.modifiedCount }
        });
    } catch (error) {
        console.error('Unban device error:', error);
        res.status(500).json({ success: false, message: 'خطأ في الخادم' });
    }
});

// ──────────────────────────────────────────────────────────
// @route   GET /api/users/:id/reports-count
// @desc    عدد البلاغات ضد مستخدم (من مستخدمين مختلفين)
// @access  Private/Admin
//
// Response:
//   uniqueReporters:      عدد المبلّغين الفريدين (pending/reviewing)
//   totalReports:         إجمالي البلاغات ضد هذا المستخدم
//   pendingReports:       البلاغات المعلّقة
//   autoSuspendThreshold: الحد المطلوب للتعليق التلقائي (5)
// ──────────────────────────────────────────────────────────
router.get('/:id/reports-count', protect, adminOnly, async (req, res) => {
    try {
        const userId = req.params.id;

        // عدد البلاغات من مستخدمين مختلفين (pending + reviewing)
        const uniqueReporters = await Report.distinct('reportedBy', {
            reportedUser: userId,
            status: { $in: ['pending', 'reviewing'] }
        });

        // ✅ إجمالي البلاغات الفعلية (استثناء cancelled لأن الأدمن صفّرها)
        const totalReports = await Report.countDocuments({
            reportedUser: userId,
            status: { $nin: ['cancelled'] }
        });

        // البلاغات المعلّقة
        const pendingReports = await Report.countDocuments({
            reportedUser: userId,
            status: { $in: ['pending', 'reviewing'] }
        });

        res.json({
            success: true,
            data: {
                uniqueReporters: uniqueReporters.length,
                totalReports,
                pendingReports,
                autoSuspendThreshold: 5
            }
        });
    } catch (error) {
        console.error('خطأ في جلب عدد البلاغات:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/name-action
// @desc    إجراءات على اسم المستخدم (تعليق/حظر/إعادة)
// @access  Private/Admin
router.put('/:id/name-action', protect, adminOnly, async (req, res) => {
    try {
        const { action, reason, newName, notify = true } = req.body;
        // action: 'suspend' (يظهر نجوم), 'ban' (يظهر "اسم مخالف"), 'restore' (إعادة الأصلي), 'change' (تغيير)

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        const originalName = user.nameStatus?.originalName || user.name;
        const previousName = user.name; // للسجل التفصيلي
        let displayName = user.name;
        let statusMessage = '';

        switch (action) {
            case 'suspend':
                // تعليق الاسم — يظهر نجوم
                displayName = '***';
                user.set('nameStatus', {
                    status: 'suspended',
                    originalName: originalName,
                    reason: reason || 'اسم غير لائق',
                    changedBy: req.user._id,
                    changedAt: new Date()
                });
                user.name = displayName;
                statusMessage = `تم تعليق اسم ${originalName} → يظهر ***`;
                break;

            case 'ban':
                // حظر الاسم — يظهر "اسم مخالف"
                displayName = 'اسم مخالف';
                user.set('nameStatus', {
                    status: 'banned',
                    originalName: originalName,
                    reason: reason || 'اسم مخالف',
                    changedBy: req.user._id,
                    changedAt: new Date()
                });
                user.name = displayName;
                statusMessage = `تم حظر اسم ${originalName} → يظهر "اسم مخالف"`;
                break;

            case 'restore':
                // إعادة الاسم الأصلي
                if (!user.nameStatus?.originalName) {
                    return res.status(400).json({ success: false, message: 'لا يوجد اسم أصلي محفوظ' });
                }
                user.name = user.nameStatus.originalName;
                user.set('nameStatus', {
                    status: 'normal',
                    originalName: null,
                    reason: null,
                    changedBy: req.user._id,
                    changedAt: new Date()
                });
                statusMessage = `تم إعادة الاسم الأصلي: ${user.name}`;
                break;

            case 'change':
                // تغيير الاسم يدوياً
                if (!newName || newName.trim().length < 2) {
                    return res.status(400).json({ success: false, message: 'الاسم الجديد مطلوب (حرفين على الأقل)' });
                }
                user.set('nameStatus', {
                    status: 'normal',
                    originalName: originalName,
                    reason: reason || 'تغيير من الإدارة',
                    changedBy: req.user._id,
                    changedAt: new Date()
                });
                user.name = newName.trim();
                statusMessage = `تم تغيير الاسم من ${originalName} إلى ${newName}`;
                break;

            default:
                return res.status(400).json({
                    success: false,
                    message: 'الإجراء غير صحيح. استخدم: suspend, ban, restore, أو change'
                });
        }

        // ✅ إضافة مخالفة تلقائية عند تعليق/حظر الاسم
        if (action === 'suspend' || action === 'ban') {
            const currentV = user.bannedWords?.violations || 0;
            user.set('bannedWords.violations', currentV + 1);
            user.set('bannedWords.lastViolationDate', new Date());
        }

        // ✅ تسجيل في الـ audit log (nameHistory) — لو تغيّر الاسم فعلاً
        if (user.name !== previousName) {
            if (!user.nameHistory) user.nameHistory = [];
            user.nameHistory.push({
                from: previousName || '',
                to: user.name,
                changedAt: new Date(),
                source: 'admin',
                changedBy: req.user._id,
                reason: reason || `Admin action: ${action}`
            });
            if (user.nameHistory.length > 50) {
                user.nameHistory = user.nameHistory.slice(-50);
            }
        }

        await user.save();
        invalidateUsers();

        // ✅ Socket event — التطبيق يُحدّث اسم المستخدم فوراً
        if (global.io) {
            global.io.to(`user:${user._id}`).emit('profile-updated', {
                userId: user._id.toString(),
                name: user.name,
                nameStatus: user.nameStatus,
                action
            });
        }

        // ✅ تسجيل Violation (سجل موحّد) عند تعليق/حظر الاسم
        if (action === 'suspend' || action === 'ban') {
            try {
                const Violation = require('../models/Violation');
                await Violation.create({
                    user: user._id,
                    type: 'name',
                    reason: reason || (action === 'ban' ? 'اسم مخالف' : 'اسم غير لائق'),
                    action: 'name_reset',
                    source: 'admin',
                    admin: req.user._id,
                    evidence: {
                        kind: 'name',
                        text: originalName // الاسم الأصلي كـ دليل
                    }
                });
            } catch (e) { console.error('violation (name) error:', e.message); }
        }

        // ✅ إشعار المستخدم (push + داخل التطبيق)
        if (notify) {
            const vCount = user.bannedWords?.violations || 0;
            let notifTitle, notifBody;
            switch (action) {
                case 'suspend':
                    notifTitle = '⚠️ تم تعليق الاسم تلقائياً';
                    notifBody = `اكتشف نظام الحماية اسماً مخالفاً لسياسة الاستخدام. تمّ تعليق الاسم تلقائياً (مخالفة ${vCount}). يُرجى تغيير الاسم من الإعدادات.`;
                    break;
                case 'ban':
                    notifTitle = '🚫 تم حظر الاسم تلقائياً';
                    notifBody = `رصد نظام الحماية اسماً مخالفاً لسياسة الاستخدام. مخالفة ${vCount} — يجب تغيير الاسم فوراً من الإعدادات لتجنّب إيقاف الحساب تلقائياً.`;
                    break;
                case 'restore':
                    notifTitle = '✅ تم إعادة الاسم الأصلي';
                    notifBody = 'تمّ إعادة الاسم الأصلي بنجاح. شكراً لالتزامك بسياسة الاستخدام.';
                    break;
                case 'change':
                    notifTitle = '📝 تم تحديث اسمك';
                    notifBody = `قامت الإدارة بتحديث اسمك إلى "${newName}". يمكنك تعديله من الإعدادات في أي وقت.`;
                    break;
            }

            // Push notification
            await pushNotificationService.sendNotificationToUser(user._id, {
                title: notifTitle,
                body: notifBody
            }, { type: 'name_action', action, reason });

            // ✅ إشعار داخلي في التطبيق
            await Notification.create({
                title: notifTitle,
                body: notifBody,
                type: 'system',
                recipients: 'specific',
                targetUsers: [user._id],
                sender: req.user._id,
                data: { type: 'name_action', action, reason, userId: user._id.toString() },
                status: 'sent',
                sentAt: new Date()
            });
        }

        res.json({
            success: true,
            message: statusMessage,
            data: {
                _id: user._id,
                name: user.name,
                nameStatus: user.nameStatus
            }
        });
    } catch (error) {
        console.error('خطأ في إجراء الاسم:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   DELETE /api/users/:id/photo
// @desc    حذف صورة مستخدم + إشعاره
// @access  Private/Admin
router.delete('/:id/photo', protect, adminOnly, async (req, res) => {
    try {
        const { photoIndex, reason, notify = true } = req.body;
        // photoIndex: رقم الصورة في مصفوفة photos (0 = الأولى) أو 'profile' للصورة الرئيسية

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        let removedUrl = '';
        // ✅ بدل الحذف النهائي: ننقل لمجلد /uploads/violations/<userId>/ كـ دليل
        const { movePhotoToViolations } = require('../utils/violationEvidence');
        let evidenceResult = { moved: false, publicUrl: null, originalPath: null };

        if (photoIndex === 'profile' || photoIndex === undefined) {
            // حذف الصورة الرئيسية
            removedUrl = user.profileImage || '';
            if (removedUrl) {
                evidenceResult = await movePhotoToViolations(user._id, removedUrl);
                // ✅ يظهر في سجل الصور أيضاً — الملف عند مجلد المخالفات
                const { archivePhoto } = require('../utils/photoHistory');
                archivePhoto(user, removedUrl, {
                    reason: 'admin_removed',
                    by: req.user._id,
                    alreadyArchivedPath: evidenceResult.publicUrl
                });
            }

            user.profileImage = null;
            user.markModified('profileImage');
        } else {
            // حذف صورة من المصفوفة
            const idx = parseInt(photoIndex);
            if (isNaN(idx) || idx < 0 || idx >= (user.photos?.length || 0)) {
                return res.status(400).json({ success: false, message: 'رقم الصورة غير صحيح' });
            }

            const photo = user.photos[idx];
            removedUrl = photo.original || '';

            // ننقل original كـ دليل + نحذف medium/thumbnail فقط
            if (photo.original) {
                evidenceResult = await movePhotoToViolations(user._id, photo.original);
            }
            // الأحجام الأصغر (medium/thumbnail) يمكن حذفها لأن original محفوظ كـ دليل
            const fs = require('fs');
            const path = require('path');
            ['medium', 'thumbnail'].forEach(size => {
                if (photo[size]) {
                    const filePath = path.join(__dirname, '..', photo[size]);
                    if (fs.existsSync(filePath)) {
                        try { fs.unlinkSync(filePath); } catch(e) { /* ignore */ }
                    }
                }
            });

            user.photos.splice(idx, 1);
        }

        // تسجيل عملية الحذف (التوافق مع الـ API القديم)
        if (!user.photoRemovals) user.photoRemovals = [];
        user.photoRemovals.push({
            photoUrl: removedUrl,
            reason: reason || 'صورة مخالفة',
            removedBy: req.user._id,
            removedAt: new Date()
        });

        // ✅ إضافة مخالفة تلقائية عند حذف صورة
        const currentV = user.bannedWords?.violations || 0;
        user.set('bannedWords.violations', currentV + 1);
        user.set('bannedWords.lastViolationDate', new Date());

        await user.save();
        invalidateUsers();

        // ✅ تسجيل في Violation (سجل المخالفات الموحّد) مع دليل
        // الصورة نُقلت أصلاً لمجلد /uploads/violations/ أعلاه، لذا نمرر النتائج مباشرة
        try {
            const Violation = require('../models/Violation');
            await Violation.create({
                user: user._id,
                type: 'photo',
                reason: reason || 'صورة مخالفة',
                action: 'photo_removed',
                source: 'admin',
                admin: req.user._id,
                evidence: {
                    kind: 'photo',
                    photoPath: evidenceResult.publicUrl || null,
                    originalPhotoPath: evidenceResult.originalPath || removedUrl || null,
                    metadata: { moved: evidenceResult.moved }
                }
            });
        } catch (e) { console.error('record violation (photo) error:', e.message); }

        // ✅ إشعار المستخدم (push + داخل التطبيق)
        if (notify) {
            const vCount = user.bannedWords?.violations || 0;
            const notifTitle = '⚠️ تم حذف الصورة تلقائياً';
            const notifBody = `اكتشف نظام الحماية صورة مخالفة لسياسة الاستخدام، وتمّت إزالتها تلقائياً. مخالفة ${vCount} — يُرجى رفع صورة مناسبة لتجنّب إيقاف الحساب.`;

            // Push notification
            await pushNotificationService.sendNotificationToUser(user._id, {
                title: notifTitle,
                body: notifBody
            }, { type: 'photo_removed', reason });

            // ✅ إشعار داخلي في التطبيق (يظهر في صفحة الإشعارات)
            await Notification.create({
                title: notifTitle,
                body: notifBody,
                type: 'system',
                recipients: 'specific',
                targetUsers: [user._id],
                sender: req.user._id,
                data: { type: 'photo_removed', reason, userId: user._id.toString() },
                status: 'sent',
                sentAt: new Date()
            });
        }

        res.json({
            success: true,
            message: `تم حذف صورة ${user.name} وإشعاره`,
            data: {
                _id: user._id,
                name: user.name,
                removedUrl,
                photoRemovals: user.photoRemovals
            }
        });
    } catch (error) {
        console.error('خطأ في حذف صورة المستخدم:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/profile-image
// @desc    استبدال/تعيين الصورة الشخصية لمستخدم من لوحة التحكم + إشعاره
// @access  Private/Admin
router.put('/:id/profile-image', protect, adminOnly, upload.single('profileImage'), async (req, res) => {
    const fs = require('fs');
    const path = require('path');
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'لم يتم إرفاق صورة' });
        }

        const { reason, notify = 'true' } = req.body;
        const shouldNotify = notify === true || notify === 'true';

        const user = await User.findById(req.params.id);
        if (!user) {
            if (req.file && fs.existsSync(req.file.path)) {
                try { fs.unlinkSync(req.file.path); } catch (e) { /* ignore */ }
            }
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // معالجة الصورة بأحجام متعددة (thumbnail / medium / original)
        const processed = await processImage(req.file.path, { prefix: 'profile' });

        // ✅ القديمة تُؤرشف لا تُحذف (سجل الصور الشخصية)
        if (user.profileImage) {
            const { archivePhoto } = require('../utils/photoHistory');
            archivePhoto(user, user.profileImage, { reason: 'admin_removed', by: req.user._id });
        }

        // إزالة الصورة الرئيسية من photos[] (order:0) لمنع التكرار — تطابق نمط auth
        if (user.photos && user.photos.length > 0) {
            user.photos = user.photos.filter(p => p.order !== 0);
        }

        user.profileImage = processed.original;
        user.markModified('profileImage');
        user.lastPhotoChange = new Date();

        await user.save();
        invalidateUsers();

        const baseUrl = process.env.BASE_URL || 'https://matchhala.chathala.com';
        const fullUrl = processed.original.startsWith('http')
            ? processed.original
            : `${baseUrl}${processed.original.startsWith('/') ? '' : '/'}${processed.original}`;

        // ✅ Socket event — التطبيق يُحدّث الصورة فوراً
        if (global.io) {
            global.io.to(`user:${user._id}`).emit('profile-updated', {
                userId: user._id.toString(),
                profileImage: fullUrl,
                action: 'photo_changed'
            });
        }

        // ✅ إشعار المستخدم (push + داخل التطبيق)
        if (shouldNotify) {
            const notifTitle = '🖼️ تم تحديث صورتك الشخصية';
            const notifBody = reason && reason.trim()
                ? `قامت الإدارة بتحديث صورتك الشخصية. ${reason.trim()}`
                : 'قامت الإدارة بتحديث صورتك الشخصية. يمكنك تغييرها من الإعدادات في أي وقت.';

            try {
                await pushNotificationService.sendNotificationToUser(user._id, {
                    title: notifTitle,
                    body: notifBody
                }, { type: 'photo_changed', reason: reason || '' }, false);  // محفوظ أدناه بنوع system

                await Notification.create({
                    title: notifTitle,
                    body: notifBody,
                    type: 'system',
                    recipients: 'specific',
                    targetUsers: [user._id],
                    sender: req.user._id,
                    data: { type: 'photo_changed', reason: reason || '', userId: user._id.toString() },
                    status: 'sent',
                    sentAt: new Date()
                });
            } catch (e) { console.error('notify (photo_changed) error:', e.message); }
        }

        res.json({
            success: true,
            message: `تم تحديث صورة ${user.name}${shouldNotify ? ' وإشعاره' : ''}`,
            data: {
                _id: user._id,
                profileImage: fullUrl
            }
        });
    } catch (error) {
        if (req.file && fs.existsSync(req.file.path)) {
            try { fs.unlinkSync(req.file.path); } catch (e) { /* ignore */ }
        }
        console.error('خطأ في تحديث صورة المستخدم:', error);
        res.status(500).json({ success: false, message: error.message || 'خطأ في السيرفر' });
    }
});

// @route   POST /api/users/:id/reset-change-limits
// @desc    منح استثناء لمستخدم — تصفير الحد الشهري لتغيير الاسم و/أو cooldown الصورة + إشعاره
// @access  Private/Admin
router.post('/:id/reset-change-limits', protect, adminOnly, async (req, res) => {
    try {
        const { notify = true, targets } = req.body;
        // targets: مصفوفة اختيارية ['name','photo'] — الافتراضي: الاثنان معاً
        const validTargets = Array.isArray(targets) && targets.length > 0 ? targets : ['name', 'photo'];
        const doName = validTargets.includes('name');
        const doPhoto = validTargets.includes('photo');

        if (!doName && !doPhoto) {
            return res.status(400).json({ success: false, message: 'حدّد نوع الحد المراد تصفيره (name/photo)' });
        }

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        const done = [];
        if (doName) {
            user.nameChangeHistory = [];
            user.lastNameChange = null;
            user.markModified('nameChangeHistory');
            done.push('name');
        }
        if (doPhoto) {
            user.lastPhotoChange = null;
            done.push('photo');
        }

        await user.save();
        invalidateUsers();

        // ✅ Socket event — التطبيق يعرف أن القيد رُفع
        if (global.io) {
            global.io.to(`user:${user._id}`).emit('limits-reset', {
                userId: user._id.toString(),
                targets: done
            });
        }

        // ✅ إشعار المستخدم (push + داخل التطبيق)
        const shouldNotify = notify === true || notify === 'true';
        if (shouldNotify) {
            let subject;
            if (doName && doPhoto) subject = 'اسمك وصورتك الشخصية';
            else if (doName) subject = 'اسمك';
            else subject = 'صورتك الشخصية';

            const notifTitle = '✅ يمكنك التعديل الآن';
            const notifBody = `منحتك الإدارة إمكانية تغيير ${subject} من جديد. يمكنك التعديل الآن من الإعدادات.`;

            try {
                await pushNotificationService.sendNotificationToUser(user._id, {
                    title: notifTitle,
                    body: notifBody
                }, { type: 'limits_reset', targets: done.join(',') }, false);  // محفوظ أدناه بنوع system

                await Notification.create({
                    title: notifTitle,
                    body: notifBody,
                    type: 'system',
                    recipients: 'specific',
                    targetUsers: [user._id],
                    sender: req.user._id,
                    data: { type: 'limits_reset', targets: done.join(','), userId: user._id.toString() },
                    status: 'sent',
                    sentAt: new Date()
                });
            } catch (e) { console.error('notify (limits_reset) error:', e.message); }
        }

        const label = doName && doPhoto ? 'حد الاسم والصورة' : doName ? 'حد تغيير الاسم' : 'قيد تغيير الصورة';
        res.json({
            success: true,
            message: `تم تصفير ${label}${shouldNotify ? ' وإشعار المستخدم' : ''}`,
            data: {
                _id: user._id,
                nameChangeHistory: user.nameChangeHistory,
                lastNameChange: user.lastNameChange,
                lastPhotoChange: user.lastPhotoChange
            }
        });
    } catch (error) {
        console.error('خطأ في تصفير حدود التغيير:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   POST /api/users/search
// @desc    بحث عن مستخدم بالبريد أو الاسم أو المعرف
// @access  Private/Admin
// @route   GET /api/users/search
// @desc    بحث سريع عن المستخدمين (للبحث العام)
// @access  Private/Admin
router.get('/search', protect, adminOnly, async (req, res) => {
    try {
        const { q } = req.query;

        if (!q || q.trim().length < 2) {
            return res.status(400).json({ success: false, message: 'أدخل كلمة بحث (حرفين على الأقل)' });
        }

        const query = q.trim();
        const cacheKey = `user_search_${query.toLowerCase()}`;
        const cached = get(cacheKey);
        if (cached) return res.json(cached);

        const users = await User.find({
            $or: [
                { name: { $regex: query, $options: 'i' } },
                { email: { $regex: query, $options: 'i' } },
                { halaId: { $regex: query, $options: 'i' } }
            ]
        })
        .select('name email profileImage halaId isOnline isActive isPremium verification.isVerified')
        .limit(20)
        .lean();

        const responseData = {
            success: true,
            count: users.length,
            data: { users }
        };

        set(cacheKey, responseData, 30);
        res.json(responseData);
    } catch (error) {
        console.error('خطأ في البحث:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.post('/search', protect, adminOnly, async (req, res) => {
    try {
        const { query, type = 'auto' } = req.body;

        if (!query || query.trim().length < 2) {
            return res.status(400).json({ success: false, message: 'أدخل كلمة بحث (حرفين على الأقل)' });
        }

        let users = [];
        const q = query.trim();

        if (type === 'id' || (type === 'auto' && q.match(/^[0-9a-fA-F]{24}$/))) {
            // بحث بالمعرف
            const user = await User.findById(q).select('-password');
            if (user) users = [user];
        } else if (type === 'email' || (type === 'auto' && q.includes('@'))) {
            // بحث بالبريد
            users = await User.find({
                email: { $regex: new RegExp(q, 'i') }
            }).select('-password').limit(10);
        } else {
            // بحث بالاسم
            users = await User.find({
                name: { $regex: new RegExp(q, 'i') }
            }).select('-password').limit(20);
        }

        res.json({
            success: true,
            count: users.length,
            data: { users }
        });
    } catch (error) {
        console.error('خطأ في البحث:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/restrict
// @desc    منع مستخدم من تغيير الصورة/الاسم لفترة
// @access  Private/Admin
router.put('/:id/restrict', protect, adminOnly, async (req, res) => {
    try {
        const { type, duration, reason } = req.body;
        // type: 'photo' | 'name' | 'messaging_new' | 'messaging_all'
        // duration: '7d' | '30d' | '90d' | 'permanent'

        const user = await User.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        const durationMap = { '24h': 1, '48h': 2, '7d': 7, '30d': 30, '90d': 90 };
        const days = durationMap[duration];
        const until = days ? new Date(Date.now() + days * 24 * 60 * 60 * 1000) : null;

        const durationTextAr = duration === '24h' ? '24 ساعة'
            : duration === '48h' ? '48 ساعة'
            : duration === '7d' ? '7 أيام'
            : duration === '30d' ? '30 يوم'
            : duration === '90d' ? '90 يوم'
            : 'دائم';

        let typeAr;
        if (type === 'photo') {
            user.restrictions = user.restrictions || {};
            user.restrictions.photoBlocked = true;
            user.restrictions.photoBlockedUntil = until;
            user.restrictions.photoBlockedReason = reason || 'صورة مخالفة';
            typeAr = 'تغيير الصورة';
        } else if (type === 'name') {
            user.restrictions = user.restrictions || {};
            user.restrictions.nameBlocked = true;
            user.restrictions.nameBlockedUntil = until;
            user.restrictions.nameBlockedReason = reason || 'اسم مخالف';
            typeAr = 'تغيير الاسم';
        } else if (type === 'bio') {
            // ✅ حظر تعديل النبذة من الأدمن
            user.restrictions = user.restrictions || {};
            user.restrictions.bioBlocked = true;
            user.restrictions.bioBlockedUntil = until;
            user.restrictions.bioBlockedReason = reason || 'نبذة مخالفة';
            typeAr = 'تعديل النبذة';
        } else if (type === 'messaging_new' || type === 'messaging_all') {
            user.restrictions = user.restrictions || {};
            user.restrictions.messagingRestricted = true;
            user.restrictions.messagingRestrictedUntil = until;
            user.restrictions.messagingRestrictedLevel = type === 'messaging_new' ? 'new_only' : 'all';
            user.restrictions.restrictionReason = reason || 'مخالفة سياسة المراسلة';
            typeAr = type === 'messaging_new' ? 'بدء محادثات جديدة' : 'المراسلة بشكل كامل';
        } else {
            return res.status(400).json({ success: false, message: 'نوع القيد غير صحيح' });
        }

        // تسجيل كمخالفة (للصور والأسماء فقط — المراسلة نتركها في restrictions)
        if (type === 'photo' || type === 'name') {
            if (!user.photoRemovals) user.photoRemovals = [];
            user.photoRemovals.push({
                reason: `قيد ${typeAr}: ${reason || 'مخالفة'} (${durationTextAr})`,
                removedBy: req.user._id,
                removedAt: new Date()
            });
        }

        await user.save();

        // إشعار المستخدم
        const notifTitle = `⛔ تم منعك من ${typeAr}`;
        const notifBody = `تم منعك من ${typeAr} لمدة ${durationTextAr}.\nالسبب: ${reason || 'مخالفة سياسة الاستخدام'}`;

        const pushNotificationService = require('../services/pushNotificationService');
        await pushNotificationService.sendNotificationToUser(user._id, {
            title: notifTitle, body: notifBody
        }, { type: 'restriction', restrictionType: type, duration });

        const Notification = require('../models/Notification');
        await Notification.create({
            title: notifTitle, body: notifBody,
            type: 'system', recipients: 'specific',
            targetUsers: [user._id], sender: req.user._id,
            data: { type: 'restriction', restrictionType: type },
            status: 'sent', sentAt: new Date()
        });

        res.json({
            success: true,
            message: `تم منع ${user.name} من ${typeAr} لمدة ${durationTextAr}`,
            data: { restrictions: user.restrictions }
        });
    } catch (error) {
        console.error('Restrict error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// ============================================================
// ============ Violations & Official Warnings ================
// ============================================================

const Violation = require('../models/Violation');
const OfficialWarning = require('../models/OfficialWarning');
const { getAllTemplates, getTemplate } = require('../config/warningTemplates');
const { recordViolation, sendOfficialWarning } = require('../utils/violationManager');

// @route   GET /api/users/tools/warning-templates
// @desc    الحصول على قائمة قوالب التنبيهات
// @access  Private/Admin
// ملاحظة: المسار مسارين لتجنب التضارب مع /:id (one segment)
router.get('/tools/warning-templates', protect, adminOnly, async (req, res) => {
    try {
        return res.json({ success: true, data: { templates: getAllTemplates() } });
    } catch (error) {
        console.error('warning-templates error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id/violations
// @desc    سجل مخالفات المستخدم (مع أدلة)
// @access  Private/Admin
router.get('/:id/violations', protect, adminOnly, async (req, res) => {
    try {
        const { limit = 50, skip = 0, type } = req.query;
        const filter = { user: req.params.id };
        if (type) filter.type = type;

        const [items, total] = await Promise.all([
            Violation.find(filter)
                .sort({ createdAt: -1 })
                .skip(parseInt(skip))
                .limit(Math.min(parseInt(limit), 200))
                .populate('admin', 'name email')
                .populate('officialWarning', 'title body severity status acknowledgedAt')
                // ✅ لقطة البلاغ تظهر داخل سجل المخالفات — كانت المخالفة
                // من نوع «بلاغ» بلا دليل بصري رغم أن المُبلِّغ أرفق صورة
                .populate({
                    path: 'evidence.reportId',
                    select: 'category description status screenshot createdAt reportedBy',
                    populate: { path: 'reportedBy', select: 'name halaId' }
                })
                .lean(),
            Violation.countDocuments(filter)
        ]);

        res.json({
            success: true,
            data: {
                violations: items,
                total,
                counts: {
                    total,
                    byType: await Violation.aggregate([
                        { $match: { user: require('mongoose').Types.ObjectId.createFromHexString(req.params.id) } },
                        { $group: { _id: '$type', count: { $sum: 1 } } }
                    ])
                }
            }
        });
    } catch (error) {
        console.error('get violations error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id/warnings
// @desc    سجل التنبيهات الرسمية المُرسلة للمستخدم
// @access  Private/Admin
router.get('/:id/warnings', protect, adminOnly, async (req, res) => {
    try {
        const { limit = 50, skip = 0 } = req.query;
        const filter = { user: req.params.id };

        const [items, total] = await Promise.all([
            OfficialWarning.find(filter)
                .sort({ sentAt: -1 })
                .skip(parseInt(skip))
                .limit(Math.min(parseInt(limit), 200))
                .populate('sentBy', 'name email')
                .lean(),
            OfficialWarning.countDocuments(filter)
        ]);

        res.json({ success: true, data: { warnings: items, total } });
    } catch (error) {
        console.error('get warnings error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   POST /api/users/:id/official-warning
// @desc    إرسال تنبيه رسمي للمستخدم (قالب أو مخصص)
// @access  Private/Admin
// Body: { templateKey, customTitle?, customBody?, isBlocking?, recordViolation? }
router.post('/:id/official-warning', protect, adminOnly, async (req, res) => {
    try {
        const { templateKey, customTitle, customBody, isBlocking, recordViolation: shouldRecordViolation = true } = req.body;

        if (!templateKey) {
            return res.status(400).json({ success: false, message: 'templateKey مطلوب' });
        }
        const template = getTemplate(templateKey);
        if (!template) {
            return res.status(400).json({ success: false, message: 'قالب غير موجود' });
        }

        const user = await User.findById(req.params.id).select('_id name');
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // تسجيل مخالفة موازية (اختياري)
        let violationId = null;
        if (shouldRecordViolation && templateKey !== 'custom') {
            const typeMap = {
                photo_violation: 'photo',
                name_violation: 'name',
                bio_violation: 'bio',
                inappropriate_content: 'inappropriate',
                disruptive_behavior: 'behavior',
                external_accounts: 'external_promo',
                final_warning: 'other'
            };
            try {
                const v = await recordViolation({
                    userId: user._id,
                    type: typeMap[templateKey] || 'other',
                    reason: templateKey === 'custom' ? customTitle : template.label,
                    action: 'warning',
                    source: 'admin',
                    adminId: req.user._id,
                    evidence: { kind: 'text', text: customBody || template.body }
                });
                violationId = v._id;
            } catch (e) {
                console.error('recordViolation inside official-warning failed:', e.message);
            }
        }

        const warning = await sendOfficialWarning({
            userId: user._id,
            templateKey,
            customTitle,
            customBody,
            sentBy: req.user._id,
            isBlocking,
            violationId
        });

        res.json({
            success: true,
            message: `تم إرسال تنبيه رسمي إلى ${user.name}`,
            data: { warning }
        });
    } catch (error) {
        console.error('send official-warning error:', error);
        res.status(500).json({ success: false, message: error.message || 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/warnings/:warningId/dismiss
// @desc    الأدمن يُخفي تنبيه (يلغي حالته النشطة)
// @access  Private/Admin
router.put('/warnings/:warningId/dismiss', protect, adminOnly, async (req, res) => {
    try {
        const w = await OfficialWarning.findByIdAndUpdate(
            req.params.warningId,
            { status: 'dismissed', dismissedAt: new Date() },
            { new: true }
        );
        if (!w) return res.status(404).json({ success: false, message: 'تنبيه غير موجود' });

        // Socket.IO — إبلاغ التطبيق بإغلاق الـ modal فوراً
        try {
            if (global.io) global.io.to(`user:${w.user}`).emit('official-warning-dismissed', { _id: w._id });
        } catch (e) { /* ignore */ }

        res.json({ success: true, data: { warning: w } });
    } catch (error) {
        console.error('dismiss warning error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// ✉️ جذع البريد للمطابقة: أطول تسلسل أرقام ≥4 (zyd11156nb ← 11156)، وإلا أول 7 أحرف من بريد غير شائع.
//    بريد أبل المخفي والقصير لا جذع له. يعيد RegExp على البريد كاملاً أو null.
function emailStemRegex(email) {
    if (!email || /privaterelay\.appleid\.com$|@private\.appleid\.com$/i.test(email)) return null;
    const local = String(email).split('@')[0].toLowerCase();
    const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const digits = (local.match(/\d{4,}/g) || [])
        .filter(d => !/^(19|20)\d\d$/.test(d) && !/^(\d)\1+$/.test(d) && !/^(1234|12345|123456)$/.test(d))
        .sort((a, b) => b.length - a.length)[0];
    if (digits) return new RegExp('^[^@]*' + esc(digits) + '[^@]*@', 'i');
    const letters = local.replace(/[^a-z]/g, '');
    if (letters.length >= 8) return new RegExp('^' + esc(local.slice(0, 7)), 'i');
    return null;
}

// @route   GET /api/users/:id/related-accounts
// @desc    حسابات مرتبطة بالمستخدم (بصمة/keychain/IP/email similar)
// @access  Private/Admin
router.get('/:id/related-accounts', protect, adminOnly, async (req, res) => {
    try {
        const mainUser = await User.findById(req.params.id)
            .select('+deviceFingerprint +keychainToken +lastIP name email halaId signupMeta loginHistory.ip')
            .lean();

        if (!mainUser) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        const results = {
            byDeviceFingerprint: [],
            byKeychainToken: [],
            byIP: [],
            byBannedDevice: []
        };

        const BannedDevice = require('../models/BannedDevice');
        const SELECT_FIELDS = '+deviceFingerprint +keychainToken +lastIP name email profileImage createdAt lastLogin isActive halaId suspension.isSuspended bannedWords.isBanned bannedWords.banReason';

        // ✅ كشف القيم الضوضائية (تطابق ≥ NOISE_THRESHOLD حساب → ليست مميزة)
        const noise = await checkFpNoise({
            deviceFingerprint: mainUser.deviceFingerprint,
            keychainToken: mainUser.keychainToken
        });
        const useFingerprint = mainUser.deviceFingerprint && !noise.deviceFingerprint.noisy;
        // Keychain يُعرض دائماً — كثرة الحسابات عليه دليل لا تصادم (انظر attachDeviceLinks)
        const useKeychain = !!mainUser.keychainToken;

        // 🌐 كل عناوين IP المعروفة: آخر دخول + التسجيل (signupMeta، منذ ١٢ نوفمبر) + آخر 5 دخولات
        const ipList = [...new Set([
            mainUser.lastIP,
            mainUser.signupMeta?.ip,
            ...(mainUser.loginHistory || []).slice(-5).map(l => l.ip)
        ].filter(ip => typeof ip === 'string' && ip.length > 3))];

        // ✉️ نمط البريد: من يُنشئ حسابات متتالية يكرّر جذع البريد (zyd11156n@ ← zyd11156nb@ …)
        const emailPattern = emailStemRegex(mainUser.email);

        // ✅ استعلامات مرتبطة بالتوازي — نتخطّى البصمات الضوضائية
        const [byFingerprint, byKeychain, byIP, bannedDevices, byEmailPattern] = await Promise.all([
            useFingerprint
                ? User.find({ _id: { $ne: mainUser._id }, deviceFingerprint: mainUser.deviceFingerprint })
                    .select(SELECT_FIELDS).limit(50).lean()
                : Promise.resolve([]),
            useKeychain
                ? User.find({ _id: { $ne: mainUser._id }, keychainToken: mainUser.keychainToken })
                    .select(SELECT_FIELDS).sort({ createdAt: -1 }).limit(200).lean()
                : Promise.resolve([]),
            ipList.length
                ? User.find({ _id: { $ne: mainUser._id }, $or: [{ lastIP: { $in: ipList } }, { 'signupMeta.ip': { $in: ipList } }] })
                    .select(SELECT_FIELDS + ' signupMeta').limit(30).lean()
                : Promise.resolve([]),
            (useFingerprint || useKeychain)
                ? BannedDevice.find({
                    isActive: true,
                    $or: [
                        ...(useFingerprint ? [{ deviceFingerprint: mainUser.deviceFingerprint }] : []),
                        ...(useKeychain ? [{ keychainToken: mainUser.keychainToken }] : [])
                    ]
                }).populate('originalUserId', 'name email halaId profileImage').lean()
                : Promise.resolve([]),
            emailPattern
                ? User.find({ _id: { $ne: mainUser._id }, email: emailPattern })
                    .select(SELECT_FIELDS).sort({ createdAt: -1 }).limit(41).lean()
                : Promise.resolve([])
        ]);

        results.byDeviceFingerprint = byFingerprint;
        results.byKeychainToken = byKeychain;
        results.byIP = byIP;
        results.byBannedDevice = bannedDevices;

        // ✅ علم deviceBanned: المستخدم هو صاحب جهاز محظور (originalUserId)
        const bannedOriginalIds = new Set(
            bannedDevices
                .map(b => b.originalUserId?._id && String(b.originalUserId._id))
                .filter(Boolean)
        );

        const enrich = (arr) => arr.map(u => ({
            ...u,
            deviceBanned: bannedOriginalIds.has(String(u._id))
        }));

        results.byDeviceFingerprint = enrich(results.byDeviceFingerprint);
        results.byKeychainToken = enrich(results.byKeychainToken);
        results.byIP = enrich(results.byIP);
        // أكثر من 40 = جذع شائع (اسم منتشر) — ليس إشارة
        const emailPatternNoisy = byEmailPattern.length > 40;
        const byEmail = emailPatternNoisy ? [] : enrich(byEmailPattern);

        // dedupe: إذا نفس المستخدم ظهر في byDeviceFingerprint و byKeychainToken
        const seen = new Set();
        const dedupe = (arr) => arr.filter(u => {
            const id = String(u._id);
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
        });

        const uniqueRelated = dedupe([
            ...results.byDeviceFingerprint,
            ...results.byKeychainToken
        ]);

        res.json({
            success: true,
            data: {
                mainUserId: mainUser._id,
                hasFingerprint: !!mainUser.deviceFingerprint,
                hasKeychain: !!mainUser.keychainToken,
                hasIP: ipList.length > 0,
                signupMeta: mainUser.signupMeta || null,
                ips: ipList,
                emailStem: emailPattern ? emailPattern.source : null,
                emailPatternNoisy,
                noise: {
                    threshold: NOISE_THRESHOLD,
                    fingerprintNoisy: !!(mainUser.deviceFingerprint && noise.deviceFingerprint.noisy),
                    fingerprintMatchCount: noise.deviceFingerprint.count,
                    keychainNoisy: false,   // لا يُخفى — انظر useKeychain
                    keychainMatchCount: noise.keychainToken.count
                },
                counts: {
                    byFingerprint: results.byDeviceFingerprint.length,
                    byKeychain: results.byKeychainToken.length,
                    byIP: results.byIP.length,
                    byBannedDevice: results.byBannedDevice.length,
                    byEmailPattern: byEmail.length,
                    uniqueRelated: uniqueRelated.length
                },
                uniqueRelated,
                byDeviceFingerprint: results.byDeviceFingerprint,
                byKeychainToken: results.byKeychainToken,
                byIP: results.byIP,
                byBannedDevice: results.byBannedDevice,
                byEmailPattern: byEmail
            }
        });
    } catch (error) {
        console.error('related-accounts error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/violations/recent
// @desc    آخر المخالفات في النظام (مراقبة إدارية)
// @access  Private/Admin
router.get('/violations/recent', protect, adminOnly, async (req, res) => {
    try {
        const { limit = 50, type } = req.query;
        const filter = {};
        if (type) filter.type = type;

        const items = await Violation.find(filter)
            .sort({ createdAt: -1 })
            .limit(Math.min(parseInt(limit), 200))
            .populate('user', 'name email profileImage halaId')
            .populate('admin', 'name')
            .lean();

        res.json({ success: true, data: { violations: items } });
    } catch (error) {
        console.error('recent violations error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   DELETE /api/users/:id/conversations/bulk
// @desc    إخفاء جميع محادثات المستخدم من تطبيقه (hiddenFor — تبقى في DB للمراجعة)
// @access  Private/Admin
router.delete('/:id/conversations/bulk', protect, adminOnly, async (req, res) => {
    try {
        const Conversation = require('../models/Conversation');
        const userId = req.params.id;
        const mongoose = require('mongoose');
        const userObjectId = new mongoose.Types.ObjectId(userId);

        // جلب كل المحادثات التي يشارك فيها (حتى لو كانت مخفية مسبقاً — نعيد الإخفاء)
        const conversations = await Conversation.find({ participants: userId }).select('_id participants');
        const convIds = conversations.map(c => c._id);

        if (convIds.length === 0) {
            return res.json({ success: true, message: 'لا توجد محادثات للإخفاء', data: { hiddenConversations: 0 } });
        }

        // ✅ إضافة userId إلى hiddenFor (بدل الحذف الفعلي)
        // نحذف أولاً أي entry قديم لنفس المستخدم ثم نُضيف entry جديد
        await Conversation.updateMany(
            { _id: { $in: convIds } },
            { $pull: { hiddenFor: { user: userObjectId } } }
        );
        const result = await Conversation.updateMany(
            { _id: { $in: convIds } },
            {
                $push: {
                    hiddenFor: {
                        user: userObjectId,
                        hiddenAt: new Date(),
                        reason: 'admin_bulk_hide'
                    }
                }
            }
        );

        // Socket.IO — إبلاغ المستخدم فوراً بإخفاء محادثاته
        if (global.io) {
            convIds.forEach(cId => {
                global.io.to(`user:${userId}`).emit('conversation-deleted', {
                    conversationId: String(cId),
                    by: 'admin',
                    action: 'hidden'
                });
            });
        }

        // إشعار للمستخدم
        try {
            const pushService = require('../services/pushNotificationService');
            await pushService.sendNotificationToUser(userId, {
                title: '🗑️ تم إخفاء محادثاتك تلقائياً',
                body: `اكتشف نظام الحماية التلقائي مخالفات في محادثاتك (${convIds.length} محادثة)، وتمّ إخفاؤها من حسابك. يُرجى الالتزام بسياسة الاستخدام.`
            }, { type: 'conversations_wiped', hiddenCount: convIds.length });
        } catch (e) { console.error('notify user hide error:', e.message); }

        res.json({
            success: true,
            message: `تمّ إخفاء ${convIds.length} محادثة من تطبيق المستخدم (محفوظة للمراجعة)`,
            data: {
                hiddenConversations: convIds.length,
                deletedConversations: convIds.length  // للتوافق مع UI القديم
            }
        });
    } catch (error) {
        console.error('bulk hide conversations error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/conversations/unhide-all
// @desc    إلغاء إخفاء جميع محادثات المستخدم (إرجاعها للتطبيق)
// @access  Private/Admin
router.put('/:id/conversations/unhide-all', protect, adminOnly, async (req, res) => {
    try {
        const Conversation = require('../models/Conversation');
        const mongoose = require('mongoose');
        const userObjectId = new mongoose.Types.ObjectId(req.params.id);

        const result = await Conversation.updateMany(
            { 'hiddenFor.user': userObjectId },
            { $pull: { hiddenFor: { user: userObjectId } } }
        );

        // Socket.IO — إبلاغ بإعادة الظهور
        if (global.io) {
            global.io.to(`user:${req.params.id}`).emit('conversations-restored', {
                count: result.modifiedCount
            });
        }

        res.json({
            success: true,
            message: `تم إظهار ${result.modifiedCount} محادثة`,
            data: { restoredConversations: result.modifiedCount }
        });
    } catch (error) {
        console.error('unhide all error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/users/:id/conversations/censor
// @desc    تشفير جميع رسائل المستخدم (استبدال النص بـ نجوم *)
//          الرسائل تبقى موجودة لكن المحتوى مخفي — يظهر التأثير فوراً في التطبيق
// @access  Private/Admin
router.put('/:id/conversations/censor', protect, adminOnly, async (req, res) => {
    try {
        const Conversation = require('../models/Conversation');
        const Message = require('../models/Message');
        const userId = req.params.id;

        const { scope = 'all' } = req.body; // 'all' = كل محادثاته، 'sent' = رسائله فقط
        const CENSOR_TEXT = '***';

        // جلب كل المحادثات
        const conversations = await Conversation.find({ participants: userId }).select('_id participants');
        const convIds = conversations.map(c => c._id);

        if (convIds.length === 0) {
            return res.json({ success: true, message: 'لا توجد محادثات', data: { censoredMessages: 0 } });
        }

        // بناء الـ filter حسب scope
        const messageFilter = { conversation: { $in: convIds }, type: 'text' };
        if (scope === 'sent') {
            messageFilter.sender = userId;  // فقط الرسائل التي أرسلها هذا المستخدم
        }

        // تشفير الرسائل (نُحتفظ بـ content الأصلي في metadata للمرجع الإداري)
        const result = await Message.updateMany(
            messageFilter,
            {
                $set: {
                    content: CENSOR_TEXT,
                    isCensored: true,
                    censoredAt: new Date(),
                    censoredBy: req.user._id
                }
            }
        );

        // Socket.IO — إبلاغ المشاركين فوراً
        if (global.io) {
            conversations.forEach(conv => {
                const cId = String(conv._id);
                // غرف المشاركين + غرفة المحادثة — بثّ واحد فلا يصل من فيهما مرتين
                global.io.to([
                    ...(conv.participants || []).map(pid => `user:${pid}`),
                    `conversation-${cId}`
                ]).emit('messages-censored', {
                    conversationId: cId,
                    scope,
                    targetUserId: String(userId)
                });
            });
        }

        // إشعار للمستخدم نفسه
        try {
            const pushService = require('../services/pushNotificationService');
            const notifBody = scope === 'sent'
                ? `اكتشف نظام الحماية التلقائي وجود محتوى غير لائق في رسائلك. تمّ إخفاء ${result.modifiedCount} رسالة تلقائياً.`
                : `اكتشف نظام الحماية التلقائي مخالفات في محادثاتك. تمّ إخفاء ${result.modifiedCount} رسالة تلقائياً.`;
            await pushService.sendNotificationToUser(userId, {
                title: '⭐ تم إخفاء محتوى الرسائل',
                body: notifBody
            }, { type: 'conversations_censored', scope, censoredCount: result.modifiedCount });
        } catch (e) { /* ignore */ }

        res.json({
            success: true,
            message: `تم تشفير ${result.modifiedCount} رسالة (${scope === 'sent' ? 'المرسلة فقط' : 'كل المحادثات'})`,
            data: {
                censoredMessages: result.modifiedCount,
                scope
            }
        });
    } catch (error) {
        console.error('censor messages error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   DELETE /api/users/:id/messages/:messageId
// @desc    حذف رسالة واحدة من محادثات المستخدم (admin)
// @access  Private/Admin
router.delete('/:id/messages/:messageId', protect, adminOnly, async (req, res) => {
    try {
        const Message = require('../models/Message');
        const msg = await Message.findByIdAndUpdate(
            req.params.messageId,
            { isDeleted: true, deletedAt: new Date(), deletedBy: req.user._id },
            { new: true }
        );
        if (!msg) return res.status(404).json({ success: false, message: 'الرسالة غير موجودة' });

        // Socket.IO
        if (global.io && msg.conversation) {
            global.io.to(`conversation-${msg.conversation}`).emit('message-deleted', {
                messageId: String(msg._id),
                conversationId: String(msg.conversation),
                by: 'admin'
            });
        }

        res.json({ success: true, message: 'تم حذف الرسالة', data: { message: msg } });
    } catch (error) {
        console.error('delete message error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id/violation-evidence/:filename
// @desc    تقديم صورة دليل مخالفة (admin فقط)
// @access  Private/Admin
router.get('/:id/violation-evidence/:filename', protect, adminOnly, async (req, res) => {
    try {
        const path = require('path');
        const fs = require('fs');
        const { id, filename } = req.params;

        // حماية من path traversal
        if (filename.includes('..') || filename.includes('/')) {
            return res.status(400).json({ success: false, message: 'اسم ملف غير صالح' });
        }

        const filePath = path.join(__dirname, '..', 'uploads', 'violations', id, filename);
        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ success: false, message: 'الدليل غير موجود' });
        }

        res.sendFile(filePath);
    } catch (error) {
        console.error('violation evidence error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id/photo-history
// @desc    سجل الصور الشخصية السابقة (admin فقط)
// @access  Private/Admin
router.get('/:id/photo-history', protect, adminOnly, async (req, res) => {
    try {
        const user = await User.findById(req.params.id)
            .select('name profileImage lastPhotoChange createdAt photoHistory')
            .populate('photoHistory.by', 'name email')
            .lean();

        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // الأحدث أولاً — الأرشيف يُدفع بالترتيب الزمني
        const history = (user.photoHistory || [])
            .slice()
            .sort((a, b) => new Date(b.replacedAt || 0) - new Date(a.replacedAt || 0))
            .map(e => ({
                ...e,
                // اسم الملف فقط — الصورة تُجلب عبر المسار المحمي أدناه
                fileName: e.archivedPath ? e.archivedPath.split('/').pop() : null,
                inViolations: !!(e.archivedPath && e.archivedPath.includes('/uploads/violations/'))
            }));

        res.json({
            success: true,
            data: {
                current: {
                    photo: user.profileImage || null,
                    since: user.lastPhotoChange || user.createdAt || null
                },
                history,
                total: history.length
            }
        });
    } catch (error) {
        console.error('photo history error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id/photo-history-file/:filename
// @desc    تقديم صورة من أرشيف الصور الشخصية (admin فقط)
// @access  Private/Admin
router.get('/:id/photo-history-file/:filename', protect, adminOnly, async (req, res) => {
    try {
        const path = require('path');
        const fs = require('fs');
        const { id, filename } = req.params;

        // حماية من path traversal
        if (filename.includes('..') || filename.includes('/')) {
            return res.status(400).json({ success: false, message: 'اسم ملف غير صالح' });
        }

        // الملف إمّا في أرشيف الصور أو في مجلد المخالفات (حذف إداري)
        const candidates = [
            path.join(__dirname, '..', 'uploads', 'photo-history', id, filename),
            path.join(__dirname, '..', 'uploads', 'violations', id, filename)
        ];
        const filePath = candidates.find(p => fs.existsSync(p));
        if (!filePath) {
            return res.status(404).json({ success: false, message: 'الصورة غير موجودة' });
        }

        res.sendFile(filePath);
    } catch (error) {
        console.error('photo history file error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id/reports
// @desc    بلاغات المستخدم — الواردة ضدّه والصادرة منه (admin فقط)
// @access  Private/Admin
router.get('/:id/reports', protect, adminOnly, async (req, res) => {
    try {
        const { limit = 50, skip = 0, direction = 'all', status } = req.query;
        const userId = req.params.id;
        const cap = Math.min(parseInt(limit) || 50, 200);
        const offset = parseInt(skip) || 0;

        const baseSelect = 'type category description status priority action screenshot createdAt resolvedAt reviewNotes cancelled';
        const populate = [
            { path: 'reportedBy', select: 'name halaId profileImage' },
            { path: 'reportedUser', select: 'name halaId profileImage' }
        ];

        const buildQuery = (filter) => {
            if (status) filter.status = status;
            return Report.find(filter)
                .sort({ createdAt: -1 })
                .skip(offset)
                .limit(cap)
                .select(baseSelect)
                .populate(populate)
                .lean();
        };

        const wantAgainst = direction === 'all' || direction === 'against';
        const wantBy = direction === 'all' || direction === 'by';

        const [against, by, againstTotal, byTotal, byStatus] = await Promise.all([
            wantAgainst ? buildQuery({ reportedUser: userId }) : [],
            wantBy ? buildQuery({ reportedBy: userId }) : [],
            Report.countDocuments({ reportedUser: userId }),
            Report.countDocuments({ reportedBy: userId }),
            Report.aggregate([
                { $match: { reportedUser: require('mongoose').Types.ObjectId.createFromHexString(userId) } },
                { $group: { _id: '$status', count: { $sum: 1 } } }
            ])
        ]);

        res.json({
            success: true,
            data: {
                against,
                by,
                totals: {
                    against: againstTotal,
                    by: byTotal,
                    // نسبة البلاغات المقبولة ضدّه — مؤشر مصداقية سريع
                    byStatus: byStatus.reduce((acc, s) => ({ ...acc, [s._id]: s.count }), {})
                }
            }
        });
    } catch (error) {
        console.error('user reports error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/users/:id/name-history
// @desc    سجل تغييرات الاسم (للأدمن فقط) — يدعم pagination
// @access  Private/Admin
router.get('/:id/name-history', protect, adminOnly, async (req, res) => {
    try {
        const { id } = req.params;
        const limit = Math.min(parseInt(req.query.limit) || 50, 100);

        const user = await User.findById(id)
            .select('name nameHistory nameChangeHistory lastNameChange')
            .populate('nameHistory.changedBy', 'name email role')
            .lean();

        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // ترتيب من الأحدث للأقدم + limit
        const history = (user.nameHistory || [])
            .slice()
            .sort((a, b) => new Date(b.changedAt) - new Date(a.changedAt))
            .slice(0, limit);

        // إحصائيات سريعة
        const userChanges = history.filter(h => h.source === 'user').length;
        const adminChanges = history.filter(h => h.source === 'admin').length;
        const last30d = history.filter(h => {
            const days = (Date.now() - new Date(h.changedAt).getTime()) / (1000 * 60 * 60 * 24);
            return days <= 30;
        }).length;

        res.json({
            success: true,
            data: {
                currentName: user.name,
                lastNameChange: user.lastNameChange,
                totalChanges: (user.nameHistory || []).length,
                stats: {
                    userInitiated: userChanges,
                    adminInitiated: adminChanges,
                    last30Days: last30d
                },
                history
            }
        });
    } catch (error) {
        console.error('name history error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

module.exports = router;
// يستعمله GET /app/bootstrap في bootstrap.js — مصدر واحد للمنطق
module.exports.getHideStatus = getHideStatus;
