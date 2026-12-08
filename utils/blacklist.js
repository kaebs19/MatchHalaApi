// ⛔ القائمة السوداء — قرار واحد من المشرف على حساب: يُوقف الحساب ويمنع التسجيل من جديد بمدة.
//
// السجلّ وثيقة BannedDevice بـ blacklist: true (فتعمل كل فحوص «الجهاز المحظور» القائمة عليه):
//   - الجهاز: keychainToken + vendorId فقط. ⚠️ لا deviceFingerprint — تتصادم بين أجهزة بنفس الموديل،
//     وفحوص isActive في الدخول تقبل تطابقاً واحداً لحظر المشرف.
//   - الهوية: HMAC للبريد ومعرّف أبل/جوجل/فيسبوك (identityHashes من restrictionCarryover) — يمسك
//     إعادة التسجيل بالحساب نفسه من جهاز آخر أو بعد حذف الحساب.
//   - until: null = دائم. المنتهي يُطفأ بـ sweepExpired (كل دقيقة على instance 0).
// الحساب نفسه: تعليق بالمدة نفسها (suspension.suspendedUntil) — يفكّه كنس التعليقات المعتاد.

const BannedDevice = require('../models/BannedDevice');
const { identityHashes } = require('./restrictionCarryover');

const DURATIONS = { '7d': 7, '30d': 30, '90d': 90, permanent: null };
const DAY = 24 * 60 * 60 * 1000;

// هويات الحساب وحدها (بلا الجهاز)
function hashesOfIdentity({ email, appleId, googleId, facebookId } = {}) {
    return identityHashes({ email, appleId, googleId, facebookId }, {});
}

const activeClause = (now = new Date()) => ({ isActive: true, $or: [{ until: null }, { until: { $gt: now } }] });

/** سجلّ قائمة سوداء ساري يطابق هذه الهوية (أو null). لا يرمي. */
async function findByIdentity(identity) {
    try {
        const hashes = hashesOfIdentity(identity);
        if (!hashes.length) return null;
        return await BannedDevice.findOne({ blacklist: true, identityHashes: { $in: hashes }, ...activeClause() })
            .sort({ until: -1 });
    } catch (e) {
        console.error('blacklist.findByIdentity:', e.message);
        return null;
    }
}

