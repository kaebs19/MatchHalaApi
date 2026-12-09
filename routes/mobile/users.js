const mongoose = require('mongoose');
const express = require('express');
const { publicNameStyle } = require('../../utils/nameStyle');
const { publicAvatarFrame } = require('../../utils/avatarFrame');
const router = express.Router();
const User = require('../../models/User');
const Message = require('../../models/Message');
const Conversation = require('../../models/Conversation');
const Notification = require('../../models/Notification');
const ProfileView = require('../../models/ProfileView');
const SuperLike = require('../../models/SuperLike');
const { protect } = require('../../middleware/auth');
const { getFullUrl, getBestUserImage, getUserImage, isUserFullyBanned, getBlockState } = require('./helpers');
const { getZodiacSign, computeUserRank, isBirthdayToday, hasVipBadge, getVipBadgeSource } = require('../../utils/profileEnrichment');
const { buildIpLocation, getClientIP } = require('../../utils/geo');

// ==========================================
// Batch Home Endpoint - طلب واحد لكل بيانات الصفحة الرئيسية
// ==========================================

// @route   GET /api/mobile/home
// @desc    جلب كل البيانات المطلوبة عند فتح التطبيق في طلب واحد
// @access  Protected
router.get('/home', protect, async (req, res) => {
    try {
        const userId = req.user._id;

        const [profile, matches, notifications, conversations] = await Promise.all([
            // 1. بروفايل المستخدم
            User.findById(userId)
                .select('-password')
                .lean(),

            // 2. آخر التطابقات (limit 10)
            (async () => {
                const Match = require('../../models/Match');
                const matchDocs = await Match.find({ users: userId, isActive: true })
                    .populate('users', 'name profileImage birthDate gender country bio isOnline isPremium verification.isVerified lastLogin')
                    .populate('conversation', '_id lastMessage')
                    .sort({ createdAt: -1 })
                    .limit(10)
                    .lean();

                return matchDocs.map(match => {
                    const otherUser = match.users.find(u => u._id.toString() !== userId.toString());
                    return {
                        _id: match._id,
                        conversationId: match.conversation?._id,
                        createdAt: match.createdAt,
                        user: otherUser ? {
                            _id: otherUser._id,
                            name: otherUser.name,
                            profileImage: getFullUrl(otherUser.profileImage),
                            birthDate: otherUser.birthDate,
                            gender: otherUser.gender,
                            country: otherUser.country,
                            bio: otherUser.bio,
                            isOnline: otherUser.isOnline,
                            isPremium: otherUser.isPremium,
                            isVerified: otherUser.verification?.isVerified || false
                        } : null
                    };
                });
            })(),

            // 3. الإشعارات غير المقروءة (limit 20)
            (async () => {
                const notifQuery = {
                    $or: [
                        { targetUsers: userId },
                        { recipients: 'all' }
                    ],
                    isActive: true,
                    'readBy._id': { $ne: userId }
                };

                const notifs = await Notification.find(notifQuery)
                    .populate('sender', 'name profileImage photos isPremium verification.isVerified')
                    .sort({ createdAt: -1 })
                    .limit(20)
                    .lean();

                return notifs.map(n => {
                    if (n.sender) {
                        n.sender.profileImage = getFullUrl(getBestUserImage(n.sender));
                    }
                    if (n.image) {
                        n.image = getFullUrl(n.image);
                    }
                    return n;
                });
            })(),

            // 4. آخر المحادثات (limit 10)
            (async () => {
                const convs = await Conversation.find({
                    participants: userId,
                    status: { $in: ['accepted', 'pending'] },
                    isActive: true,
                    // ✅ استبعاد المحادثات المخفية عن هذا المستخدم
                    'hiddenFor.user': { $ne: userId }
                })
                    .populate('participants', 'name email profileImage lastLogin isOnline isPremium isActive verification.isVerified')
                    .populate('lastMessage')
                    .sort({ updatedAt: -1 })
                    .limit(10)
                    .lean();

                // ✅ حساب الرسائل غير المقروءة بـ aggregation واحد بدل N+1 queries
                const convIds = convs.map(c => c._id);
                const unreadCounts = await Message.aggregate([
                    {
                        $match: {
                            conversation: { $in: convIds },
                            sender: { $ne: new mongoose.Types.ObjectId(userId) },
                            'readBy.user': { $ne: new mongoose.Types.ObjectId(userId) },
                            type: { $ne: 'system' }   // رسائل النظام لا تُعدّ غير مقروءة
                        }
                    },
                    {
                        $group: {
                            _id: '$conversation',
                            count: { $sum: 1 }
                        }
                    }
                ]);

                const unreadMap = {};
                for (const item of unreadCounts) {
                    unreadMap[item._id.toString()] = item.count;
                }

                return convs.map(conv => ({
                    ...conv,
                    unreadCount: unreadMap[conv._id.toString()] || 0
                }));
            })()
        ]);

        // تحويل صورة البروفايل
        if (profile && profile.profileImage) {
            profile.profileImage = getFullUrl(profile.profileImage);
        }

        // إجمالي الرسائل غير المقروءة
        const totalUnread = conversations.reduce((sum, conv) => sum + conv.unreadCount, 0);

        res.json({
            success: true,
            data: {
                profile,
                matches,
                notifications: {
                    items: notifications,
                    unreadCount: notifications.length
                },
                conversations: {
                    items: conversations,
                    totalUnread
                }
            }
        });

    } catch (error) {
        console.error('خطأ في جلب بيانات الصفحة الرئيسية:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// ==========================================
// نظام الموقع الجغرافي
// ==========================================

// @route   PUT /api/mobile/users/location
// @desc    تحديث الموقع الجغرافي
// @access  Protected
router.put('/users/location', protect, async (req, res) => {
    try {
        const { latitude, longitude, city, country, accuracy } = req.body;

        if (typeof latitude !== 'number' || typeof longitude !== 'number') {
            return res.status(400).json({
                success: false,
                message: 'الإحداثيات مطلوبة (latitude, longitude) كأرقام'
            });
        }

        if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
            return res.status(400).json({
                success: false,
                message: 'الإحداثيات غير صحيحة'
            });
        }

        const updateData = {
            location: {
                type: 'Point',
                coordinates: [longitude, latitude] // GeoJSON: [lng, lat]
            },
            // نسخة للأدمن: المصدر والوقت — `location` وحده لا يميّز الموقع الحيّ
            // عن القيمة الافتراضية [0,0] ولا يقول متى وصل
            gpsLocation: {
                city: city || null,
                country: country || null,
                accuracy: typeof accuracy === 'number' ? accuracy : null,
                updatedAt: new Date()
            }
        };
        if (city) updateData.city = city;
        if (country) updateData.country = country;

        // نحدّث موقع IP أيضاً في نفس الطلب — يكشف تعارض GPS/IP (مؤشّر VPN أو تزييف)
        const ipLocation = buildIpLocation(getClientIP(req));
        if (ipLocation) updateData.ipLocation = ipLocation;

        await User.findByIdAndUpdate(req.user._id, updateData);

        res.json({ success: true, message: 'تم تحديث الموقع بنجاح' });
    } catch (error) {
        console.error('خطأ في تحديث الموقع:', error);
        res.status(500).json({ success: false, message: 'فشل في تحديث الموقع' });
    }
});

// ==========================================
// نظام البحث عن المستخدمين
// ==========================================

const { cachedCount, countExcluding } = require('../../utils/countCache');
// البحث بالاسم: الفهرس المفروض، وحدّ عدد النتائج الذي يبقى الجلب به أسرع من خطة الترتيب
const NAME_SEARCH_INDEX = 'search_active_name';
const NAME_SEARCH_HINT_MAX = 500;

// @route   GET /api/mobile/users/search
// @desc    البحث عن مستخدمين مع فلاتر متقدمة
// @access  Private
// ═══ 🙈 «لست مهتماً» في البحث — دائم حتى يتراجع المستخدم من الإعدادات ═══
const SEARCH_HIDDEN_MAX = 1000;

// @route   POST /api/mobile/search/hidden/:userId
router.post('/search/hidden/:userId', protect, async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId) || String(userId) === String(req.user._id)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        // يُزال إن وُجد ثم يُضاف آخراً بوقت جديد — والأقدم يسقط بعد السقف
        await User.updateOne({ _id: req.user._id }, { $pull: { searchHiddenUsers: { user: userId } } });
        await User.updateOne({ _id: req.user._id }, {
            $push: { searchHiddenUsers: { $each: [{ user: userId, at: new Date() }], $slice: -SEARCH_HIDDEN_MAX } }
        });
        res.json({ success: true, data: { hidden: true } });
    } catch (error) {
        console.error('خطأ في «لست مهتماً»:', error);
        res.status(500).json({ success: false, message: 'تعذّر الحفظ' });
    }
});

