// ✨ مظهر الاسم: خلفية (فرشاة/قلم تحديد/كبسولة) + لون النصّ + سُمكه + زخرفة جاهزة حوله.
// في الملف والاكتشاف والبحث والمحادثة وقائمتها. الخادم يحفظ المعرّفات وحدها — الرسم في التطبيق (`NameStyle.swift`).
// المجاني بسيط (3 خلفيات، الفرشاة، 4 ألوان، عادي/عريض، 3 زخارف)، وهلا+ الباقي + اللمعة.
// ⚠️ معرّف جديد هنا يحتاج رسماً بالاسم نفسه في التطبيق (المجهول يُتجاهل هناك).
// مكوّنات هلا+ تُسقط عند القراءة لغير المشترك (isPremium يُصفَّر عند الانتهاء) — لا تُمسح، فتعود بالتجديد.
// الزخارف رموز جاهزة فقط — لا نصّ حرّ (يتجاوز فلتر الترويج).

const FREE = 'free', PLUS = 'plus';
const CATALOG = {
    bg: {
        black: FREE, rose: FREE, ocean: FREE, mint: FREE,
        gold: PLUS, sunset: PLUS, aurora: PLUS, neon: PLUS, fire: PLUS,
        royal: PLUS, galaxy: PLUS, rainbow: PLUS, diamond: PLUS
    },
    shape: { brush: FREE, marker: PLUS, pill: PLUS },
    color: {
        white: FREE, pink: FREE, sky: FREE, yellow: FREE,
        gold: PLUS, mint: PLUS, lavender: PLUS, coral: PLUS, black: PLUS,
        goldGrad: PLUS, rainbowGrad: PLUS, neonGrad: PLUS, sunsetGrad: PLUS, iceGrad: PLUS
    },
    weight: { regular: FREE, bold: FREE, light: PLUS, black: PLUS },
    deco: {
        sparkle: FREE, heart: FREE, star: FREE,
        wings: PLUS, crown: PLUS, brackets: PLUS, flower: PLUS, moon: PLUS, fleur: PLUS,
        swirl: PLUS, bird: PLUS, stars: PLUS, fire: PLUS, diamond: PLUS, butterfly: PLUS, rose: PLUS
    }
};
const PARTS = Object.keys(CATALOG);
const isNone = v => v === null || v === undefined || v === '' || v === 'none' || v === 'default';

/// القديم كان معرّف خلفية نصّاً
function normalizeStored(stored) {
    if (!stored) return null;
    if (typeof stored === 'string') return { bg: stored };
    return typeof stored === 'object' ? stored : null;
}

/// المظهر كما يُرسل للتطبيق — بلا مكوّنات هلا+ لغير المشترك، وnull إن لم يبقَ شيء
function publicNameStyle(stored, isPremium) {
    const s = normalizeStored(stored);
    if (!s) return null;
    const out = {};
    for (const part of PARTS) {
        const tier = CATALOG[part][s[part]];
        if (!tier || (tier === PLUS && !isPremium)) continue;
        out[part] = s[part];
    }
    return Object.keys(out).length ? out : null;
}

/// يتحقق من اختيار المستخدم: { style } (null = إزالة الكل) أو { error }
function validateChoice(input, isPremium) {
    if (isNone(input)) return { style: null };
    const s = normalizeStored(input);
    if (!s) return { error: { httpStatus: 400, code: 'NAME_STYLE_INVALID', message: 'صيغة غير صحيحة' } };
    const out = {};
    for (const part of PARTS) {
        const v = s[part];
        if (isNone(v)) continue;
        const tier = typeof v === 'string' ? CATALOG[part][v] : undefined;
        if (!tier) return { error: { httpStatus: 400, code: 'NAME_STYLE_INVALID', message: `خيار غير معروف: ${part}` } };
        if (tier === PLUS && !isPremium) {
            return { error: { httpStatus: 403, code: 'NAME_STYLE_PREMIUM_REQUIRED', message: 'هذا الخيار لمشتركي هلا+' } };
        }
        out[part] = v;
    }
    return { style: Object.keys(out).length ? out : null };
}

module.exports = { CATALOG, publicNameStyle, validateChoice };
