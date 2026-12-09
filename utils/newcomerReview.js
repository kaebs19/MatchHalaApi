// ═══════════════════════════════════════════════════════════════
// مراجعة المستخدمين الجدد (newcomer review)
//
// الحساب الجديد pending في أول 24 ساعة. الرفع إلى flagged (إخفاء من الاكتشاف FLAGGED_HIDE_DAYS أيام)
// بإشارة قوية أو بالتكرار — لا بمخالفة واحدة (١٠ ديسمبر ٢٠٢٦، قرار المالك):
//   • مخالفة بسيطة واحدة (ترويج خارجي، كلمات محظورة) ← تُعدّ في newcomer.strikes فقط؛ لها سلّمها المستقل
//     (حجب الرسالة، إيقاف بدء المحادثات). كانت وحدها تُخفي الحساب 3 أيام — وقد تكون خطأ كشف.
//   • المخالفة الثانية خلال النافذة ← flagged.
//   • إشارة قوية ← flagged فوراً: بيانات دفع، طلب أموال من شخصين في اليوم الأول، تسجيل ويب بعنوان جهاز محظور.
//   • مخالفة جديدة والحساب flagged ← needsReview (يبقى في «بحاجة لمراجعة» حتى يقرّر مشرف) ويُخفى 3 أيام من جديد.
//   • flagged بلا needsReview يُعتمد تلقائياً بعد FLAGGED_HIDE_DAYS (sweepFlaggedNewcomers) — كي لا يتراكم الطابور
//     (تراكم ~6300 حتى ١٣ نوفمبر لأن أحداً لم يراجعهم).
// ═══════════════════════════════════════════════════════════════
const User = require('../models/User');

const REVIEW_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 ساعة
const FLAGGED_HIDE_DAYS = 3;
const STRIKES_TO_FLAG = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * قرار صرف: ما يتغيّر في newcomer عند مخالفة. يُرجع كائن مسارات ← قيم (بلا بادئة 'newcomer.') أو null.
 * @param {object} newcomer  الحالة الحالية
 * @param {Date}   createdAt تاريخ إنشاء الحساب
 * @param {{reason?: string, strong?: boolean}} opts
 */
function strikeChanges(newcomer, createdAt, opts = {}, now = new Date()) {
    const nc = newcomer || {};
    const status = nc.status || 'pending';
    const reason = opts.reason || 'مخالفة تلقائية أثناء فترة المراجعة';

    if (status === 'flagged') {
        // تكرار بعد الرفع — قبل الاعتماد التلقائي فقط (بعده صار approved فلا يصل هنا)
        return { needsReview: true, flaggedAt: now, lastStrikeReason: reason, strikes: (nc.strikes || 0) + 1 };
    }
    if (status !== 'pending' || !createdAt) return null;
    if (now.getTime() - new Date(createdAt).getTime() > REVIEW_WINDOW_MS) return null;

    const strikes = (nc.strikes || 0) + 1;
    if (opts.strong || strikes >= STRIKES_TO_FLAG) {
        return {
            status: 'flagged',
            strikes,
            flaggedAt: now,
            flaggedReason: opts.strong || strikes < 2 ? reason : `${reason} (${strikes} مخالفات في اليوم الأول)`,
            lastStrikeReason: reason
        };
    }
    return { strikes, lastStrikeReason: reason };
}

/** يطبّق التغييرات على وثيقة محمّلة (قبل save) — لمن يحفظ المستخدم بنفسه. */
function applyStrikeToDoc(user, opts, now = new Date()) {
    const changes = strikeChanges(user.newcomer, user.createdAt, opts, now);
    if (!changes) return null;
    if (!user.newcomer) user.newcomer = {};
    for (const [k, v] of Object.entries(changes)) user.newcomer[k] = v;
    return changes;
}

/** مخالفة لمستخدم بمعرّفه. لا يرمي. يُرجع true إن صار/بقي flagged بسببها. */
async function newcomerStrike(userId, opts = {}) {
    try {
        const u = await User.findById(userId).select('newcomer createdAt').lean();
        if (!u) return false;
        const changes = strikeChanges(u.newcomer, u.createdAt, opts);
        if (!changes) return false;
        const set = {};
        for (const [k, v] of Object.entries(changes)) set[`newcomer.${k}`] = v;
        await User.updateOne({ _id: userId }, { $set: set });
        return changes.status === 'flagged' || changes.needsReview === true;
    } catch (e) {
        console.error('newcomerStrike error:', e.message);
        return false;
    }
}

// توافق مع المستدعين القدامى
const flagPendingNewcomer = (userId, reason) => newcomerStrike(userId, { reason });

/** يعتمد تلقائياً من مرّت عليه FLAGGED_HIDE_DAYS بلا تكرار. على دفعات. */
async function sweepFlaggedNewcomers({ batch = 500, maxBatches = 20 } = {}) {
    const cutoff = new Date(Date.now() - FLAGGED_HIDE_DAYS * DAY_MS);
    let total = 0;
    for (let i = 0; i < maxBatches; i++) {
        const ids = await User.find({
            'newcomer.status': 'flagged',
            'newcomer.needsReview': { $ne: true },
            'newcomer.flaggedAt': { $not: { $gt: cutoff } }
        }).select('_id').limit(batch).lean();
        if (!ids.length) break;
        const r = await User.updateMany(
            { _id: { $in: ids.map(x => x._id) }, 'newcomer.status': 'flagged', 'newcomer.needsReview': { $ne: true } },
            { $set: { 'newcomer.status': 'approved', 'newcomer.autoApprovedAt': new Date() } }
        );
        total += r.modifiedCount || 0;
        if (ids.length < batch) break;
    }
    if (total) console.log(`[newcomerReview] اعتماد تلقائي لـ ${total} حساباً بعد ${FLAGGED_HIDE_DAYS} أيام بلا تكرار`);
    return total;
}

let sweepTimer = null;
function startNewcomerSweeper() {
    if (sweepTimer) return;
    const run = () => sweepFlaggedNewcomers().catch(e => console.error('newcomer sweep:', e.message));
    setTimeout(run, 60 * 1000);
    sweepTimer = setInterval(run, 60 * 60 * 1000);
}

module.exports = {
    REVIEW_WINDOW_MS, FLAGGED_HIDE_DAYS, STRIKES_TO_FLAG,
    strikeChanges, applyStrikeToDoc, newcomerStrike, flagPendingNewcomer,
    sweepFlaggedNewcomers, startNewcomerSweeper
};