// @route   DELETE /api/mobile/search/hidden/:userId
router.delete('/search/hidden/:userId', protect, async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        await User.updateOne({ _id: req.user._id }, { $pull: { searchHiddenUsers: { user: userId } } });
        res.json({ success: true, data: { hidden: false } });
    } catch (error) {
        console.error('خطأ في التراجع عن «لست مهتماً»:', error);
        res.status(500).json({ success: false, message: 'تعذّر الحفظ' });
    }
});

// @route   GET /api/mobile/search/hidden  — قائمتي للتراجع (الأحدث أولاً)
router.get('/search/hidden', protect, async (req, res) => {
    try {
        const me = await User.findById(req.user._id).select('searchHiddenUsers').lean();
        const entries = (me?.searchHiddenUsers || []).filter(h => h.user).reverse();
        const users = await User.find({ _id: { $in: entries.map(h => h.user) } })
            .select('name profileImage country isActive').lean();
        const byId = new Map(users.map(u => [String(u._id), u]));
        res.json({
            success: true,
            data: {
                users: entries
                    .map(h => ({ h, u: byId.get(String(h.user)) }))
                    .filter(x => x.u)
                    .map(({ h, u }) => ({
                        _id: u._id,
                        name: u.isActive === false ? 'مستخدم غير متاح' : u.name,
                        profileImage: u.isActive === false ? null : getFullUrl(u.profileImage),
                        country: u.country,
                        hiddenAt: h.at
                    }))
            }
        });
    } catch (error) {
        console.error('خطأ في قائمة «لست مهتماً»:', error);
        res.status(500).json({ success: false, message: 'تعذّر الجلب' });
    }
});

