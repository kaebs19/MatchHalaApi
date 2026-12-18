// HalaChat Dashboard - User Model
// نموذج المستخدم في قاعدة البيانات

const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const userSchema = new mongoose.Schema({
    name: {
        type: String,
        required: [true, 'الاسم مطلوب'],
        trim: true,
        minlength: [2, 'الاسم يجب أن يكون حرفين على الأقل']
    },
    email: {
        type: String,
        required: [true, 'البريد الإلكتروني مطلوب'],
        unique: true,
        lowercase: true,
        trim: true,
        match: [/^\S+@\S+\.\S+$/, 'البريد الإلكتروني غير صحيح']
    },
    password: {
        type: String,
        required: false, // غير مطلوبة للتسجيل عبر Google/Apple
        minlength: [6, 'كلمة المرور يجب أن تكون 6 أحرف على الأقل'],
        select: false // لا نرجع كلمة المرور في الاستعلامات العادية
    },
    role: {
        type: String,
        enum: ['admin', 'user'],
        default: 'user'
    },
    isActive: {
        type: Boolean,
        default: true
    },
    // 🙈 إخفاء الحساب بطلب صاحبه (بديل الحذف): isActive=false فيختفي من كل مكان، والطرف الآخر يرى
    //    «حساب غير متاح» لا «محظور». يعود كما كان بتسجيل الدخول (reactivateSelfHidden في routes/auth.js).
    selfHidden: {
        active: { type: Boolean, default: false },
        at: { type: Date, default: null },
        reactivatedAt: { type: Date, default: null }
    },
    lastLogin: {
        type: Date
    },
    isOnline: {
        type: Boolean,
        default: false
    },
    // ✅ Streak — أيام متواصلة بفتح التطبيق
    streak: {
        current: { type: Number, default: 0 },     // العداد الحالي
        longest: { type: Number, default: 0 },     // أطول streak في تاريخ المستخدم
        lastActiveDate: { type: Date, default: null } // آخر يوم نشاط (00:00:00 UTC)
    },
    // حقول إعادة تعيين كلمة المرور
    resetPasswordToken: {
        type: String,
        select: false
    },
    resetPasswordExpire: {
        type: Date,
        select: false
    },
    // حقول تغيير البريد الإلكتروني (رمز تحقق يُرسَل للبريد الجديد)
    pendingEmail: {
        type: String,
        select: false
    },
    emailChangeToken: {
        type: String,
        select: false
    },
    emailChangeExpire: {
        type: Date,
        select: false
    },
    // حقول الملف الشخصي
    profileImage: {
        type: String,
        default: null
    },
    // صور بأحجام متعددة (thumbnail, medium, original)
    photos: [{
        original: { type: String },
        medium: { type: String },
        thumbnail: { type: String },
        order: { type: Number, default: 0 }
    }],
    birthDate: {
        type: Date,
        default: null
    },
    gender: {
        type: String,
        enum: ['male', 'female', null],
        default: null
    },
    country: {
        type: String,
        default: null,
        trim: true
    },
    bio: {
        type: String,
        default: null,
        maxlength: [500, 'النبذة يجب أن لا تتجاوز 500 حرف']
    },
    bioStatus: {
        status: { type: String, enum: ['active', 'normal', 'banned'], default: 'active' },
        originalBio: { type: String, default: null },
        reason: { type: String, default: null },
        bannedAt: { type: Date, default: null }
    },
    interests: [{
        type: String,
        trim: true
    }],
    // 💬 أسئلة التعارف (config/profilePrompts.js) — حتى 3، الجواب ≤150 بعد الفلاتر
    prompts: {
        type: [new mongoose.Schema({
            key: { type: String, required: true },
            answer: { type: String, maxlength: 150 }
        }, { _id: false })],
        default: undefined
    },
    // 💭 حالة المستخدم (utils/userStatus.js): نصّ ≤60 + إيموجي، 24س أو دائمة (expiresAt null)
    //    ⚠️ ليست `status` — الاسم مستعمل داخل حقول أخرى (bioStatus.status…) وفي نماذج التطبيق
    userStatus: {
        type: new mongoose.Schema({
            text: { type: String, maxlength: 120, default: '' },
            emoji: { type: String, maxlength: 16, default: '' },
            expiresAt: { type: Date, default: null },
            updatedAt: { type: Date }
        }, { _id: false }),
        default: undefined
    },
    // ✨ مظهر الاسم (utils/nameStyle.js): معرّفات جاهزة — مكوّنات هلا+ تُسقط عند القراءة لغير المشترك
    nameStyle: {
        type: new mongoose.Schema({
            bg: String, shape: String, color: String, weight: String, deco: String
        }, { _id: false }),
        default: undefined
    },
    // 🖼️ إطار الصورة (utils/avatarFrame.js): معرّف — إطارات هلا+ تُسقط عند القراءة لغير المشترك
    avatarFrame: { type: String, default: undefined },
    // 🖼️ غلاف الملف (utils/profileCover.js): جاهز مجاني (معرّف خلفية) أو صورة لهلا+ — الصورة تُسقط عند القراءة لغير المشترك
    profileCover: {
        type: new mongoose.Schema({ preset: String, photo: String, animated: Boolean, updatedAt: Date }, { _id: false }),
        default: undefined
    },
    // 🎵 أغنية الملف (utils/profileSong.js) — هلا+، بيانات iTunes Lookup وحدها
    profileSong: {
        type: new mongoose.Schema({ trackId: String, title: String, artist: String, artwork: String, preview: String, url: String, setAt: Date }, { _id: false }),
        default: undefined
    },
    // نوع التسجيل (app, google, apple, facebook)
    authProvider: {
        type: String,
        enum: ['app', 'google', 'apple', 'facebook'],
        default: 'app'
    },
    // معرفات التسجيل الخارجية
    googleId: {
        type: String,
        default: null,
        sparse: true
    },
    appleId: {
        type: String,
        default: null,
        sparse: true
    },
    facebookId: {
        type: String,
        default: null,
        sparse: true
    },
    // Device Token للإشعارات (APNs)
    deviceToken: {
        type: String,
        default: null
    },
    // FCM Token للإشعارات (Firebase Cloud Messaging)
    fcmToken: {
        type: String,
        default: null
    },
    // معلومات الجهاز
    deviceInfo: {
        platform: { type: String, default: null },
        osVersion: { type: String, default: null },
        appVersion: { type: String, default: null },
        deviceModel: { type: String, default: null },  // iPhone 15 Pro, etc.
        language: { type: String, default: null }       // ar, en
    },

    // ✅ بصمة الجهاز (Anti-Abuse)
    deviceFingerprint: { type: String, default: null, select: false },
    keychainToken: { type: String, default: null, select: false },
    vendorId: { type: String, default: null, select: false },
    deviceDetails: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
    // ✅ آخر تحديث للبصمة (لمعرفة إذا المستخدم على النسخة المحدّثة)
    lastFingerprintUpdate: { type: Date, default: null },

    // معلومات الشبكة والموقع التفصيلي
    city: { type: String, default: null },
    lastIP: { type: String, default: null, select: false },
    // 🕵️ من أين أُنشئ الحساب (للربط بين حسابات المستغلّين — التسجيل بالبريد لم يكن يحفظ IP)
    signupMeta: {
        ip: { type: String, default: null },
        userAgent: { type: String, default: null },
        source: { type: String, default: null },   // ios | android | web | unknown
        at: { type: Date, default: null }
    },

    // سجل تسجيل الدخول (آخر 20 دخول)
    loginHistory: [{
        ip: String,
        country: String,
        city: String,
        deviceModel: String,
        platform: String,
        appVersion: String,
        loginAt: { type: Date, default: Date.now }
    }],
    // إعدادات الخصوصية
    privacySettings: {
        // إخفاء الملف الشخصي: public (للجميع), contacts (جهات الاتصال فقط), private (مخفي)
        profileVisibility: {
            type: String,
            enum: ['public', 'contacts', 'private'],
            default: 'public'
        },
        // 📊 إظهار أرقام الملف (الأصدقاء والإعجابات) للآخرين
        showProfileStats: { type: Boolean, default: true },
        // إخفاء آخر ظهور
        showLastSeen: {
            type: Boolean,
            default: true
        },
        // صوت الإشعارات
        notificationSound: {
            type: Boolean,
            default: true
        },
        // ✅ عدم الإزعاج — ساعات هادئة
        doNotDisturb: {
            enabled: { type: Boolean, default: false },
            startHour: { type: Number, default: 23 },  // 11 PM
            startMinute: { type: Number, default: 0 },
            endHour: { type: Number, default: 7 },     // 7 AM
            endMinute: { type: Number, default: 0 }
        },
        // ✅ Premium: قراءة سرية — لا يخبر المرسل
        invisibleRead: { type: Boolean, default: false },
        // 👥 من يستطيع إرسال طلب صداقة لي؟
        // everyone (الجميع) | contacts (من لديهم محادثة مقبولة معي) | nobody (لا أحد)
        friendRequests: {
            type: String,
            enum: ['everyone', 'contacts', 'nobody'],
            default: 'everyone'
        },
        // 👥 إشعار أصدقائي عند اتصالي (friend:online)
        notifyFriendsOnline: { type: Boolean, default: true },
        // ✅ Sensitive Content (Phase 1) — السماح بكشف المحتوى الحساس
        // default: false (الفلتر مفعّل للجميع)
        allowSensitiveContent: { type: Boolean, default: false },
        // متى فعّل المستخدم الإعداد (للسجل القانوني)
        sensitiveContentEnabledAt: { type: Date, default: null }
    },
    // ✅ تفضيلات الإشعارات (Push) — تخصيص لكل فئة
    // الأنواع الحرجة (تحذيرات/أمان/إيقاف الحساب) تبقى مفعّلة دائماً ولا تتأثر بهذه الإعدادات
    notificationPreferences: {
        // الكتم الكامل لكل إشعارات الـ push (مفتاح رئيسي)
        pushEnabled: { type: Boolean, default: true },
        // تلقّي دعوات المحادثة (طلبات + قبول + تذكير)
        invitations: { type: Boolean, default: true },
        // الرسائل الجديدة
        messages: { type: Boolean, default: true },
        // نصّ الرسالة ظاهر في الإشعار (الافتراضي مخفيّ: «رسالة جديدة»)
        messageText: { type: Boolean, default: false },
        // زيارة جديدة للملف الشخصي
        profileVisits: { type: Boolean, default: true },
        // تنبيهات التطبيق (إعلانات + بث + نظام)
        appAlerts: { type: Boolean, default: true },
        // 📸 القصص — القيم الافتراضية ومنطق القرار في config/notificationPreferences.js
        storyReplies: { type: Boolean, default: true },
        storyReactions: { type: String, enum: ['all', 'digest', 'off'], default: 'all' },
        storyScreenshots: { type: Boolean, default: true },
        friendStories: { type: Boolean, default: false },
        storyExpiryReminder: { type: Boolean, default: true },
        // ❤️ الإعجابات والتطابق
        matches: { type: Boolean, default: true },
        superLikes: { type: Boolean, default: true },
        likes: { type: String, enum: ['all', 'digest', 'off'], default: 'digest' },
        // 👀 الزيارات (profileVisits القديم يبقى متّسقاً معه)
        visits: { type: String, enum: ['all', 'digest', 'off'], default: 'digest' },
        // نمط الوصول لكل قسم: بصوت / بهدوء (interruption-level: passive) / إيقاف
        delivery: {
            stories: { type: String, enum: ['sound', 'quiet', 'off'], default: 'sound' },
            likes: { type: String, enum: ['sound', 'quiet', 'off'], default: 'sound' },
            visits: { type: String, enum: ['sound', 'quiet', 'off'], default: 'sound' }
        }
    },
    // 🧾 عدّادات الملخّص الدوري — ما أُجِّل لمن اختار «ملخّص» (utils/notificationDigest.js)
    // pendingSince يُحذف ($unset) بعد الإرسال لا يُصفَّر: $min يتجاهل الحقل إن كان null
    notificationDigest: {
        reactions: { type: Number },
        likes: { type: Number },
        visits: { type: Number },
        loud: { type: Boolean }, // أيّ حدث مؤجَّل من قسم «بصوت» ← الملخّص بصوت، وإلا بهدوء
        pendingSince: { type: Date },
        lastSentAt: { type: Date }
    },
    // قائمة المستخدمين المحظورين
    blockedUsers: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }],
    // 👥 أصدقاء مثبتون (يظهرون أعلى قوائم الأصدقاء — تثبيت عام)
    pinnedFriends: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }],
    // قائمة المحادثات المكتومة
    mutedConversations: [{
        conversationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Conversation'
        },
        mutedUntil: {
            type: Date,
            default: null // null = مكتوم للأبد
        }
    }],
    // ============ Premium Features ============

    // الاشتراك المميز
    isPremium: { type: Boolean, default: false },
    premiumPlan: {
        type: String,
        enum: ['weekly', 'monthly', 'quarterly', null],
        default: null
    },
    // ✅ Premium: لون اسم مخصص (hex)
    customNameColor: { type: String, default: null },
    premiumExpiresAt: { type: Date, default: null },
    // 🎁 هلا+ ممنوح من لوحة التحكم (لا من المتجر) — آخر منح + السجلّ
    premiumGrant: {
        active: { type: Boolean, default: false },
        by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        byName: { type: String, default: null },
        at: { type: Date, default: null },
        until: { type: Date, default: null },
        reason: { type: String, default: null },
        history: [{
            _id: false,
            action: { type: String, enum: ['grant', 'extend', 'revoke'] },
            by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            byName: String,
            at: Date,
            until: Date,
            reason: String
        }]
    },

    // بيانات StoreKit 2 (Apple)
    subscriptionTransactionId: { type: String, default: null },
    subscriptionOriginalTransactionId: { type: String, default: null },
    // كيف تحقّق السيرفر من آخر شراء أبل: jws (توقيع StoreKit 2) | api (App Store Server API) | legacy (بلا تحقق — نسخ قديمة)
    subscriptionVerification: { type: String, enum: ['jws', 'api', 'legacy', null], default: null },

    // مزوّد الاشتراك ('apple' | 'google')
    subscriptionProvider: {
        type: String,
        enum: ['apple', 'google', null],
        default: null
    },
    // Google Play: purchaseToken الحالي (للتحقق وإعادة الفحص ومنع المشاركة بين الحسابات)
    googlePurchaseToken: { type: String, default: null },

    // الموقع الجغرافي (GeoJSON)
    location: {
        type: { type: String, enum: ['Point'], default: 'Point' },
        coordinates: { type: [Number], default: [0, 0] } // [longitude, latitude]
    },

    // ── الموقع في لوحة التحكم ─────────────────────────────────────
    // مصدران متكاملان: GPS دقيق لمن منح الإذن، و IP يغطّي الجميع.
    // `location` أعلاه يبقى مصدر إحداثيات GPS (عليه فهرس 2dsphere للمسافات)،
    // وهذان الحقلان يحملان ما يحتاجه الأدمن: المدينة والدولة ووقت التحديث.

    // موقع GPS كما أرسله التطبيق (بعد ترجمة الإحداثيات لمدينة على الجهاز)
    gpsLocation: {
        city: { type: String, default: null },
        country: { type: String, default: null },
        accuracy: { type: Number, default: null }, // بالأمتار
        updatedAt: { type: Date, default: null }
    },

    // موقع مستنتج من عنوان IP عند كل تسجيل دخول — تقريبي ويخطئ مع VPN
    ipLocation: {
        ip: { type: String, default: null },
        city: { type: String, default: null },
        region: { type: String, default: null },
        country: { type: String, default: null },
        timezone: { type: String, default: null },
        coordinates: { type: [Number], default: undefined }, // [longitude, latitude]
        updatedAt: { type: Date, default: null }
    },

    // وضع التخفي (للمشتركين فقط)
    stealthMode: { type: Boolean, default: false },
    // إخفاء/إظهار المسافة عن المستخدمين الآخرين
    showDistance: { type: Boolean, default: true },
    // ✅ إخفاء العمر (يظهر كـ ?? بدل الرقم)
    showAge: { type: Boolean, default: true },
    // ✅ إخفاء الدولة
    showCountry: { type: Boolean, default: true },
    // ✅ استقبال طلبات محادثة جديدة (false = إيقاف كل الطلبات الجديدة)
    acceptingRequests: { type: Boolean, default: true },
    // ✅ Premium-only requests (يقبل طلبات من المشتركين فقط)
    premiumOnlyRequests: { type: Boolean, default: false },
    // ✅ إيقاف الظهور في الاكتشاف مؤقتاً (للمشتركين) — منفصل عن hidden الخاص بالإدارة
    discoveryPaused: {
        enabled: { type: Boolean, default: false },
        until: { type: Date, default: null }   // null = حتى يُعيد التفعيل يدوياً
    },

    // توثيق الحساب
    verification: {
        isVerified: { type: Boolean, default: false },
        selfieUrl: { type: String, default: null },
        status: {
            type: String,
            enum: ['none', 'pending', 'approved', 'rejected'],
            default: 'none'
        },
        submittedAt: { type: Date, default: null },
        reviewedAt: { type: Date, default: null }
    },

    // ✅ شارة VIP (X-style) — تُمنح من الأدمن يدوياً أو تلقائياً للمشتركين
    vipBadge: {
        grantedByAdmin: { type: Boolean, default: false }, // الأدمن منحها يدوياً (تبقى حتى بعد انتهاء الاشتراك)
        grantedByAdminAt: { type: Date, default: null },
        grantedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        note: { type: String, default: null }              // ملاحظة الأدمن (سبب المنح)
    },

    // Super Likes
    superLikes: {
        daily: { type: Number, default: 0 },
        lastReset: { type: Date, default: Date.now }
    },

    // مخالفات الكلمات المحظورة (يومياً — يُعاد العدّاد كل يوم)
    bannedWords: {
        violations: { type: Number, default: 0 },
        lastViolationDate: { type: Date, default: null },  // تاريخ آخر مخالفة (لإعادة العدّاد يومياً)
        isBanned: { type: Boolean, default: false },
        bannedAt: { type: Date, default: null },
        banReason: { type: String, default: null }
    },

    // 📸 منع نشر القصص لفترة (من لوحة التحكم) — until=null أو ماضٍ = غير ممنوع
    storyBan: {
        until: { type: Date, default: null },
        reason: { type: String, default: null },
        by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        at: { type: Date, default: null }
    },

    // 📸 مستخدمون أخفيتُ قصصهم (كتم): لا حلقة لهم في القوائم وشريط الأصدقاء. قصصهم تبقى من بروفايلهم
    storyMutedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

    // 💚 «المقرّبون» (١٨ ديسمبر): من أصدقائي — يرون قصص audience: 'close' (utils/storyAudience.js).
    //    غائب لمن لا قائمة له (يُحذف بـ $unset حين تفرغ) فيبقى الفهرس المتناثر صغيراً
    closeFriends: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: undefined },

    // 🙈 «لست مهتماً» من البحث (الضغط المطوّل): لا يظهرون في نتائجي ومقترحيّ — يتراجع من الإعدادات.
    //    ليس حظراً: الطرف الآخر لا يعلم، والمحادثة والقصص والاكتشاف كما هي. السقف 1000 (الأقدم يسقط).
    searchHiddenUsers: [{
        _id: false,
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        at: { type: Date, default: Date.now }
    }],

    // ✅ تعليق العضوية (إيقاف مؤقت) — نظام تدريجي
    // المستويات: 0=لا تعليق, 1=24h, 2=48h, 3=3d, 4=7d, 5=دائم
    suspension: {
        isSuspended: { type: Boolean, default: false },
        suspendedAt: { type: Date, default: null },
        suspendedUntil: { type: Date, default: null },   // null = دائم
        reason: { type: String, default: null },
        suspendedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        level: { type: Number, default: 0, min: 0, max: 5 },            // مستوى التعليق الحالي
        totalSuspensions: { type: Number, default: 0 },                  // عدد مرات التعليق الكلي
        history: [{
            level: { type: Number },
            reason: { type: String },
            suspendedAt: { type: Date },
            suspendedUntil: { type: Date },
            suspendedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            source: { type: String, enum: ['admin', 'auto'], default: 'admin' }
        }]
    },

    // ✅ حالة الاسم (عادي / محظور / معلق)
    nameStatus: {
        status: {
            type: String,
            enum: ['normal', 'suspended', 'banned'],
            default: 'normal'
        },
        originalName: { type: String, default: null },       // الاسم الأصلي قبل التعليق
        reason: { type: String, default: null },
        changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        changedAt: { type: Date, default: null }
    },

    // ✅ آخر تغيير للصورة والاسم (cooldown)
    lastPhotoChange: { type: Date, default: null },
    lastNameChange: { type: Date, default: null },
    // ✅ سجل تواريخ تغيير الاسم في آخر 30 يوم (NAME_CHANGE_MAX في routes/auth.js — 5) — للـ rate limit
    nameChangeHistory: { type: [Date], default: [] },
    // ✅ سجل تفصيلي لتغييرات الاسم — للـ audit في لوحة التحكم
    // ✅ سجل الصور الشخصية — كل صورة استُبدلت أو حُذفت مع نسخة محفوظة.
    // بدونه كان الملف يُمحى عند التغيير، فينكر المستخدم صورته السابقة
    // ولا يبقى للأدمن دليل.
    photoHistory: [{
        photo: { type: String, default: null },          // المسار العام وقت الاستخدام
        archivedPath: { type: String, default: null },   // النسخة المحمية (null = حُذفت لضغط القرص)
        addedAt: { type: Date, default: null },          // متى صارت صورة الحساب (تقريبي)
        replacedAt: { type: Date, default: Date.now },   // متى استُبدلت/حُذفت
        reason: {
            type: String,
            enum: ['user_replaced', 'user_deleted', 'admin_removed', 'system'],
            default: 'user_replaced'
        },
        by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        purged: { type: Boolean, default: false }        // حُذف الملف بعد تجاوز حدّ الاحتفاظ
    }],

    nameHistory: [{
        from: { type: String, default: '' },          // الاسم القديم
        to: { type: String, required: true },          // الاسم الجديد
        changedAt: { type: Date, default: Date.now },  // وقت التغيير
        source: {
            type: String,
            enum: ['user', 'admin', 'system'],
            default: 'user'
        },
        changedBy: {                                   // الأدمن (لو source=admin)
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null
        },
        reason: { type: String, default: null }        // اختياري (سبب الأدمن)
    }],

    // ✅ سجل حذف الصور (من الأدمن)
    photoRemovals: [{
        photoUrl: { type: String },
        reason: { type: String },
        removedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        removedAt: { type: Date, default: Date.now }
    }],

    // ✅ صحة الإشعارات (تتبع نجاح/فشل push notifications)
    pushHealth: {
        lastSuccessAt: { type: Date, default: null },     // آخر push وصل بنجاح
        lastFailureAt: { type: Date, default: null },     // آخر فشل
        lastError: { type: String, default: null },       // سبب آخر فشل
        consecutiveFailures: { type: Number, default: 0 }, // عداد الفشل المتتالي
        totalSuccess: { type: Number, default: 0 },       // إجمالي النجاحات
        totalFailures: { type: Number, default: 0 },      // إجمالي الفشل
        noTokenSince: { type: Date, default: null },      // متى لاحظنا عدم وجود token
        notificationsDisabled: { type: Boolean, default: false } // علم إذا الإشعارات معطّلة فعلياً
    },

    // ✅ قيود الأدمن (منع تغيير الصورة/الاسم/النبذة لفترة)
    restrictions: {
        photoBlocked: { type: Boolean, default: false },
        photoBlockedUntil: { type: Date, default: null },
        photoBlockedReason: { type: String, default: null },
        nameBlocked: { type: Boolean, default: false },
        nameBlockedUntil: { type: Date, default: null },
        nameBlockedReason: { type: String, default: null },
        // ✅ حظر تعديل النبذة (bio) من الأدمن
        bioBlocked: { type: Boolean, default: false },
        bioBlockedUntil: { type: Date, default: null },     // null = دائم
        bioBlockedReason: { type: String, default: null },
        // ✅ تقييد المراسلة (نظام تدريجي)
        messagingRestricted: { type: Boolean, default: false },
        messagingRestrictedUntil: { type: Date, default: null },
        messagingRestrictedLevel: { type: String, enum: ['new_only', 'all', null], default: null },
        restrictionReason: { type: String, default: null }
    },

    // ✅ إخفاء الحساب (عقوبة أخف من التعليق — يخفي من Explore/Search)
    // المستخدم نفسه يستطيع تسجيل الدخول والمحادثة، فقط غير ظاهر للجمهور
    hidden: {
        isHidden: { type: Boolean, default: false },
        hiddenAt: { type: Date, default: null },
        hiddenUntil: { type: Date, default: null },          // null = دائم
        reason: { type: String, default: null },
        hiddenBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        notified: { type: Boolean, default: false },         // هل أُبلغ المستخدم
        history: [{
            hiddenAt: { type: Date },
            hiddenUntil: { type: Date },
            reason: { type: String },
            hiddenBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            unhiddenAt: { type: Date, default: null },
            unhiddenBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
            source: { type: String, enum: ['admin', 'appeal', 'auto-expire'], default: 'admin' }
        }]
    },

    // ✅ نظام التحذيرات (قبل التعليق)
    warnings: {
        level: { type: Number, default: 0, min: 0, max: 2 },
        lastWarningAt: { type: Date, default: null },
        history: [{
            level: { type: Number },
            reason: { type: String },
            issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            source: { type: String, enum: ['admin', 'auto'], default: 'admin' },
            at: { type: Date, default: Date.now }
        }]
    },

    // ✅ تتبّع محاولات الترويج الخارجي (Snap/Insta/Telegram/...)
    // النظام التدريجي:
    //   1-4 violations  →  auto-redact + warning (Phase 1، موجود)
    //   5+ violations   →  bio + messaging مقفولان 24 ساعة
    //   10+ violations  →  suspension 7 أيام (تلقائي)
    // الـ counter يتصفّر بعد 7 أيام بدون مخالفات.
    externalPromo: {
        violations: { type: Number, default: 0 },
        lastViolationAt: { type: Date, default: null },
        bioLockedUntil: { type: Date, default: null },
        suspendedAt: { type: Date, default: null },
        // ✅ عداد التقييدات السابقة بسبب external promo — يحدد مدة التقييد التالي
        //    إيقاف بدء محادثات جديدة: 1 → 5د | 2 → 30د | 3 → ساعتان | 4+ → يوم (لا تعليق)
        //    يتصفّر بعد 7 أيام بلا إيقاف
        lockCount: { type: Number, default: 0 },
        lastLockAt: { type: Date, default: null },
        // المحادثات التي سُجّلت فيها مخالفة خلال الساعة الأخيرة — تكرارها فيها لا يُحسب مرة أخرى
        recentConversations: { type: [{ conversation: String, at: Date, _id: false }], default: undefined }
    },

    // ✅ مراجعة المستخدم الجديد (newcomer review)
    // - الجديد يبدأ pending: ظهوره مخفّض في الاكتشاف خلال أول 24 ساعة.
    // - بعد 24 ساعة بلا مخالفة يُعتبر approved تلقائياً (يصبح ظهوره عادياً).
    // - مخالفتان خلال الفترة أو إشارة قوية → flagged فيُخفى 3 أيام ثم يُعتمد تلقائياً
    //   إلا إن تكرّر (needsReview) — القواعد في utils/newcomerReview.js.
    newcomer: {
        status: {
            type: String,
            enum: ['pending', 'approved', 'flagged', 'rejected'],
            default: 'pending'
        },
        reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
        reviewedAt: { type: Date, default: null },
        flaggedReason: { type: String, default: null },   // سبب الرفع التلقائي/اليدوي
        flaggedAt: { type: Date, default: null },
        // utils/newcomerReview.js: مخالفات اليوم الأول (الثانية ترفعه)، وتكرار بعد الرفع ← needsReview
        strikes: { type: Number, default: 0 },
        lastStrikeReason: { type: String, default: null },
        needsReview: { type: Boolean, default: false },
        autoApprovedAt: { type: Date, default: null }
    },

    // ✅ رصيد المكافآت (جواهر/نقاط) — يُمنح من السيرفر فقط (عجلة الحظ) لمنع الغش
    rewards: {
        gems: { type: Number, default: 0, min: 0 },
        points: { type: Number, default: 0, min: 0 }
    },

    // ✅ حالة عجلة الحظ (خادمية بالكامل)
    luckyWheel: {
        // وقت إتاحة الدوران المجاني القادم (null = متاح الآن)
        freeSpinAt: { type: Date, default: null },
        // عدّاد دورانات الجواهر اليوم + تاريخه (لإعادة الضبط اليومي)
        gemSpinsToday: { type: Number, default: 0 },
        // عدّاد دورانات الإعلان اليوم
        adSpinsToday: { type: Number, default: 0 },
        // تاريخ آخر يوم عُدّت فيه الدورانات (YYYY-MM-DD) — لإعادة الضبط
        countersDate: { type: String, default: null },
        lastSpinAt: { type: Date, default: null },
        totalSpins: { type: Number, default: 0 }
    }
}, {
    timestamps: true // يضيف createdAt و updatedAt تلقائياً
});

