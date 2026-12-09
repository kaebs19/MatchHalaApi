// 🖼️ غلاف الملف الشخصي (٩ ديسمبر ٢٠٢٦، طلب المالك — تصميم الملف الجديد)
// الجاهز مجاني = خلفيات القصة النصّية في التطبيق (`TextStoryBackdrop.id`) — لا رفع ولا إشراف.
// الصورة الخاصة لهلا+ وحدها، تمرّ على كشف العُري، وتُسقط **عند القراءة** لغير المشترك (تعود بالتجديد).
// ⚠️ معرّف جديد: هنا وفي التطبيق (`TextStoryBackdrops.swift`) معاً — المجهول يُتجاهل.

const PRESETS = [
    'night', 'lavender', 'sage', 'dustyRose', 'sand', 'cream', 'mist', 'sea', 'peach', 'charcoal',
    'hearts', 'roses', 'loveNight', 'loveLetter', 'blush',
    'pitch', 'footballs', 'court', 'trophy', 'running',
    'party', 'balloons', 'gifts', 'eid', 'birthday',
    'starryNight', 'ocean', 'leaves', 'coffee', 'blossom',
    'classic0', 'classic1', 'classic2', 'classic3', 'classic4', 'classic5', 'classic6', 'classic7'
];
const PRESET_SET = new Set(PRESETS);

function validatePreset(value) {
    if (value === null || value === undefined || value === '') return { preset: null };
    if (typeof value !== 'string' || !PRESET_SET.has(value)) {
        return { error: { httpStatus: 400, code: 'COVER_INVALID', message: 'غلاف غير معروف' } };
    }
    return { preset: value };
}

/** ما يراه الآخرون: الصورة للمشترك وحده، وإلا الجاهز إن وُجد */
function publicCover(stored, isPremium, toUrl = (u) => u) {
    if (!stored) return null;
    const preset = PRESET_SET.has(stored.preset) ? stored.preset : null;
    // ✨ الحركة لهلا+ وحدها (تُسقط عند القراءة كالصورة)
    const animated = !!(stored.animated && isPremium && preset);
    if (stored.photo && isPremium) return { photo: toUrl(stored.photo), preset };
    return preset ? (animated ? { preset, animated } : { preset }) : null;
}

module.exports = { PRESETS, validatePreset, publicCover };
