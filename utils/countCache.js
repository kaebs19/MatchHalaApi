// MatchHala - كاش أعداد النتائج (في ذاكرة النسخة)
//
// «N نتيجة» وعدد صفحات الاكتشاف يُحسبان بـ countDocuments على عشرات آلاف المستخدمين مع كل طلب
// (وكل صفحة تالية تعيد العدّ نفسه). الرقم لا يتغيّر في دقائق — يُحفظ لكل مستخدم وفلاتره.
const mongoose = require('mongoose');
const NodeCache = require('node-cache');

const cache = new NodeCache({ stdTTL: 600, checkperiod: 120, maxKeys: 20000, useClones: false });

async function cachedCount(key, compute, ttlSeconds = 600) {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const n = await compute();
    try { cache.set(key, n, ttlSeconds); } catch (_) { /* امتلأ الكاش — نكتفي بالحساب */ }
    return n;
}

// الفلتر بلا شروط _id (المستخدم نفسه، من سحبهم/حظرهم/«لست مهتماً») — على المستوى الأعلى وداخل $and
function stripIdClauses(filter) {
    const { _id, ...rest } = filter;
    if (Array.isArray(rest.$and)) {
        rest.$and = rest.$and.filter(c => !(c && Object.prototype.hasOwnProperty.call(c, '_id')));
        if (!rest.$and.length) delete rest.$and;
    }
    return rest;
}

// عدّ دقيق بلا مسح لكل مستخدم (٢٧ نوفمبر ٢٠٢٦):
//   العدد = عدّ الفلتر بلا الاستثناءات (مشترك بين كل المستخدمين بنفس الفلاتر)
//         − من يطابق الفلتر من قائمة استثناءاتي (بحث نقطي بـ _id).
// كان العدّ لكل مستخدم يمسح ~79 ألف مستخدم نشط (~500ms CPU) مرة لكل مستخدم كل 10 دقائق.
// ⚠️ excludedIds يجب أن تكون **كل** شروط _id في الفلتر (ومنها المستخدم نفسه)، ولا تستعمله لفلتر فيه _id بمساواة.
async function countExcluding(Model, filter, excludedIds, { sharedKey, userKey, ttlSeconds = 600 }) {
    const base = stripIdClauses(filter);
    const ids = [...new Set((excludedIds || []).filter(Boolean).map(String))]
        .filter(id => mongoose.isValidObjectId(id))
        .map(id => new mongoose.Types.ObjectId(id));
    const [all, excluded] = await Promise.all([
        cachedCount(sharedKey, () => Model.countDocuments(base), ttlSeconds),
        ids.length
            ? cachedCount(userKey, () => Model.countDocuments({ ...base, _id: { $in: ids } }).hint({ _id: 1 }), ttlSeconds)
            : 0
    ]);
    return Math.max(0, all - excluded);
}

module.exports = { cachedCount, countExcluding, stripIdClauses };
