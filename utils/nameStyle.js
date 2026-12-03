// ✨ خلفية الاسم: تصميم جاهز (تدرّج + لمعة) خلف اسم المستخدم في الملف والاكتشاف والبحث والمحادثة وقائمتها.
// الخادم يحفظ المعرّف وحده — الألوان والرسم في التطبيق (`NameStyle.swift`).
// ⚠️ معرّف جديد هنا يحتاج تصميماً بالاسم نفسه في التطبيق (النسخ التي لا تعرفه تعرض الاسم عادياً).
// تصاميم هلا+ تُخفى عند القراءة إن لم يكن صاحبها مشتركاً (isPremium يُصفَّر عند الانتهاء في auth وفي السكربت الدوري)
// — لا تُمسح من القاعدة، فتعود إن جدّد.

const NAME_STYLES = [
    // مجانية: تدرّج بلا لمعة
    { id: 'rose', premium: false },
    { id: 'ocean', premium: false },
    { id: 'mint', premium: false },
    // هلا+: تدرّج + لمعة متحرّكة + توهّج
    { id: 'gold', premium: true },
    { id: 'sunset', premium: true },
    { id: 'aurora', premium: true },
    { id: 'neon', premium: true },
    { id: 'fire', premium: true },
    { id: 'royal', premium: true },
    { id: 'galaxy', premium: true },
    { id: 'rainbow', premium: true },
    { id: 'diamond', premium: true }
];
const BY_ID = new Map(NAME_STYLES.map(s => [s.id, s]));

/// المعرّف كما يُرسل للتطبيق — null إن لم يوجد أو كان لهلا+ وصاحبه غير مشترك
function publicNameStyle(style, isPremium) {
    const def = typeof style === 'string' ? BY_ID.get(style) : null;
    if (!def) return null;
    if (def.premium && !isPremium) return null;
    return def.id;
}

/// يتحقق من اختيار المستخدم: { style } (null = إزالة) أو { error }
function validateChoice(style, isPremium) {
    if (style === null || style === undefined || style === '' || style === 'none') return { style: null };
    const def = typeof style === 'string' ? BY_ID.get(style) : null;
    if (!def) return { error: { httpStatus: 400, code: 'NAME_STYLE_INVALID', message: 'تصميم غير معروف' } };
    if (def.premium && !isPremium) {
        return { error: { httpStatus: 403, code: 'NAME_STYLE_PREMIUM_REQUIRED', message: 'هذا التصميم لمشتركي هلا+' } };
    }
    return { style: def.id };
}

module.exports = { NAME_STYLES, publicNameStyle, validateChoice };