function formatUntilAr(until) {
    if (!until) return null;
    return new Date(until).toLocaleDateString('ar', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Riyadh' });
}

/** ردّ 403 موحّد لجهاز/هوية محظورة — يحمل `until` للنسخ الجديدة، والنصّ يكفي القديمة */
function bannedResponse(entry, fallbackMessage) {
    const until = entry?.until || null;
    const message = until
        ? `لا يمكن استخدام هلا من هذا الجهاز أو بهذا الحساب حتى ${formatUntilAr(until)}`
        : (fallbackMessage || 'لا يمكن استخدام هذا الجهاز — محظور');
    return { success: false, message, code: 'DEVICE_BANNED', until: until ? new Date(until).toISOString() : null };
}

/** يسجّل محاولة مرفوضة على السجلّ (لا يرمي) */
async function logAttempt(entry, attempt) {
    try {
        await BannedDevice.updateOne({ _id: entry._id }, {
            $push: { rejectedAttempts: { $each: [{ ...attempt, attemptedAt: new Date() }], $slice: -100 } }
        });
    } catch (e) { /* للمراجعة فقط */ }
}

/**
 * إضافة حساب للقائمة السوداء.
 * @param {string} userId
 * @param {{ duration: '7d'|'30d'|'90d'|'permanent', reason?: string, adminId?: string }} opts
 */
async function addToBlacklist(userId, { duration, reason, adminId } = {}) {
    const User = require('../models/User');
    if (!(duration in DURATIONS)) throw Object.assign(new Error('مدة غير صالحة'), { status: 400 });
    const user = await User.findById(userId).select('+keychainToken +vendorId +deviceDetails email appleId googleId facebookId name role suspension');
    if (!user) throw Object.assign(new Error('المستخدم غير موجود'), { status: 404 });
    if (user.role === 'admin') throw Object.assign(new Error('لا يمكن إضافة مشرف للقائمة السوداء'), { status: 400 });

    const days = DURATIONS[duration];
    const now = new Date();
    const until = days ? new Date(now.getTime() + days * DAY) : null;
    const text = String(reason || '').trim().slice(0, 300) || 'مخالفة سياسة الاستخدام';

    // سجلّ واحد ساري لكل حساب — الإضافة من جديد تستبدل مدّته
    await BannedDevice.updateMany({ blacklist: true, originalUserId: user._id, isActive: true },
        { $set: { isActive: false, liftedAt: now } });
    const entry = await BannedDevice.create({
        blacklist: true,
        originalUserId: user._id,
        keychainToken: user.keychainToken || undefined,
        vendorId: user.vendorId || undefined,
        identityHashes: hashesOfIdentity(user),
        deviceInfo: user.deviceDetails || {},
        reason: 'admin',
        reasonDetails: text,
        bannedBy: 'admin',
        adminId: adminId || undefined,
        until,
        isActive: true,
        // بلا Keychain/vendorId (نسخة قديمة/ويب): الهوية وحدها حتى يدخل من جهاز
        pendingFingerprint: !(user.keychainToken || user.vendorId)
    });

    // الحساب: تعليق بالمدة نفسها
    const s = user.suspension || {};
    user.isActive = false;
    user.set('suspension', {
        isSuspended: true,
        suspendedAt: now,
        suspendedUntil: until,
        reason: text,
        suspendedBy: adminId || null,
        level: Math.max(s.level || 0, until ? 4 : 5),
        totalSuspensions: (s.totalSuspensions || 0) + 1,
        history: [...(s.history || []), {
            level: until ? 4 : 5, reason: `القائمة السوداء: ${text}`, suspendedAt: now,
            suspendedUntil: until, suspendedBy: adminId || null, source: 'admin'
        }]
    });
    await user.save();

    if (global.io) {
        try {
            global.io.to(`user:${user._id}`).emit('account-suspended', {
                suspendedUntil: until ? until.toISOString() : null, reason: text, level: until ? 4 : 5
            });
            const sockets = await global.io.in(`user:${user._id}`).fetchSockets();
            sockets.forEach((sk) => sk.disconnect(true));
        } catch (e) { /* ignore */ }
    }
    try {
        const pushSvc = require('../services/pushNotificationService');
        await pushSvc.sendNotificationToUser(user._id, {
            title: until ? '⛔ إيقاف الحساب' : '🚫 إيقاف نهائي',
            body: until
                ? `أوقف فريق الإشراف حسابك حتى ${formatUntilAr(until)} بسبب مخالفة سياسة الاستخدام، ولا يمكن إنشاء حساب جديد قبل ذلك.\nالسبب: ${text}`
                : `أوقف فريق الإشراف حسابك نهائياً بسبب مخالفة سياسة الاستخدام.\nالسبب: ${text}`
        }, { type: 'account_suspended' });
    } catch (e) { console.error('blacklist push:', e.message); }

    return entry;
}

/** رفع السجلّ (والتعليق إن طُلب) */
async function liftBlacklist(entryId, { unsuspend = true } = {}) {
    const entry = await BannedDevice.findOneAndUpdate({ _id: entryId, blacklist: true },
        { $set: { isActive: false, liftedAt: new Date() } }, { new: true });
    if (!entry) return null;
    if (unsuspend && entry.originalUserId) {
        const User = require('../models/User');
        await User.updateOne({ _id: entry.originalUserId, 'suspension.isSuspended': true }, {
            $set: { isActive: true, 'suspension.isSuspended': false, 'suspension.suspendedUntil': null, 'suspension.reason': null }
        });
        if (global.io) global.io.to(`user:${entry.originalUserId}`).emit('account-unsuspended');
    }
    return entry;
}

/** يطفئ المنتهي — كل فحوص isActive القائمة تحترم المدة بعده */
async function sweepExpired() {
    try {
        const r = await BannedDevice.updateMany({ blacklist: true, isActive: true, until: { $ne: null, $lte: new Date() } },
            { $set: { isActive: false } });
        if (r.modifiedCount) console.log(`⛔ القائمة السوداء: انتهت ${r.modifiedCount}`);
    } catch (e) { console.error('blacklist.sweepExpired:', e.message); }
}

let timer = null;
function startBlacklistSweeper() {
    if (timer) return;
    sweepExpired();
    timer = setInterval(sweepExpired, 60 * 1000);
    if (timer.unref) timer.unref();
}

module.exports = {
    DURATIONS, addToBlacklist, liftBlacklist, findByIdentity, bannedResponse, logAttempt,
    sweepExpired, startBlacklistSweeper, hashesOfIdentity, formatUntilAr
};