// تشفير كلمة المرور قبل الحفظ
userSchema.pre('save', async function() {
    // إذا لم تتغير كلمة المرور، تخطى
    if (!this.isModified('password')) {
        return;
    }

    // لا تشفر كلمة المرور إذا كانت فارغة (للتسجيل عبر Google/Apple)
    if (!this.password) {
        return;
    }

    // تشفير كلمة المرور
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
});

// دالة للتحقق من كلمة المرور
userSchema.methods.comparePassword = async function(candidatePassword) {
    try {
        return await bcrypt.compare(candidatePassword, this.password);
    } catch (error) {
        throw new Error('خطأ في التحقق من كلمة المرور');
    }
};

// سجل الصور سجلّ إداري بحت — يُقدَّم عبر /users/:id/photo-history (lean)
// فقط. حجبه هنا يشمل toObject() في مسارات التطبيق (auth/me, swipes, …)
// دون أن يمسّ استعلامات الأدمن lean.
userSchema.set('toObject', {
    transform: (doc, ret) => {
        delete ret.photoHistory;
        return ret;
    }
});

// دالة لإرجاع بيانات المستخدم بدون كلمة المرور
userSchema.methods.toJSON = function() {
    const user = this.toObject();
    delete user.password;
    delete user.resetPasswordToken;
    delete user.resetPasswordExpire;
    // سجل الصور سجلّ إداري — يُقدَّم عبر /users/:id/photo-history (lean) فقط
    delete user.photoHistory;
    return user;
};

