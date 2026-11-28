// 🛡️ ربط كشف العُري بحساب المستخدم (٢٨ نوفمبر ٢٠٢٦، قرار المالك):
// ⚠️ من التأكيد وحده لا من الكشف: ~90% مما يمنعه النموذج صور عادية، والنسبة لا تفصلهما (المؤكَّدة 81–95%،
//    الخاطئة 78–99%) — العدّ من الكشف كان سيمنع أبرياء. فالمنع يُحسب عند «عُري فعلاً» من المشرف:
// • صور مؤكَّدة خلال 30 يوماً (من تاريخ المحاولة — المراجعة تتأخر): 3 ← منع رفع القصص والصور 24س، 5 ← 72س،
//   7 فما فوق (كل اثنتين) ← 7 أيام، + مخالفة «🚩 يحتاج مراجعة». المنع بـ storyBan وrestrictions.photoBlocked.
// • كل تأكيد ← مخالفة بدليلها + تصعيد الحساب الموحّد (middleware/escalation) — مرة لكل صورة.

const WINDOW_MS = 30 * 86400000;
const STEPS = { 3: 24, 5: 72 };
const LONG_HOURS = 168;

/** ساعات المنع عند هذا العدد، أو null */
function banHoursFor(count) {
    if (STEPS[count]) return STEPS[count];
    if (count >= 7 && (count - 7) % 2 === 0) return LONG_HOURS;
    return null;
}

/** بعد تأكيد صورة — يُرجع { until } إن فُرض منع الآن */
async function afterBlocked(userId) {
    const BlockedImage = require('../../models/BlockedImage');
    const User = require('../../models/User');
    const Violation = require('../../models/Violation');
    const since = new Date(Date.now() - WINDOW_MS);
    const recent = await BlockedImage.find({ user: userId, createdAt: { $gte: since }, status: 'confirmed' })
        .select('_id').sort({ createdAt: -1 }).lean();
    const hours = banHoursFor(recent.length);
    if (!hours) return null;

    const user = await User.findById(userId).select('storyBan restrictions').lean();
    if (!user) return null;
    let until = new Date(Date.now() + hours * 3600000);
    // لا يُقصّر منعاً أطول قائماً
    const longer = [user.storyBan?.until, user.restrictions?.photoBlocked ? user.restrictions.photoBlockedUntil : null]
        .filter(Boolean).map(d => new Date(d)).filter(d => d > until);
    if (longer.length) until = new Date(Math.max(...longer));
    const reason = `نشر صور عارية متكرر (${recent.length} مؤكَّدة خلال 30 يوماً)`;

    await User.updateOne({ _id: userId }, { $set: {
        storyBan: { until, reason, by: null, at: new Date() },
        'restrictions.photoBlocked': true,
        'restrictions.photoBlockedUntil': until,
        'restrictions.photoBlockedReason': reason
    } });
    await Violation.create({
        user: userId,
        type: 'photo',
        reason: `🚩 يحتاج مراجعة — ${reason}`,
        action: 'restricted',
        source: 'auto',
        evidence: { kind: 'photo', text: `منع رفع القصص والصور ${hours} ساعة`, metadata: { nudity: true, attempts: recent.length, blockedImageIds: recent.map(r => r._id), until } }
    });
    return { until, hours, attempts: recent.length };
}

/** «عُري فعلاً» من المراجعة — مرة لكل صورة. يُرجع true إن سُجّلت الآن */
async function onConfirmed(item, adminId) {
    const Violation = require('../../models/Violation');
    const already = await Violation.exists({ user: item.user, 'evidence.metadata.blockedImageId': item._id });
    if (already) return false;
    await Violation.create({
        user: item.user,
        type: 'photo',
        reason: 'صورة عارية (أكّدها المشرف بعد منع الكشف)',
        action: 'none',
        source: 'admin',
        admin: adminId,
        evidence: { kind: 'photo', metadata: { nudity: true, blockedImageId: item._id, source: item.source, scores: item.scores } }
    });
    await require('../../middleware/escalation').escalateUser(item.user, 'نشر صورة عارية', 'admin');
    await afterBlocked(item.user);
    return true;
}

module.exports = { afterBlocked, onConfirmed, banHoursFor };
