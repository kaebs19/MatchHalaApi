// 🖼️ إطار الصورة: معرّف واحد من قائمة ثابتة (تصاميم في التطبيق، حزمة hala-avatar-frames)
// المجاني 6، والباقي لهلا+ — يُسقط عند القراءة لغير المشترك (لا يُمسح: يعود بالتجديد)، كمظهر الاسم.
// ⚠️ معرّف جديد: هنا وفي التطبيق (`AvatarFrame.all`) معاً — المجهول يُتجاهل.

const FREE = 'free', PLUS = 'plus';

const FRAMES = {
    'glass-noir': FREE, 'pink-double': FREE, 'pearl-dots': FREE, 'twin-hearts': FREE, 'violet-star': FREE, 'brush-noir': FREE,
    'crown-gold': PLUS, 'crown-tiara': PLUS, 'crown-tilt': PLUS, 'laurel-gold': PLUS, 'jewel-ring': PLUS, 'wings-gold': PLUS,
    'rose-wreath': PLUS, 'butterflies': PLUS, 'green-leaves': PLUS, 'flying-hearts': PLUS, 'moon-stars': PLUS, 'pink-clouds': PLUS,
    'flame': PLUS, 'neon-volt': PLUS, 'galaxy': PLUS, 'diamond': PLUS, 'rainbow': PLUS, 'lightning': PLUS,
    'wings-royal': PLUS, 'wings-angel': PLUS, 'laurel-emerald': PLUS, 'laurel-rose': PLUS, 'storm': PLUS, 'crown-laurel': PLUS, 'fire-crown': PLUS
};

/** ما يراه الآخرون: المعرّف، أو null (لا إطار / مجهول / هلا+ بلا اشتراك) */
function publicAvatarFrame(stored, isPremium) {
    if (typeof stored !== 'string' || !stored) return null;
    const tier = FRAMES[stored];
    if (!tier || (tier === PLUS && !isPremium)) return null;
    return stored;
}

/** تحقق الاختيار: null = إزالة الإطار */
function validateFrame(input, isPremium) {
    if (input === null || input === undefined || input === '') return { frame: null };
    if (typeof input !== 'string' || !FRAMES[input]) {
        return { error: { httpStatus: 400, code: 'AVATAR_FRAME_INVALID', message: 'إطار غير معروف' } };
    }
    if (FRAMES[input] === PLUS && !isPremium) {
        return { error: { httpStatus: 403, code: 'AVATAR_FRAME_PREMIUM_REQUIRED', message: 'هذا الإطار لمشتركي هلا+' } };
    }
    return { frame: input };
}

module.exports = { FRAMES, publicAvatarFrame, validateFrame };