// دالة لتوليد رمز إعادة تعيين كلمة المرور
userSchema.methods.generateResetToken = function() {
    // توليد رمز عشوائي مكون من 6 أرقام
    const resetToken = Math.floor(100000 + Math.random() * 900000).toString();

    // حفظ الرمز مشفر في قاعدة البيانات
    const crypto = require('crypto');
    this.resetPasswordToken = crypto
        .createHash('sha256')
        .update(resetToken)
        .digest('hex');

    // تعيين صلاحية الرمز لمدة 10 دقائق
    this.resetPasswordExpire = Date.now() + 10 * 60 * 1000;

    return resetToken;
};

// Indexes للبحث السريع
userSchema.index({ name: 'text' });
// 💚 من وضعني في «المقرّبون» — للقوائم (audienceClause)
userSchema.index({ closeFriends: 1 }, { sparse: true });
userSchema.index({ gender: 1, country: 1 });
userSchema.index({ isOnline: -1, lastLogin: -1 });
// ✅ email index handled automatically by 'unique: true' on field
// 🧭 الاكتشاف/البحث بالقرب ($geoNear): مركّب ليُرفض غير المطابق (الجنس/النشاط) من مفاتيح الفهرس بلا جلب المستند.
//    حلّ محلّ { location: '2dsphere' } (٢٧ نوفمبر ٢٠٢٦): 40 استعلاماً حقيقياً 15.1ث ← 5.2ث، والمستندات المفحوصة ÷5.4، النتائج نفسها.
//    ⚠️ لا تُضف فهرس 2dsphere ثانياً على location دون key في كل $geoNear. الاسم مطابق لما أُنشئ يدوياً في الإنتاج.
userSchema.index({ location: '2dsphere', isActive: 1, gender: 1, lastLogin: -1 }, { name: 'geo_discover' });
userSchema.index({ isPremium: 1 });
// 🧾 الملخّص الدوري — جزئي: فقط من عنده حدث معلّق (أُنشئ يدوياً بنفس الاسم/الخيارات)
userSchema.index(
    { 'notificationDigest.pendingSince': 1 },
    { name: 'notificationDigest.pendingSince_1', partialFilterExpression: { 'notificationDigest.pendingSince': { $exists: true } } }
);
userSchema.index({ 'verification.status': 1 });
// ✅ indexes للـ discover/swipes (slow query optimization)
userSchema.index({ isActive: 1, 'privacySettings.profileVisibility': 1, lastLogin: -1 }, { name: 'discover_active_visibility_lastLogin' });
userSchema.index({ isActive: 1, lastLogin: -1, gender: 1 }, { name: 'discover_active_lastLogin_gender' });
userSchema.index({ createdAt: -1 });
// ✅ index لقائمة مراجعة الجدد في لوحة التحكم
userSchema.index({ 'newcomer.status': 1, createdAt: -1 });
userSchema.index({ 'suspension.isSuspended': 1, 'suspension.suspendedUntil': 1 });
userSchema.index({ 'hidden.isHidden': 1, 'hidden.hiddenUntil': 1 });
// البحث بالاسم (routes/mobile/users.js يفرضه بـ hint): regex يُفحص داخل الفهرس بدل جلب كل النشطين
userSchema.index({ isActive: 1, name: 1 }, { name: 'search_active_name' });
// 🔗 ربط الحسابات (الحسابات المرتبطة + شارات قائمة المستخدمين) — جزئية: من له القيمة فقط
userSchema.index({ keychainToken: 1 }, { name: 'link_keychainToken', partialFilterExpression: { keychainToken: { $type: 'string' } } });
userSchema.index({ deviceFingerprint: 1 }, { name: 'link_deviceFingerprint', partialFilterExpression: { deviceFingerprint: { $type: 'string' } } });
userSchema.index({ 'signupMeta.ip': 1 }, { name: 'link_signupIp', partialFilterExpression: { 'signupMeta.ip': { $type: 'string' } } });
userSchema.index({ lastIP: 1 }, { name: 'link_lastIP', partialFilterExpression: { lastIP: { $type: 'string' } } });

