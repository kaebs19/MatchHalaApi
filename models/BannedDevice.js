const mongoose = require('mongoose');

/**
 * BannedDevice Model
 * يحفظ بصمات الأجهزة المحظورة — يمنع إنشاء حسابات جديدة من نفس الجهاز
 *
 * طبقتين:
 * 1. deviceFingerprint — hash من عدة عوامل (موديل + شاشة + لغة + timezone)
 * 2. keychainToken — UUID ثابت في Keychain (يبقى حتى بعد حذف التطبيق)
 */
const bannedDeviceSchema = new mongoose.Schema({
    // بصمة الجهاز (SHA-256 hash)
    deviceFingerprint: {
        type: String,
        index: true
    },
    // توكن Keychain الثابت
    keychainToken: {
        type: String,
        index: true
    },
    // ✅ identifierForVendor — طبقة ثالثة ضد التجاوز
    // يبقى ثابتًا حتى لو حُذفت Keychain، ما لم يُحذف كل تطبيقات vendor
    vendorId: {
        type: String,
        index: true
    },
    // المستخدم الأصلي اللي انحظر
    originalUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    },
    // معلومات الجهاز التفصيلية (للتحليل)
    deviceInfo: {
        model: String,
        systemVersion: String,
        deviceName: String,
        screenWidth: String,
        screenHeight: String,
        language: String,
        timezone: String
    },
    // سبب الحظر
    reason: {
        type: String,
        enum: ['spam', 'harassment', 'fake_profile', 'violation', 'manual', 'repeated_spam', 'admin', 'other'],
        default: 'manual'
    },
    reasonDetails: String,
    // من حظره
    bannedBy: {
        type: String,
        enum: ['admin', 'auto', 'spam_system'],
        default: 'admin'
    },
    adminId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    },
    // ✅ حظرٌ تبِع تعليقاً دائماً للحساب (لا حظرَ جهازٍ صريحاً من الأدمن).
    //    صفحة «الأجهزة المحظورة» تخفيه افتراضياً وتعرضه صفحة «الحسابات
    //    المحظورة دائماً»: ١٣١٩ سجلاً من الـ backfill أغرقت صفحة الأجهزة
    //    بحسابات لا أجهزة.
    viaSuspension: {
        type: Boolean,
        default: false,
        index: true
    },
    // هل الحظر فعّال
    isActive: {
        type: Boolean,
        default: true
    },
    // ✅ علامة الحظر المُنتظِر للبصمة — يُستخدم لحسابات قديمة بدون deviceFingerprint
    // عند تسجيل الدخول التالي من نفس الحساب، يتم ربط الـ fingerprint تلقائيًا
    pendingFingerprint: {
        type: Boolean,
        default: false,
        index: true
    },
    // ⛔ القائمة السوداء (٩ ديسمبر ٢٠٢٦، utils/blacklist.js): قرار المشرف على حساب بمدة —
    //    يُوقف الحساب ويمنع التسجيل من جديد بجهازه (Keychain/vendorId — لا البصمة: تتصادم)
    //    وبهويته (بريد، أبل، جوجل، فيسبوك كـ HMAC) حتى `until` (null = دائم).
    //    المنتهي يُطفأ isActive بالكنس الدوري، فكل فحوص isActive القائمة تحترم المدة.
    blacklist: { type: Boolean, default: false, index: true },
    until: { type: Date, default: null },
    identityHashes: { type: [String], default: undefined, index: true },
    liftedAt: { type: Date, default: null },
    // محاولات التسجيل/الدخول من هذا الجهاز بعد الحظر
    rejectedAttempts: [{
        attemptedAt: { type: Date, default: Date.now },
        email: String,
        name: String,
        ip: String,
        // ✅ نوع المحاولة — يساعد الأدمن يرى نية التهرب (register متكرر = نية)
        action: {
            type: String,
            enum: ['login', 'register', 'google', 'apple', 'facebook'],
            default: 'login'
        }
    }]
}, {
    timestamps: true
});

// Index مركب للبحث السريع
bannedDeviceSchema.index({ deviceFingerprint: 1, isActive: 1 });
bannedDeviceSchema.index({ keychainToken: 1, isActive: 1 });
bannedDeviceSchema.index({ vendorId: 1, isActive: 1 });
bannedDeviceSchema.index({ originalUserId: 1, isActive: 1 });
bannedDeviceSchema.index({ isActive: 1, createdAt: -1 });

module.exports = mongoose.model('BannedDevice', bannedDeviceSchema);
