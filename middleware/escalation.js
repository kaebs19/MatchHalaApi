/**
 * نظام التصعيد الموحّد — Unified Escalation System
 *
 * يربط كل أنظمة العقوبات في دالة واحدة:
 * تحذيرات → تقييد → تعليق → حظر نهائي + حظر جهاز
 *
 * المستويات:
 * 0: عادي
 * 1: ⚠️ تحذير أول
 * 2: 🔴 تحذير أخير
 * 3: 🔒 تقييد جزئي (24h) — منع محادثات جديدة
 * 4: 🔒 تقييد كامل (48h) — منع كل الرسائل
 * 5: ⛔ تعليق (3 أيام)
 * 6: ⛔ تعليق (7 أيام)
 * 7: 🚫 حظر نهائي + حظر جهاز
 */

const User = require('../models/User');
const BannedDevice = require('../models/BannedDevice');
const Notification = require('../models/Notification');

const ESCALATION_LEVELS = {
    0: { type: 'none',      text: 'عادي' },
    1: { type: 'warn',      text: 'تنبيه أول',           pushTitle: '⚠️ تنبيه تلقائي',          pushBody: 'اكتشف نظام الحماية مخالفة لسياسة الاستخدام. هذا تنبيه أول — يُرجى الالتزام بالشروط.' },
    2: { type: 'warn',      text: 'تنبيه أخير',          pushTitle: '🔴 تنبيه أخير',            pushBody: 'تنبيه أخير — رصد نظام الحماية مخالفة متكررة. المخالفة القادمة ستؤدي لتقييد الحساب تلقائياً.' },
    3: { type: 'restrict',  text: 'تقييد جزئي (24h)',    pushTitle: '🔒 تقييد تلقائي',          pushBody: 'تمّ تقييد الحساب تلقائياً بعد رصد مخالفات. لا يمكن بدء محادثات جديدة لمدة 24 ساعة.', level: 'new_only', hours: 24 },
    4: { type: 'restrict',  text: 'تقييد كامل (48h)',    pushTitle: '🔒 تقييد كامل تلقائي',     pushBody: 'تمّ تقييد الحساب تلقائياً بعد رصد مخالفات متكررة. لا يمكن إرسال رسائل لمدة 48 ساعة.',    level: 'all',      hours: 48 },
    5: { type: 'suspend',   text: 'إيقاف (3 أيام)',      pushTitle: '⛔ إيقاف تلقائي للحساب',   pushBody: 'تمّ إيقاف الحساب تلقائياً لمدة 3 أيام بعد رصد مخالفات متكررة لسياسة الاستخدام.',      hours: 72 },
    6: { type: 'suspend',   text: 'إيقاف (7 أيام)',      pushTitle: '⛔ إيقاف تلقائي للحساب',   pushBody: 'تمّ إيقاف الحساب تلقائياً لمدة 7 أيام بعد رصد مخالفات متكررة لسياسة الاستخدام.',      hours: 168 },
    7: { type: 'ban',       text: 'إيقاف نهائي + جهاز',  pushTitle: '🚫 إيقاف نهائي تلقائي',    pushBody: 'تمّ إيقاف الحساب تلقائياً بشكل نهائي بعد رصد مخالفات متكررة لسياسة الاستخدام.' },
};

// نصوص المستويات حين يكون المصدر مشرفاً (source: 'admin') — النصّ الأصلي يقول «تلقائي/نظام الحماية»
// وكان يصل هكذا حتى لقرار المشرف من البلاغات. الإشعار ومحادثة «فريق هلا» يستعملان النصّ نفسه.
const ADMIN_WORDING = {
    1: { title: '⚠️ تنبيه من فريق الإشراف', body: 'راجع فريق الإشراف حسابك ووجد مخالفة لسياسة الاستخدام. هذا تنبيه أول — يُرجى الالتزام بالشروط.' },
    2: { title: '🔴 تنبيه أخير من فريق الإشراف', body: 'تنبيه أخير بعد مخالفة متكررة لسياسة الاستخدام. المخالفة القادمة ستؤدي إلى تقييد الحساب.' },
    3: { title: '🔒 تقييد الحساب', body: 'قيّد فريق الإشراف حسابك بعد مراجعة مخالفات. لا يمكن بدء محادثات جديدة لمدة 24 ساعة.' },
    4: { title: '🔒 تقييد كامل للحساب', body: 'قيّد فريق الإشراف حسابك بعد مراجعة مخالفات متكررة. لا يمكن إرسال رسائل لمدة 48 ساعة.' },
    5: { title: '⛔ إيقاف الحساب', body: 'أوقف فريق الإشراف حسابك لمدة 3 أيام بعد مراجعة مخالفات متكررة لسياسة الاستخدام.' },
    6: { title: '⛔ إيقاف الحساب', body: 'أوقف فريق الإشراف حسابك لمدة 7 أيام بعد مراجعة مخالفات متكررة لسياسة الاستخدام.' },
    7: { title: '🚫 إيقاف نهائي', body: 'أوقف فريق الإشراف الحساب بشكل نهائي بعد مراجعة مخالفات متكررة لسياسة الاستخدام.' }
};