// 📡 حالة الحساب لأطراف المحادثات فوراً (utils/accountStateBroadcast.js)
userSchema.pre('save', function() {
    if (!this.isNew && (this.isModified('isActive') || this.isModified('suspension.isSuspended')
        || this.isModified('suspension.level') || this.isModified('bannedWords.isBanned'))) {
        this.$locals.accountStateChanged = true;
    }
});
userSchema.post('save', function(doc) {
    if (doc.$locals?.accountStateChanged) {
        doc.$locals.accountStateChanged = false;
        require('../utils/accountStateBroadcast').broadcastAccountState(doc._id);
    }
});
for (const op of ['findOneAndUpdate', 'updateOne']) {
    userSchema.pre(op, function() {
        const { touchesAccountState } = require('../utils/accountStateBroadcast');
        if (touchesAccountState(this.getUpdate())) this._accountStateFilter = this.getFilter();
    });
    userSchema.post(op, async function(res) {
        if (!this._accountStateFilter) return;
        const { broadcastAccountState } = require('../utils/accountStateBroadcast');
        const id = res?._id || this._accountStateFilter._id;
        if (id) broadcastAccountState(id);
    });
}
// updateMany (فكّ تعليق جماعي…): المعرّفات تُجمع قبل التحديث — الفلتر قد لا يطابقها بعده
userSchema.pre('updateMany', async function() {
    const { touchesAccountState } = require('../utils/accountStateBroadcast');
    if (!touchesAccountState(this.getUpdate())) return;
    const docs = await this.model.find(this.getFilter()).select('_id').limit(500).lean();
    this._accountStateIds = docs.map(d => d._id);
});
userSchema.post('updateMany', function() {
    if (!this._accountStateIds?.length) return;
    const { broadcastAccountState } = require('../utils/accountStateBroadcast');
    for (const id of this._accountStateIds) broadcastAccountState(id);
});

const User = mongoose.model('User', userSchema);

module.exports = User;
