// 💭 حالة المستخدم: نصّ قصير (≤60) + إيموجي، 24 ساعة أو دائمة.
// حقل مستقل عن النبذة — يظهر تحت الاسم في الملف وترويسة المحادثة، وفقاعة فوق الصورة في
// قائمة المحادثات وشريط الأصدقاء. النصّ يمرّ على فلتر الترويج والكلمات المحظورة؛ المشرف يحذفها.
// الانتهاء يُحسب عند القراءة (`publicStatus`) — لا مهمة دورية.

const STATUS_TEXT_MAX = 60;
const STATUS_DURATIONS = { '24h': 24 * 60 * 60 * 1000, forever: null };
/// قائمة دفعة واحدة في `POST /statuses` (القائمة/الشريط)
const STATUS_BATCH_MAX = 200;

/// إيموجي واحد (قد يتكوّن من عدة نقاط: لون البشرة، العائلات، الأعلام)
const EMOJI_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}‍️⃣]*$/u;

function isSingleEmoji(value) {
    if (typeof value !== 'string' || !value || value.length > 16) return false;
    if (!EMOJI_RE.test(value)) return false;
    // عنقود واحد فقط ("😀😀" مرفوض)
    if (typeof Intl.Segmenter === 'function') {
        return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)].length === 1;
    }
    return true;
}

/// الحالة كما تُرسل للتطبيق — null إن كانت فارغة أو منتهية
function publicStatus(status, now = Date.now()) {
    if (!status) return null;
    const text = typeof status.text === 'string' ? status.text : '';
    const emoji = typeof status.emoji === 'string' ? status.emoji : '';
    if (!text && !emoji) return null;
    const expiresAt = status.expiresAt ? new Date(status.expiresAt) : null;
    if (expiresAt && expiresAt.getTime() <= now) return null;
    return {
        text,
        emoji,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        updatedAt: status.updatedAt ? new Date(status.updatedAt).toISOString() : null
    };
}

/// يتحقق من المُدخل ويعيد { status } أو { error: {code, message, httpStatus} }
function normalizeInput(body, now = Date.now()) {
    const text = typeof body?.text === 'string' ? body.text.replace(/\s+/g, ' ').trim() : '';
    const emoji = typeof body?.emoji === 'string' ? body.emoji.trim() : '';
    const duration = body?.duration ?? '24h';
    if (!Object.prototype.hasOwnProperty.call(STATUS_DURATIONS, duration)) {
        return { error: { httpStatus: 400, code: 'STATUS_INVALID', message: 'المدة: 24 ساعة أو دائمة' } };
    }
    if (!text && !emoji) {
        return { error: { httpStatus: 400, code: 'STATUS_INVALID', message: 'اكتب حالة أو اختر إيموجي' } };
    }
    if ([...text].length > STATUS_TEXT_MAX) {
        return { error: { httpStatus: 400, code: 'STATUS_INVALID', message: `الحالة حتى ${STATUS_TEXT_MAX} حرفاً` } };
    }
    if (emoji && !isSingleEmoji(emoji)) {
        return { error: { httpStatus: 400, code: 'STATUS_INVALID', message: 'إيموجي واحد فقط' } };
    }
    const ms = STATUS_DURATIONS[duration];
    return {
        status: {
            text,
            emoji,
            expiresAt: ms ? new Date(now + ms) : null,
            updatedAt: new Date(now)
        }
    };
}

module.exports = { STATUS_TEXT_MAX, STATUS_DURATIONS, STATUS_BATCH_MAX, isSingleEmoji, publicStatus, normalizeInput };