/** عنوان ونصّ المستوى بحسب المصدر */
function wordingFor(level, source) {
    const cfg = ESCALATION_LEVELS[level];
    if (source === 'admin' && ADMIN_WORDING[level]) return ADMIN_WORDING[level];
    return { title: cfg.pushTitle, body: cfg.pushBody };
}

/**
 * تصعيد عقوبة المستخدم للمستوى التالي تلقائياً
 * @param {string} userId - معرف المستخدم
 * @param {string} reason - سبب التصعيد
 * @param {string} source - 'auto' | 'admin'
 * @returns {object} { success, newLevel, action, message }
 */
async function escalateUser(userId, reason = 'مخالفة سياسة الاستخدام', source = 'auto') {
    const user = await User.findById(userId).select('+deviceFingerprint +keychainToken');
    if (!user) return { success: false, message: 'المستخدم غير موجود' };

    // حساب المستوى الحالي الفعلي
    const currentLevel = getCurrentLevel(user);
    const newLevel = Math.min(currentLevel + 1, 7);
    const levelConfig = ESCALATION_LEVELS[newLevel];

    console.log(`📊 Escalation: ${user.name} (${userId}) — Level ${currentLevel} → ${newLevel} (${levelConfig.text})`);

    // ── تنفيذ الإجراء حسب النوع ──

    if (levelConfig.type === 'warn') {
        // تحذير فقط
        user.set('warnings.level', newLevel);
        user.set('warnings.lastWarningAt', new Date());
        const history = user.warnings?.history || [];
        history.push({ level: newLevel, reason, source, at: new Date() });
        user.set('warnings.history', history);
        await user.save();

        // Socket.IO
        emitToUser(userId, 'account-warning', { level: newLevel, reason });

    } else if (levelConfig.type === 'restrict') {
        // تقييد المراسلة
        const until = new Date(Date.now() + levelConfig.hours * 60 * 60 * 1000);
        user.set('restrictions.messagingRestricted', true);
        user.set('restrictions.messagingRestrictedUntil', until);
        user.set('restrictions.messagingRestrictedLevel', levelConfig.level);
        user.set('restrictions.restrictionReason', reason);
        // ترفع مستوى التحذير أيضاً
        user.set('warnings.level', 2);
        await user.save();

        emitToUser(userId, 'account-restricted', {
            level: levelConfig.level, until: until.toISOString(), reason
        });

    } else if (levelConfig.type === 'suspend') {
        // تعليق كامل
        const until = new Date(Date.now() + levelConfig.hours * 60 * 60 * 1000);
        const suspLevel = newLevel === 5 ? 3 : 4; // map to old suspension levels

        user.set('suspension', {
            isSuspended: true,
            suspendedAt: new Date(),
            suspendedUntil: until,
            reason,
            level: suspLevel,
            totalSuspensions: (user.suspension?.totalSuspensions || 0) + 1,
            history: [
                ...(user.suspension?.history || []),
                { level: suspLevel, reason, suspendedAt: new Date(), suspendedUntil: until, source }
            ]
        });
        // isActive يبقى true — التعليق المؤقت لا يعطّل الحساب
        await user.save();

        emitToUser(userId, 'account-suspended', {
            suspendedUntil: until.toISOString(), reason, level: suspLevel
        });

    } else if (levelConfig.type === 'ban') {
        // حظر نهائي (الحساب فقط — الجهاز قرار منفصل)
        user.set('suspension', {
            isSuspended: true,
            suspendedAt: new Date(),
            suspendedUntil: null, // دائم
            reason,
            level: 5,
            totalSuspensions: (user.suspension?.totalSuspensions || 0) + 1,
            history: [
                ...(user.suspension?.history || []),
                { level: 5, reason: `حظر نهائي: ${reason}`, suspendedAt: new Date(), suspendedUntil: null, source }
            ]
        });
        user.isActive = false;
        await user.save();

        // ⚠️ لا حظر جهاز هنا: التصعيد إلى الدائم يعلّق الحساب فقط. حظر الجهاز
        //    قرار منفصل للأدمن بزرّه الصريح — ما دام الحساب معلّقاً فالطرف
        //    الآخر يراه «مستخدماً موقوفاً» ولا يمكنه الدخول أصلاً.

        emitToUser(userId, 'account-suspended', {
            suspendedUntil: null, reason, level: 5
        });
    }

    // ── إشعار Push ──
    try {
        const pushNotificationService = require('../services/pushNotificationService');
        await pushNotificationService.sendNotificationToUser(userId, {
            title: wordingFor(newLevel, source).title,
            body: `${wordingFor(newLevel, source).body}\nالسبب: ${reason}`
        }, {
            type: levelConfig.type === 'warn' ? 'warning' : 'account_suspended',
            escalationLevel: newLevel
        }, true, { skipSupport: true });   // المحادثة ← postPenalty أدناه
    } catch (e) {
        console.error('Push notification error:', e.message);
    }

    // ── 💬 في محادثة «فريق هلا» للمخالف (سجلّ يرجع إليه + زرّ اعتراض) ──
    try {
        const until = levelConfig.hours ? new Date(Date.now() + levelConfig.hours * 3600 * 1000) : null;
        await require('../utils/supportThread').postPenalty(userId, {
            level: newLevel, action: levelConfig.type, until,
            title: wordingFor(newLevel, source).title, body: wordingFor(newLevel, source).body, reason
        });
    } catch (e) {
        console.error('Support thread (escalation) error:', e.message);
    }

    // ── تسجيل Violation (سجل موحّد للأدمن) ──
    try {
        const Violation = require('../models/Violation');
        const actionMap = {
            warn: 'warning',
            restrict: 'restricted',
            suspend: 'suspended',
            ban: 'banned'
        };
        await Violation.create({
            user: userId,
            type: 'other',
            reason,
            action: actionMap[levelConfig.type] || 'warning',
            escalationLevel: newLevel,
            source,
            evidence: {
                kind: 'text',
                text: `${levelConfig.text} — ${reason}`
            }
        });
    } catch (e) {
        console.error('Violation record (escalation) error:', e.message);
    }

    return {
        success: true,
        newLevel,
        action: levelConfig.type,
        text: levelConfig.text,
        message: `تم تصعيد ${user.name} إلى المستوى ${newLevel}: ${levelConfig.text}`
    };
}

/**
 * حساب المستوى الحالي الفعلي للمستخدم
 */
function getCurrentLevel(user) {
    // حظر نهائي
    if (user.suspension?.isSuspended && !user.suspension.suspendedUntil) return 7;
    // تعليق 7 أيام
    if (user.suspension?.isSuspended && user.suspension.level >= 4) return 6;
    // تعليق 3 أيام
    if (user.suspension?.isSuspended && user.suspension.level >= 3) return 5;
    // تقييد كامل
    if (user.restrictions?.messagingRestricted && user.restrictions.messagingRestrictedLevel === 'all') return 4;
    // تقييد جزئي
    if (user.restrictions?.messagingRestricted && user.restrictions.messagingRestrictedLevel === 'new_only') return 3;
    // تحذير أخير
    if (user.warnings?.level >= 2) return 2;
    // تحذير أول
    if (user.warnings?.level >= 1) return 1;
    // عادي
    return 0;
}

/**
 * إرسال حدث Socket.IO للمستخدم
 */
function emitToUser(userId, event, data) {
    if (global.io) {
        global.io.to(`user:${userId}`).emit(event, data);
    }
}

module.exports = { escalateUser, getCurrentLevel, ESCALATION_LEVELS };