router.get('/users/search', protect, async (req, res) => {
    try {
        const {
            q,           // بحث بالاسم (اختياري)
            page = 1,
            limit = 20,
            gender,      // male / female
            country,     // كود الدولة: SA, AE, EG
            minAge,      // أقل عمر
            maxAge,      // أكبر عمر
            latitude,    // خط العرض (اختياري)
            longitude,   // خط الطول (اختياري)
            maxDistance = 50, // أقصى مسافة بالكيلومتر
            isPremium,   // 'true' → المشتركون فقط (لاقتراحات صفحة البحث)
            online,      // 'true' → المتصلون الآن فقط
            random       // 'true' → عيّنة عشوائية ($sample) لتنويع الاقتراحات
        } = req.query;

        // بناء الفلتر
        const filter = {
            _id: { $ne: req.user._id },
            isActive: true,
            // ✅ إخفاء المستخدمين المحظورين بشكل كامل من الاستكشاف
            'bannedWords.isBanned': { $ne: true },
            // ✅ إخفاء المقيّدين من المراسلة (جزئي أو كامل) — ما يظهروا في الاستكشاف
            'restrictions.messagingRestricted': { $ne: true },
            $and: [
                {
                    $or: [
                        { 'suspension.isSuspended': { $ne: true } },
                        { 'suspension.level': { $lt: 5 } }
                    ]
                },
                // ✅ استبعاد المخفيين (مع احتساب انتهاء المدة)
                {
                    $or: [
                        { 'hidden.isHidden': { $ne: true } },
                        { 'hidden.hiddenUntil': { $ne: null, $lte: new Date() } }
                    ]
                },
                // ✅ استبعاد من أوقف ظهوره مؤقتاً (discoveryPaused) — تناسقاً مع الاكتشاف
                {
                    $or: [
                        { 'discoveryPaused.enabled': { $ne: true } },
                        { 'discoveryPaused.until': { $ne: null, $lte: new Date() } }
                    ]
                }
            ]
        };

        // استثناء المستخدمين المحظورين — بالاتجاهين (من حظرتهم + من حظروني)
        const blockedByOthers = await User.distinct('_id', { blockedUsers: req.user._id });
        const excludedIds = [
            ...(req.user.blockedUsers || []),
            ...blockedByOthers,
            // 🙈 «لست مهتماً»
            ...(req.user.searchHiddenUsers || []).map(h => h.user).filter(Boolean)
        ];

        // ملاحظة: يُطبَّق عبر $and حتى لا يدهسه البحث بالمعرّف (filter._id = q)
        filter.$and.push({ _id: { $ne: req.user._id, $nin: excludedIds } });

        // فلتر البحث: اسم أو إيميل أو معرف
        if (q && q.length >= 2) {
            // إذا كان يبدو كـ MongoDB ObjectId (24 حرف hex)
            if (/^[0-9a-fA-F]{24}$/.test(q)) {
                filter._id = q;
            }
            // إذا كان يحتوي @ فهو إيميل
            else if (q.includes('@')) {
                filter.email = { $regex: q, $options: 'i' };
            }
            // بحث بالاسم
            else {
                filter.name = { $regex: q, $options: 'i' };
            }
        }

        // فلتر الجنس
        if (gender && ['male', 'female'].includes(gender)) {
            filter.gender = gender;
        }

        // فلتر الدولة
        if (country) {
            filter.country = country.toUpperCase();
        }

        // ✅ اقتراحات صفحة البحث: المشتركون / المتصلون
        if (isPremium === 'true' || isPremium === '1') {
            filter.isPremium = true;
        }
        if (online === 'true' || online === '1') {
            filter.isOnline = true;
        }

        // فلتر العمر (من birthDate)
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

        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);
        const skipNum = (pageNum - 1) * limitNum;

        // Helper: حساب وصف المسافة
        const getDistanceLabel = (distanceInMeters) => {
            const km = distanceInMeters / 1000;
            if (km < 1) return 'قريب جداً';
            if (km <= 10) return 'قريب منك';
            if (km <= 50) return 'في مدينتك';
            if (km <= 200) return 'في منطقتك';
            return 'بعيد';
        };

        // ✅ شارة الحساب الرسمي في نتائج البحث: التطبيق يحسب isAdmin من role.
        //    لا يُرسَل role إلا للمشرفين — قيمته لبقية المستخدمين تفصيل داخلي.
        const exposeAdminRole = (u) => {
            if (u.role !== 'admin' && u.role !== 'superadmin') delete u.role;
            return u;
        };

        let users, totalUsers;

        // Helper: تطبيق الخصوصية على نتيجة lean/aggregate (lastSeen + إخفاء العمر/الدولة + رابط الصورة)
        const mapBasicUser = (u) => {
            const obj = { ...u };
            obj.lastActive = obj.stealthMode ? null : obj.lastLogin;
            if (obj.showAge === false) obj.birthDate = null;
            if (obj.showCountry === false) obj.country = null;
            delete obj.lastLogin;
            delete obj.stealthMode;
            delete obj.showAge;
            delete obj.showCountry;
            obj.profileImage = getFullUrl(obj.profileImage);
            obj.isVerified = obj.verification?.isVerified ?? obj.isVerified ?? false;
            delete obj.verification;
            obj.distance = null;
            obj.distanceLabel = null;
            return exposeAdminRole(obj);
        };

        // مفتاح كاش العدّ: المستخدم + كل معاملات الطلب عدا الصفحة
        const { page: _p, ...countParams } = req.query;
        const countKey = `search:${req.user._id}:${JSON.stringify(countParams)}`;
        // بلا بحث بالاسم/البريد/المعرّف: عدّ مشترك بين المستخدمين ناقص استثناءاتي (utils/countCache.countExcluding)
        const sharedCountable = !filter.name && !filter.email && typeof filter._id !== 'string';   // _id نصّ = بحث بالمعرّف
        const countSearch = () => countExcluding(User, filter, [req.user._id, ...excludedIds], {
            sharedKey: `search:all:${JSON.stringify(countParams)}`,
            userKey: `${countKey}:excluded`
        });

        // ✅ عيّنة عشوائية (لاقتراحات صفحة البحث) — مستخدمون مختلفون كل مرة
        //
        // ⚠️ كان { $match } ثم { $sample }: عند وجود $match قبله لا يستطيع
        //    $sample استخدام مسار العيّنة العشوائية المحسَّن، فيُحضِر كل
        //    المطابقين ثم يعيّن منهم. القياس على الإنتاج: **٥٤٦٣٧ مستنداً
        //    مفحوصاً و٤٧٥ms لإرجاع عشرين** — وهذا وحده كان أكبر مصدر مسح
        //    على قاعدة البيانات.
        //
        //    البديل: نافذة مرشّحين مفهرسة (الأحدث نشاطاً) ثم خلط في الذاكرة.
        //    أرخص بمرتين من حيث الترتيب، وأفضل منتَجاً: العشوائية المنتظمة
        //    على ٥٤ ألفاً تُخرج غالباً حسابات خاملة، والنافذة تُبقي
        //    الاقتراحات بين من دخل مؤخراً.
        if (random === 'true' || random === '1') {
            const RANDOM_POOL = 300;

            const pool = await User.find(filter)
                .select('name email profileImage birthDate gender country bio isOnline lastLogin isPremium stealthMode showAge showCountry verification.isVerified role')
                .sort({ lastLogin: -1 })
                .limit(RANDOM_POOL)
                .lean();

            // خلط Fisher–Yates ثم أخذ المطلوب
            for (let i = pool.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [pool[i], pool[j]] = [pool[j], pool[i]];
            }

            users = pool.slice(0, limitNum).map(u => mapBasicUser({
                ...u,
                isVerified: u.verification?.isVerified
            }));

            // ⚠️ العدّ يبقى كما كان: التطبيق يبني منه «N نتيجة» وcanLoadMore،
            //    وإرجاع طول العيّنة بدله يقلب العدّاد من ٥٤ ألفاً إلى ٢٠.
            //    وهو عدٌّ بالفهرس (~٣٠٠ms) لا جلب مستندات — أرخص بكثير من
            //    الـ $sample الذي حلّ محلّه.
            // الرقم نفسه لكل فتحة لصفحة البحث — يُحفظ 10 دقائق لكل مستخدم وفلاتره
            totalUsers = sharedCountable
                ? await countSearch()
                : await cachedCount(countKey, () => User.countDocuments(filter));

            return res.status(200).json({
                success: true,
                data: { users, page: pageNum, limit: limitNum, total: totalUsers }
            });
        }

        // إذا فيه إحداثيات → استخدام $geoNear
        if (latitude && longitude && parseFloat(latitude) !== 0 && parseFloat(longitude) !== 0) {
            const lat = parseFloat(latitude);
            const lng = parseFloat(longitude);
            // استبعاد المستخدمين بموقع [0,0]
            filter['location.coordinates'] = { $ne: [0, 0] };
            const maxDist = parseFloat(maxDistance) * 1000; // تحويل كم إلى متر

            const pipeline = [
                {
                    $geoNear: {
                        key: 'location',   // ⚠️ إلزامي: فهرسا 2dsphere على location (القديم + geo_discover) — بدونه يرفض MongoDB الاستعلام
                        near: { type: 'Point', coordinates: [lng, lat] },
                        distanceField: 'distance',
                        maxDistance: maxDist,
                        query: filter,
                        spherical: true
                    }
                },
                {
                    $project: {
                        name: 1, email: 1, profileImage: 1, birthDate: 1,
                        gender: 1, country: 1, bio: 1, isOnline: 1, lastLogin: 1,
                        isVerified: '$verification.isVerified', isPremium: 1, stealthMode: 1, distance: 1,
                        showDistance: 1, showAge: 1, showCountry: 1, role: 1, nameStyle: 1, avatarFrame: 1
                    }
                },
                { $sort: { isOnline: -1, distance: 1 } },
                { $skip: skipNum },
                { $limit: limitNum }
            ];

            users = await User.aggregate(pipeline);

            // حساب distanceLabel + إخفاء lastLogin للمتخفين + احترام showDistance
            users = users.map(u => {
                const hideDistance = u.showDistance === false;
                const result = {
                    ...u,
                    distance: hideDistance ? null : Math.round(u.distance / 100) / 10,
                    distanceLabel: hideDistance ? null : getDistanceLabel(u.distance),
                    lastActive: u.stealthMode ? null : u.lastLogin,
                    birthDate: u.showAge === false ? null : u.birthDate,
                    country: u.showCountry === false ? null : u.country
                };
                result.profileImage = getFullUrl(u.profileImage);
                result.nameStyle = publicNameStyle(u.nameStyle, u.isPremium);
                result.avatarFrame = publicAvatarFrame(u.avatarFrame, u.isPremium);
                delete result.lastLogin;
                delete result.stealthMode;
                delete result.showDistance;
                delete result.showAge;
                delete result.showCountry;
                return exposeAdminRole(result);
            });

            // حساب الإجمالي
            const countPipeline = [
                {
                    $geoNear: {
                        key: 'location',   // ⚠️ إلزامي: فهرسا 2dsphere على location (القديم + geo_discover) — بدونه يرفض MongoDB الاستعلام
                        near: { type: 'Point', coordinates: [lng, lat] },
                        distanceField: 'distance',
                        maxDistance: maxDist,
                        query: filter,
                        spherical: true
                    }
                },
                { $count: 'total' }
            ];
            const countResult = await User.aggregate(countPipeline);
            totalUsers = countResult.length > 0 ? countResult[0].total : 0;

        } else {
            // بدون موقع — البحث العادي
            //
            // ⚠️ البحث بالاسم (regex غير مثبّت) كان يجلب **كل** المستخدمين النشطين (~78 ألف مستند) للعدّ
            //    ثم مرة أخرى للجلب: 1.2–1.6ث لاسم مثل «غزل» (23 نتيجة). الفهرس search_active_name
            //    {isActive, name} يفحص الأسماء داخله ويجلب المطابقين فقط (76ms) — لكن المخطِّط لا يختاره
            //    وحده، فيُفرض بـ hint. القياس على الإنتاج (١٩ نوفمبر): النتائج نفسها 20/20.
            //    للأسماء الشائعة جداً (آلاف النتائج) خطة الترتيب الافتراضية أسرع في الجلب — تُترك.
            const nameSearch = !!filter.name;
            const countOnce = async () => {
                if (!nameSearch) return User.countDocuments(filter);
                try { return await User.countDocuments(filter).hint(NAME_SEARCH_INDEX); }
                catch (_) { return User.countDocuments(filter); }      // قاعدة بلا الفهرس (تطوير)
            };
            // الصفحات التالية للبحث نفسه تعيد العدّ ذاته — يُحفظ دقيقتين
            totalUsers = sharedCountable
                ? await countSearch()
                : await cachedCount(countKey, countOnce, nameSearch ? 120 : 600);

            const findQuery = User.find(filter)
                .select('name email profileImage birthDate gender country bio isOnline isActive lastLogin verification.isVerified isPremium stealthMode showAge showCountry role nameStyle avatarFrame')
                .sort({ isOnline: -1, lastLogin: -1 })
                .limit(limitNum)
                .skip(skipNum)
                .lean();
            if (nameSearch && totalUsers <= NAME_SEARCH_HINT_MAX) findQuery.hint(NAME_SEARCH_INDEX);
            users = await findQuery;

            // إخفاء lastLogin للمتخفين + إخفاء العمر/الدولة حسب الإعداد + distance: null
            users = users.map(u => {
                const userObj = { ...u };
                userObj.lastActive = userObj.stealthMode ? null : userObj.lastLogin;
                if (userObj.showAge === false) userObj.birthDate = null;
                if (userObj.showCountry === false) userObj.country = null;
                delete userObj.lastLogin;
                delete userObj.stealthMode;
                delete userObj.showAge;
                delete userObj.showCountry;
                userObj.profileImage = getFullUrl(userObj.profileImage);
                userObj.nameStyle = publicNameStyle(userObj.nameStyle, userObj.isPremium);
                userObj.avatarFrame = publicAvatarFrame(userObj.avatarFrame, userObj.isPremium);
                userObj.isVerified = userObj.verification?.isVerified || false;
                delete userObj.verification;
                userObj.distance = null;
                userObj.distanceLabel = null;
                return exposeAdminRole(userObj);
            });
        }

        // ✅ حالة الإعجاب — استعلام واحد لكل الصفحة بدل N استعلامات، ليعرف
        //    التطبيق أي القلوب مملوءة عند رسم البطاقات.
        try {
            const Swipe = require('../../models/Swipe');
            const ids = users.map(u => u._id).filter(Boolean);
            if (ids.length) {
                const liked = await Swipe.find({
                    swiper: req.user._id,
                    swiped: { $in: ids },
                    type: { $in: ['like', 'superlike'] }
                }).select('swiped').lean();
                const likedSet = new Set(liked.map(s => String(s.swiped)));
                users = users.map(u => ({ ...u, isLiked: likedSet.has(String(u._id)) }));
            }
        } catch (likeErr) {
            // غير حرج: البحث يعمل بدون حالة الإعجاب، القلوب تظهر فارغة فقط
            console.error('تعذّر جلب حالة الإعجاب في البحث:', likeErr.message);
        }

        res.status(200).json({
            success: true,
            data: {
                users,
                page: pageNum,
                limit: limitNum,
                total: totalUsers
            }
        });

    } catch (error) {
        console.error('خطأ في البحث عن المستخدمين:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// ==========================================
// عرض بروفايل مستخدم
// ==========================================

// @route   GET /api/mobile/users/:id/profile
// @desc    جلب بيانات بروفايل مستخدم بالـ ID
// @access  Protected
router.get('/users/:id/profile', protect, async (req, res) => {
    try {
        const { id } = req.params;

        if (!id.match(/^[0-9a-fA-F]{24}$/)) {
            return res.status(400).json({ success: false, message: 'معرف المستخدم غير صالح' });
        }

        const user = await User.findById(id).select(
            'name profileImage photos birthDate gender country bio interests prompts userStatus nameStyle avatarFrame profileCover profileSong isOnline lastLogin isPremium premiumExpiresAt verification vipBadge location blockedUsers isActive selfHidden.active bannedWords suspension hidden createdAt stats showDistance acceptingRequests premiumOnlyRequests privacySettings stealthMode showAge showCountry role'
        ).lean();

        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // تحقق إذا الطالب محظور
        // ⚠️ رسالة محايدة عمداً: «لا يمكنك عرض هذا البروفايل» تُخبر المحظور
        //    أنه محظور، وهذا يدفع المضايِق لحساب جديد أو للتصعيد خارج التطبيق.
        //    نفس صياغة الحساب المحذوف/الموقوف حتى لا يميّز بين الحالات.
        if (user.blockedUsers && user.blockedUsers.some(blockedId => blockedId.toString() === req.user._id.toString())) {
            return res.status(403).json({
                success: false,
                code: 'ACCOUNT_UNAVAILABLE',
                message: 'هذا الحساب غير متاح'
            });
        }

        // ✅ مستخدم موقوف بشكل كامل → رجّع بيانات مقنّعة
        if (isUserFullyBanned(user)) {
            return res.json({
                success: true,
                data: {
                    user: {
                        _id: user._id,
                        name: user.selfHidden?.active ? 'مستخدم غير متاح' : 'مستخدم محظور',
                        ...(user.selfHidden?.active ? { isDeactivatedAccount: true } : {}),
                        profileImage: null,
                        photos: [],
                        bio: '',
                        isOnline: false,
                        isPremium: false,
                        isActive: false,
                        isSuspendedAccount: true,
                        verification: { isVerified: false, status: 'none' },
                        distance: null
                    }
                }
            });
        }

        // حساب المسافة إذا كلا المستخدمين لديهم موقع حقيقي (مو [0,0])
        let distance = null;
        if (
            req.user.location && req.user.location.coordinates &&
            user.location && user.location.coordinates &&
            (req.user.location.coordinates[0] !== 0 || req.user.location.coordinates[1] !== 0) &&
            (user.location.coordinates[0] !== 0 || user.location.coordinates[1] !== 0)
        ) {
            const [lng1, lat1] = req.user.location.coordinates;
            const [lng2, lat2] = user.location.coordinates;
            const R = 6371; // نصف قطر الأرض بالكيلومتر
            const dLat = (lat2 - lat1) * Math.PI / 180;
            const dLng = (lng2 - lng1) * Math.PI / 180;
            const a = Math.sin(dLat / 2) ** 2 +
                Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                Math.sin(dLng / 2) ** 2;
            distance = Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
        }

        // ✅ احترام إعداد showDistance — المستخدم اختار إخفاء المسافة في بروفايله
        if (user.showDistance === false) {
            distance = null;
        }

        // ✅ احترام إعداد showLastSeen + stealthMode — لو مخفي، نخفي lastLogin + isOnline
        const hidePresence = user.privacySettings?.showLastSeen === false || user.stealthMode === true;

        // ✅ احترام إعداد إخفاء العمر/الدولة — فقط عند عرض ملف شخص آخر (لا نُخفي عن صاحب الملف)
        const isOwn = String(user._id) === String(req.user._id);
        const hideAge = !isOwn && user.showAge === false;
        const hideCountry = !isOwn && user.showCountry === false;

        // ✅ يوم/شهر الميلاد فقط (بدون سنة) — يظهر حتى مع إخفاء العمر،
        //    لأن «إخفاء العمر» يخفي الرقم فقط لا تاريخ الميلاد والبرج.
        let birthDayMonth = null;
        if (user.birthDate) {
            const bd = new Date(user.birthDate);
            if (!isNaN(bd.getTime())) {
                birthDayMonth = { day: bd.getUTCDate(), month: bd.getUTCMonth() + 1 };
            }
        }

        // ✅ isPremium محسوب لحظياً — لا نرجع المخزن stale
        const nowDate = new Date();
        const userExpiresAt = user.premiumExpiresAt ? new Date(user.premiumExpiresAt) : null;
        const userIsPremiumValid = !!(user.isPremium && userExpiresAt && userExpiresAt > nowDate);

        // ✅ هل أعجب بي هذا المستخدم؟ (اهتمام متبادل)
        let likedYou = false;
        if (!isOwn) {
            const Swipe = require('../../models/Swipe');
            const theirLike = await Swipe.findOne({
                swiper: user._id,
                swiped: req.user._id,
                type: { $in: ['like', 'superlike'] }
            }).select('_id').lean();
            likedYou = !!theirLike;
        }

        // ✅ هل أعجبتُ أنا به؟ — بدونها يبدأ القلب فارغاً فيُرسل التطبيق إعجاباً
        //    مكرّراً (400) بدل الإلغاء.
        let isLiked = false;
        if (!isOwn) {
            const Swipe = require('../../models/Swipe');
            const myLike = await Swipe.findOne({
                swiper: req.user._id,
                swiped: user._id,
                type: { $in: ['like', 'superlike'] }
            }).select('_id').lean();
            isLiked = !!myLike;
        }

        const profileData = {
            _id: user._id,
            name: user.name,
            profileImage: getUserImage(user, 'original'),
            photos: user.photos && user.photos.length > 0
                ? user.photos.map(p => ({
                    original: getFullUrl(p.original),
                    medium: getFullUrl(p.medium),
                    thumbnail: getFullUrl(p.thumbnail),
                    order: p.order
                }))
                : [],
            birthDate: hideAge ? null : user.birthDate,
            birthDayMonth,
            gender: user.gender,
            country: hideCountry ? null : user.country,
            bio: user.bio,
            interests: user.interests || [],
            // 💬 أسئلة التعارف — الرد على جواب يبدأ طلب محادثة عادياً (حدوده وفلاتره)
            prompts: require('../../config/profilePrompts').serializePrompts(user.prompts),
            // 💭 الحالة تحت الاسم — null إن انتهت
            userStatus: require('../../utils/userStatus').publicStatus(user.userStatus),
            nameStyle: require('../../utils/nameStyle').publicNameStyle(user.nameStyle, user.isPremium),
            avatarFrame: publicAvatarFrame(user.avatarFrame, user.isPremium),
            // 🖼️ الغلاف + 📊 الأرقام (تصميم الملف الجديد) — الأرقام عدد فقط، بلا أسماء
            profileCover: require('../../utils/profileCover').publicCover(user.profileCover, userIsPremiumValid, getFullUrl),
            // ⚠️ «إخفاء الأرقام» في الخصوصية — صاحب الملف يراها دائماً
            profileStats: (isOwn || user.privacySettings?.showProfileStats !== false)
                ? await require('../../utils/profileStats').profileStats(user._id).catch(() => null)
                : null,
            profileSong: require('../../utils/profileSong').publicSong(user.profileSong, userIsPremiumValid),
            // 🤝 الأصدقاء المشتركون — لملف الآخرين فقط
            mutualFriends: isOwn ? null : await require('../../utils/mutualFriends').mutualFriends(req.user._id, user._id, getFullUrl).catch(() => null),
            // ⏱️ «يردّ عادةً خلال…» — لا لمن يخفي حضوره
            replySpeed: hidePresence ? null : await require('../../utils/replySpeed').replySpeed(user._id).catch(() => null),
            isOnline: hidePresence ? false : user.isOnline,
            lastLogin: hidePresence ? null : user.lastLogin,
            isPremium: userIsPremiumValid,
            isActive: user.isActive,
            verification: {
                isVerified: user.verification?.isVerified || false,
                status: user.verification?.status || 'none'
            },
            distance,
            // ✅ حقول محسوبة للملف الشخصي
            joinDate: user.createdAt,
            // ✅ البرج وعيد الميلاد لا يتأثران بإخفاء العمر — الرقم فقط هو المخفي
            zodiacSign: getZodiacSign(user.birthDate),
            userRank: computeUserRank(user),
            isBirthdayToday: isBirthdayToday(user.birthDate),
            hasVipBadge: hasVipBadge(user),
            vipBadgeSource: getVipBadgeSource(user),
            // ✅ إعدادات الخصوصية للعرض الشرطي في iOS (تعطيل زر الإرسال مسبقاً)
            acceptingRequests: user.acceptingRequests !== false, // افتراضي true
            premiumOnlyRequests: user.premiumOnlyRequests === true,
            likedYou,
            isLiked,
            // شارة الحساب الرسمي: role يُرسَل للمشرفين وحدهم (كالبحث والاكتشاف)
            ...((user.role === 'admin' || user.role === 'superadmin') ? { role: user.role } : {})
        };

        // ✅ إخفاء الحساب — العميل يبلر الصورة ويخفي الاسم لمن ليس المستخدم نفسه
        const isOwnProfile = String(user._id) === String(req.user._id);
        const hiddenActive = !!(user.hidden?.isHidden) &&
            (!user.hidden.hiddenUntil || new Date(user.hidden.hiddenUntil) > new Date());
        if (hiddenActive && !isOwnProfile) {
            profileData.isHidden = true;
            profileData.hiddenLabel = 'مستخدم مخفي';
        }

        res.json({ success: true, data: { user: profileData } });
    } catch (err) {
        console.error('خطأ في جلب البروفايل:', err);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// ==========================================
// نظام زيارات البروفايل
// ==========================================

// @route   POST /api/mobile/profile-views
// @desc    تسجيل زيارة بروفايل
// @access  Protected
router.post('/profile-views', protect, async (req, res) => {
    try {
        const { viewedUserId } = req.body;
        const viewerId = req.user._id;

        if (!viewedUserId) {
            return res.status(400).json({ success: false, message: 'معرف المستخدم مطلوب' });
        }

        if (viewedUserId === viewerId.toString()) {
            return res.status(400).json({ success: false, message: 'لا يمكن تسجيل زيارة لنفسك' });
        }

        // التحقق من وجود المستخدم
        const viewedUser = await User.findById(viewedUserId).lean();
        if (!viewedUser) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // 🚫 الحظر — لا تُسجَّل زيارة بأي اتجاه (كان المحظور يظهر في شاشة الزوّار)
        const blockState = await getBlockState(viewerId, viewedUserId);
        if (blockState.blocked) {
            return res.json({ success: true, message: 'الزيارة غير مسجلة' });
        }

        // لا تسجل زيارة مكررة خلال 24 ساعة
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const existingView = await ProfileView.findOne({
            viewer: viewerId,
            viewed: viewedUserId,
            createdAt: { $gte: twentyFourHoursAgo }
        }).lean();

        if (existingView) {
            return res.json({ success: true, message: 'الزيارة مسجلة مسبقاً' });
        }

        // إنشاء زيارة جديدة
        const isHidden = req.user.stealthMode || false;
        const profileView = await ProfileView.create({
            viewer: viewerId,
            viewed: viewedUserId,
            isHidden
        });

        // إرسال Socket event في الوقت الحقيقي (فقط لو الزيارة مش مخفية)
        if (!isHidden && global.io) {
            global.io.to(`user:${viewedUserId}`).emit('profile-viewed', {
                viewer: {
                    _id: req.user._id,
                    name: req.user.name,
                    profileImage: getFullUrl(req.user.profileImage),
                    isPremium: req.user.isPremium || false,
                    isVerified: req.user.verification?.isVerified || false
                },
                createdAt: profileView.createdAt
            });
        }

        // ✅ إشعار الزيارة — باسم الزائر وصورته للجميع (قرار منتج 2026-09-07).
        // كان المجاني يتلقّى صيغة مبهمة «شاب من X زار ملفك» بلا اسم؛ صار الاسم يظهر
        // للكل في الإشعار، بينما تبقى **قائمة الزوّار** الكاملة ميزة Premium
        // (`locked` يُبقي القفل على الشاشة لا على الإشعار).
        const nowDate = new Date();
        const viewedIsPremiumActive = !!(viewedUser.isPremium &&
            viewedUser.premiumExpiresAt &&
            new Date(viewedUser.premiumExpiresAt) > nowDate);

        if (!isHidden) {
            try {
                const Notification = require('../../models/Notification');
                const pushService = require('../../services/pushNotificationService');

                const viewerName = req.user.name || 'مستخدم';
                const verb = req.user.gender === 'female' ? 'زارت' : 'زار';
                const viewerImage = getFullUrl(req.user.profileImage) || '';
                const title = '👀 زيارة جديدة لملفك';
                const body = `${viewerName} ${verb} ملفك الشخصي`;

                // in-app: مرة واحدة هنا — pushService لا يحفظ (saveToDb=false) وإلا تكرّر الصفّ
                await Notification.create({
                    title, body,
                    type: 'profile_view',
                    sender: req.user._id,
                    recipients: 'specific',
                    targetUsers: [viewedUserId],
                    data: {
                        viewerId: String(req.user._id),
                        viewerName,
                        viewerAvatar: viewerImage,
                        isPremium: !!req.user.isPremium,
                        isVerified: !!req.user.verification?.isVerified,
                        locked: !viewedIsPremiumActive,
                        requiresPremium: !viewedIsPremiumActive
                    },
                    status: 'sent',
                    sentAt: new Date()
                });

                // push (fail-silent) — senderImage تُظهر صورة الزائر كأيقونة كبيرة على أندرويد وiOS
                pushService.sendNotificationToUser(String(viewedUserId), {
                    title, body
                }, {
                    type: 'profile_view',
                    locked: viewedIsPremiumActive ? '0' : '1',
                    viewerId: String(req.user._id),
                    senderId: String(req.user._id),
                    senderName: viewerName,
                    senderImage: viewerImage
                }, false).catch(() => {});
            } catch (notifErr) {
                console.error('profile-view notify error:', notifErr.message);
            }
        }

        res.json({ success: true, message: 'تم تسجيل الزيارة' });
    } catch (error) {
        console.error('خطأ في تسجيل زيارة البروفايل:', error);
        res.status(500).json({ success: false, message: 'فشل في تسجيل الزيارة' });
    }
});

// @route   GET /api/mobile/profile-views
// @desc    من شاف بروفايلي
// @access  Protected
router.get('/profile-views', protect, async (req, res) => {
    try {
        const { page = 1, limit = 20 } = req.query;
        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);

        // 🚫 استبعد المحظورين بالاتجاهين — زيارة سابقة للحظر يجب ألا تظهر بعده
        const blockedMeIds = await User.distinct('_id', { blockedUsers: req.user._id });
        const excludedViewers = [
            ...(req.user.blockedUsers || []),
            ...blockedMeIds
        ];

        const viewsBaseFilter = {
            viewed: req.user._id,
            isHidden: false,
            viewer: { $nin: excludedViewers }
        };

        const totalViews = await ProfileView.countDocuments(viewsBaseFilter);

        const isPremium = req.user.isPremium && req.user.premiumExpiresAt > new Date();

        if (isPremium) {
            // المشترك: يشوف التفاصيل
            const views = await ProfileView.find(viewsBaseFilter)
                .populate('viewer', 'name profileImage country birthDate showAge isOnline lastLogin isPremium verification.isVerified isActive selfHidden.active bannedWords.isBanned suspension.isSuspended suspension.level')
                .sort({ createdAt: -1 })
                .limit(limitNum)
                .skip((pageNum - 1) * limitNum)
                .lean();

            res.json({
                success: true,
                data: {
                    totalViews,
                    // ✅ نتجاهل الزيارات التي حُذف صاحبها (viewer = null بعد populate)
                    // وإلا كان v.viewer._id يرمي خطأ → 500 → القائمة تظهر فارغة للمشترك
                    views: views
                        .filter(v => v.viewer)
                        .map(v => {
                            // مخفي/محظور ← «مستخدم غير متاح» بلا صورة
                            if (isUserFullyBanned(v.viewer)) {
                                const hidden = v.viewer.selfHidden?.active === true;
                                return {
                                    viewer: {
                                        _id: v.viewer._id,
                                        name: hidden ? 'مستخدم غير متاح' : 'مستخدم محظور',
                                        profileImage: null,
                                        country: null,
                                        isVerified: false,
                                        isSuspendedAccount: true,
                                        ...(hidden ? { isDeactivatedAccount: true } : {})
                                    },
                                    createdAt: v.createdAt
                                };
                            }
                            const img = getFullUrl(v.viewer.profileImage);
                            const bd = v.viewer.birthDate ? new Date(v.viewer.birthDate) : null;
                            const age = bd && v.viewer.showAge !== false
                                ? Math.floor((Date.now() - bd.getTime()) / (365.25 * 24 * 3600 * 1000))
                                : null;
                            return {
                                viewer: {
                                    _id: v.viewer._id,
                                    name: v.viewer.name,
                                    profileImage: img,
                                    avatar: img,   // ⚠️ التطبيق يقرأ avatar (ExploreCard) — بدونه لا تظهر الصور
                                    country: v.viewer.country,
                                    age,
                                    isOnline: !!v.viewer.isOnline,
                                    isPremium: !!v.viewer.isPremium,
                                    isVerified: v.viewer.verification?.isVerified || false
                                },
                                createdAt: v.createdAt
                            };
                        }),
                    page: pageNum,
                    totalPages: Math.ceil(totalViews / limitNum),
                    isPremiumRequired: false
                }
            });
        } else {
            // المجاني: عدد فقط + بيانات مخفية
            const views = await ProfileView.find(viewsBaseFilter)
                .sort({ createdAt: -1 })
                .limit(3)
                .lean();

            res.json({
                success: true,
                data: {
                    totalViews,
                    views: views.map(v => ({
                        viewer: { _id: null, name: null, profileImage: null, country: null },
                        createdAt: v.createdAt
                    })),
                    page: 1,
                    totalPages: 1,
                    isPremiumRequired: true
                }
            });
        }
    } catch (error) {
        console.error('خطأ في جلب زيارات البروفايل:', error);
        res.status(500).json({ success: false, message: 'فشل في جلب الزيارات' });
    }
});

// ==========================================
// Activity Stats + Streak — البطاقة في شاشة "ملفي"
// ==========================================

// @route   GET /api/mobile/stats
// @desc    إحصائيات نشاط المستخدم (زوار/إعجابات/محادثات + streak)
// @access  Protected
router.get('/stats', protect, async (req, res) => {
    try {
        const userId = req.user._id;
        const { updateUserStreak } = require('../../utils/streakHelper');

        // ✅ تحديث streak تلقائياً عند طلب الإحصائيات
        // (هذا الـ endpoint يُستدعى عند فتح شاشة الملف الشخصي)
        const user = await User.findById(userId).select('streak blockedUsers');
        const streakStatus = await updateUserStreak(user);

        // قائمة المحظورين بالاتجاهين — لاستبعادهم من العدّ (اتساقاً مع القوائم نفسها)
        const blockedMeIds = await User.distinct('_id', { blockedUsers: userId });
        const blockedIds = [
            ...(user.blockedUsers || []),
            ...blockedMeIds
        ];

        // عدّ ثلاثة بالتوازي
        const [visitorsCount, likesCount, conversationsCount] = await Promise.all([
            // 👁️ زوار البروفايل (غير المخفيين، غير المحظورين)
            ProfileView.countDocuments({
                viewed: userId,
                isHidden: { $ne: true },
                viewer: { $nin: blockedIds }
            }),

            // 💕 الإعجابات (Super Likes المستلمة، غير المحظورين)
            SuperLike.countDocuments({
                receiver: userId,
                sender: { $nin: blockedIds }
            }),

            // 💬 المحادثات النشطة (status=accepted، غير مخفية)
            Conversation.countDocuments({
                participants: userId,
                status: 'accepted',
                isActive: true,
                'hiddenFor.user': { $ne: userId }
            })
        ]);

        res.json({
            success: true,
            data: {
                visitors: visitorsCount,
                likes: likesCount,
                conversations: conversationsCount,
                streak: {
                    current: streakStatus.current,
                    longest: streakStatus.longest,
                    increased: streakStatus.increased,  // اليوم زادت؟ (لـ celebration animation في iOS)
                    reset: streakStatus.reset            // اليوم انكسرت سلسلة سابقة؟
                }
            }
        });
    } catch (error) {
        console.error('خطأ في جلب الإحصائيات:', error);
        res.status(500).json({ success: false, message: 'فشل في جلب الإحصائيات' });
    }
});

// @route   GET /api/mobile/violations-history
// @desc    سجل مخالفات المستخدم
// @access  Private
router.get('/violations-history', protect, async (req, res) => {
    try {
        const Violation = require('../../models/Violation');
        const raw = await Violation.find({ user: req.user._id })
            .sort({ createdAt: -1 }).limit(50).lean();

        // ✅ إخفاء جزئي لنص الدليل (الكلمة المكتشفة) — أول/آخر حرف فقط
        const maskWord = (w) => {
            const s = (w || '').toString().trim();
            if (!s) return null;
            if (s.length <= 2) return '*'.repeat(s.length);
            return s[0] + '*'.repeat(Math.max(s.length - 2, 1)) + s[s.length - 1];
        };

        const violations = raw.map(v => ({
            _id: v._id,
            type: v.type,
            reason: v.reason,
            action: v.action,
            escalationLevel: v.escalationLevel,
            source: v.source,
            // كلمة الدليل مُقنَّعة فقط (لا نكشف النص الكامل)
            maskedEvidence: maskWord(v.evidence?.text),
            createdAt: v.createdAt
        }));

        res.json({ success: true, data: { violations } });
    } catch (error) {
        // إذا لم يكن نموذج Violation موجوداً بعد، أرجع قائمة فارغة
        console.error('violations-history error:', error);
        res.json({ success: true, data: { violations: [] } });
    }
});

// @route   GET /api/mobile/account-standing
// @desc    حالة الحساب: المخالفات + التصعيد + التقييد + الاسترداد (شفافية للمستخدم)
// @access  Private
router.get('/account-standing', protect, async (req, res) => {
    try {
        const {
            SOFT_THRESHOLD, HARD_THRESHOLD, LOCK_DECAY_DAYS,
            SUSPENSION_DURATION_DAYS, LOCK_LADDER_MINUTES, formatDurationArabic
        } = require('../../utils/externalPromotionDetector');

        const u = req.user;
        const now = Date.now();
        const ep = u.externalPromo || {};
        const violations = ep.violations || 0;
        const lockCount = ep.lockCount || 0;

        // التقييد الحالي
        const restrictedUntil = u.restrictions?.messagingRestrictedUntil;
        const isRestricted = !!(u.restrictions?.messagingRestricted &&
            restrictedUntil && new Date(restrictedUntil).getTime() > now);
        // المتبقّي بالدقائق هو القيمة الدقيقة الآن بعد أن صار السُلّم يبدأ بـ 10 دقائق.
        // hoursLeft يبقى للتوافق مع نسخ التطبيق المنشورة التي تقرأه، ومُقرَّب لأعلى
        // كي لا يظهر «0 ساعة» لقفل بالدقائق — واجهة التطبيق تفضّل العدّاد الحيّ من until.
        const restrictionMinutesLeft = isRestricted
            ? Math.max(1, Math.ceil((new Date(restrictedUntil).getTime() - now) / 60000))
            : 0;
        const restrictionHoursLeft = isRestricted
            ? Math.max(1, Math.ceil(restrictionMinutesLeft / 60))
            : 0;

        // التعليق الحالي
        const suspendedUntil = u.suspension?.suspendedUntil;
        const isSuspended = !!(u.suspension?.isSuspended &&
            (!suspendedUntil || new Date(suspendedUntil).getTime() > now));

        // الحالة العامة
        let standing = 'good';
        if (isSuspended) standing = 'suspended';
        else if (isRestricted) standing = 'restricted';
        else if (violations >= SOFT_THRESHOLD - 1) standing = 'warning';

        // الاسترداد: lockCount يتصفّر بعد 90 يوماً من آخر قفل
        let daysUntilLockReset = null;
        if (lockCount > 0 && ep.lastLockAt) {
            const resetAt = new Date(ep.lastLockAt).getTime() + LOCK_DECAY_DAYS * 86400000;
            daysUntilLockReset = Math.max(0, Math.ceil((resetAt - now) / 86400000));
        }

        // سُلّم التصعيد — يُبنى من LOCK_LADDER_MINUTES نفسه لا مكتوباً يدوياً،
        // فأي تعديل على المدد ينعكس هنا تلقائياً بدل أن تتناقض الشاشة مع الواقع.
        const SUSPENSION_MINUTES = SUSPENSION_DURATION_DAYS * 24 * 60;
        const ladder = LOCK_LADDER_MINUTES.map((minutes, i) => {
            const isSuspension = minutes >= SUSPENSION_MINUTES;
            return {
                step: i + 1,
                label: `${isSuspension ? 'تعليق الحساب' : 'تقييد المراسلة'} ${formatDurationArabic(minutes)}`,
                minutes,
                hours: Math.ceil(minutes / 60)
            };
        });
        // الخطوة التالية = lockCount + 1
        const nextStep = Math.min(lockCount + 1, ladder.length);

        // ✅ قابلية المراجعة: مخالفات الصور الإباحية/الجنسية والأسماء المخالفة
        //    غير قابلة للمراجعة. الترويج الخارجي قابل للمراجعة.
        const reasonText = [
            u.restrictions?.restrictionReason,
            u.restrictions?.photoBlockedReason,
            u.restrictions?.nameBlockedReason,
            u.suspension?.reason
        ].filter(Boolean).join(' | ');
        const NON_REVIEWABLE = /إباح|اباح|جنس|عاري|عري|صورة? ?مخالف|صور ?مخالف|اسم ?(مخالف|غير ?لائق)|nudity|porn|sexual|explicit|nsfw/i;
        const photoOrNameBlocked = !!(u.restrictions?.photoBlocked || u.restrictions?.nameBlocked);
        const reviewable = u.restrictions?.restrictionReason === 'external_promotion'
            ? true
            : !(photoOrNameBlocked || NON_REVIEWABLE.test(reasonText));

        res.json({
            success: true,
            data: {
                standing,                         // good | warning | restricted | suspended
                violations,
                softThreshold: SOFT_THRESHOLD,    // 5
                hardThreshold: HARD_THRESHOLD,    // 10
                lockCount,
                reviewable,                       // هل يمكن طلب مراجعة لهذا الإجراء؟
                nonReviewableNote: 'مخالفات الصور الإباحية أو الجنسية والأسماء المخالفة غير قابلة للمراجعة.',
                restriction: {
                    active: isRestricted,
                    hoursLeft: restrictionHoursLeft,
                    minutesLeft: restrictionMinutesLeft,
                    until: restrictedUntil || null,
                    reason: u.restrictions?.restrictionReason || null
                },
                suspension: {
                    active: isSuspended,
                    until: suspendedUntil || null
                },
                decay: {
                    lockDecayDays: LOCK_DECAY_DAYS,   // 90
                    daysUntilLockReset                 // أيام حتى تصفير عدّاد التقييدات
                },
                escalation: {
                    currentLockCount: lockCount,
                    nextStep,
                    ladder
                }
            }
        });
    } catch (error) {
        console.error('account-standing error:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/mobile/config/promo-keywords
// @desc    جلب أنماط الترويج الخارجي الديناميكية
// @access  Private
router.get('/config/promo-keywords', protect, async (req, res) => {
    try {
        const Settings = require('../../models/Settings');
        const settings = await Settings.getSettings();
        res.json({ success: true, data: { keywords: settings.promoKeywords || [] } });
    } catch (error) {
        console.error('promo-keywords error:', error);
        res.json({ success: true, data: { keywords: [] } });
    }
});

// @route   GET /api/mobile/config/ads
// @desc    إعدادات الإعلانات المكافئة — التطبيق يقرأها ليعرف: هل يعرض أزرار "شاهد إعلان"،
//          وأي Ad Unit / App ID يستخدم حسب المنصّة، وهل يستخدم معرّفات الاختبار.
// @access  Private
router.get('/config/ads', protect, async (req, res) => {
    // إعداد افتراضي آمن عند أي خطأ (الإعلانات معطّلة)
    const fallback = { enabled: false, provider: 'admob', useTestAds: false, admobAppId: '', rewardedAdUnitId: '' };
    try {
        const Settings = require('../../models/Settings');
        const settings = await Settings.getSettings();
        const a = settings.ads || {};

        // اختيار المعرّفات حسب منصّة المستخدم (fallback: iOS)
        const platform = (req.user?.deviceInfo?.platform || req.query.platform || 'ios').toString().toLowerCase();
        const isAndroid = platform.includes('android');

        res.json({
            success: true,
            data: {
                enabled: Boolean(a.enabled),
                provider: a.provider || 'admob',
                useTestAds: Boolean(a.useTestAds),
                admobAppId: isAndroid ? (a.admobAppIdAndroid || '') : (a.admobAppIdIOS || ''),
                rewardedAdUnitId: isAndroid ? (a.rewardedAdUnitAndroid || '') : (a.rewardedAdUnitIOS || '')
            }
        });
    } catch (error) {
        console.error('config/ads error:', error);
        res.json({ success: true, data: fallback });
    }
});

module.exports = router;
