// MatchHala — حالة الحضور بثلاث درجات: متصل / بعيد / غير متصل (طلب المالك ٩ ديسمبر)
//
//   online  = سوكت التطبيق في الواجهة (غرفة fg:<id>، utils/socketPresence)
//   away    = سوكت متصل والتطبيق في الخلفية (app:state {active:false})
//   offline = لا سوكت
//   + `seen` (١٨ ديسمبر): hour/day/older — التطبيق الجديد: أخضر لمن اتصل أو ظهر خلال ساعة، أصفر خلال يوم، أحمر بعده
//
// الحالة الحيّة في Redis (hash واحد مشترك بين نسخ PM2)، لأن الفحص بـ fetchSockets لكل مستخدم
// في قائمة من 200 محادثة مكلف. المدخل يُمسح عند الانقطاع النهائي، والقراءة تشترط isOnline
// في القاعدة أيضاً — فمدخل عالق بعد سقوط نسخة لا يُظهر أحداً «متصلاً» إلى الأبد.
//
// ⚠️ الخصوصية: من يخفي حضوره (stealthMode / showLastSeen=false) لا يُبثّ له شيء ولا يُعاد حضوره.

const KEY = 'presence:state';
const STALE_MS = 6 * 60 * 60 * 1000; // مدخل أقدم من هذا يُتجاهل (احتياط)

function hidesPresence(u) {
    return !!u && (u.stealthMode === true || u.privacySettings?.showLastSeen === false);
}

async function redis() {
    try { return await require('./redisClient').getClient(); } catch (_) { return null; }
}

async function setState(userId, state) {
    const c = await redis();
    if (!c) return;
    try {
        if (state === 'offline') await c.hDel(KEY, String(userId));
        else await c.hSet(KEY, String(userId), `${state}:${Date.now()}`);
    } catch (e) {
        console.error('presenceState.set:', e.message);
    }
}

/** @returns {Promise<Map<string,'online'|'away'>>} */
async function getStates(ids) {
    const out = new Map();
    if (!ids.length) return out;
    const c = await redis();
    if (!c) return out;
    try {
        const vals = await c.hmGet(KEY, ids.map(String));
        const now = Date.now();
        ids.forEach((id, i) => {
            const v = vals[i];
            if (!v) return;
            const [state, at] = v.split(':');
            if (now - Number(at) > STALE_MS) return;
            if (state === 'online' || state === 'away') out.set(String(id), state);
        });
    } catch (e) {
        console.error('presenceState.get:', e.message);
    }
    return out;
}

/**
 * الحضور العام لقائمة مستخدمين كما يراه `viewer` — بلا المخفيين ولا طرفَي الحظر.
 * @param {Array} users وثائق lean فيها _id isOnline lastLogin stealthMode privacySettings.showLastSeen
 * @returns {Promise<Object>} { <id>: { state: 'online'|'away'|'offline', lastSeen: ISO|null } }
 */
async function publicPresence(users) {
    const visible = users.filter(u => !hidesPresence(u));
    const live = await getStates(visible.filter(u => u.isOnline).map(u => String(u._id)));
    const result = {};
    for (const u of visible) {
        const id = String(u._id);
        // isOnline في القاعدة بلا مدخل في Redis (نسخة قديمة/Redis غائب) = متصل كالسابق
        const state = u.isOnline ? (live.get(id) || 'online') : 'offline';
        result[id] = {
            state,
            lastSeen: u.lastLogin ? new Date(u.lastLogin).toISOString() : null,
            seen: seenBucket(u.isOnline, u.lastLogin),
        };
    }
    return result;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * 🟢🟡🔴 درجة النشاط بلا وقت دقيق (طلب المالك ١٨ ديسمبر): أخضر خلال ساعة، أصفر خلال يوم، أحمر بعده.
 * ⚠️ lastSeen الأقدم من ساعة يُمسح لغير المشرف (middleware/lastSeenPrivacy) — فالتطبيق لا يعرف
 *    الفرق بين «قبل ساعتين» و«قبل أسبوع» إلا بهذه الدرجة. النسخ القديمة تتجاهلها.
 * @returns {'hour'|'day'|'older'|null}
 */
function seenBucket(isOnline, lastLogin, now = Date.now()) {
    if (isOnline) return 'hour';
    if (!lastLogin) return null;
    const ago = now - new Date(lastLogin).getTime();
    if (ago < HOUR_MS) return 'hour';
    if (ago < DAY_MS) return 'day';
    return 'older';
}

module.exports = { hidesPresence, setState, getStates, publicPresence, seenBucket, PRESENCE_SELECT: 'isOnline lastLogin stealthMode privacySettings.showLastSeen' };
