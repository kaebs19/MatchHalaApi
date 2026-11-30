// 💬 أسئلة التعارف في الملف (config/profilePrompts.js)
// GET  /api/mobile/profile-prompts      ← القائمة + أجوبتي
// PUT  /api/mobile/profile-prompts      { prompts: [{ key, answer }] } (حتى 3) — الأجوبة تمرّ على فلتر الترويج والكلمات المحظورة

const express = require('express');
const router = express.Router();
const User = require('../../models/User');
const { protect } = require('../../middleware/auth');
const { checkBannedWords } = require('../bannedWords');
const { detectExternalPromotion } = require('../../utils/externalPromotionDetector');
const { PROFILE_PROMPTS, PROMPTS_MAX, PROMPT_ANSWER_MAX, serializePrompts, byKey } = require('../../config/profilePrompts');

router.get('/profile-prompts', protect, async (req, res) => {
    const me = await User.findById(req.user._id).select('prompts').lean();
    res.json({
        success: true,
        data: {
            prompts: PROFILE_PROMPTS,
            mine: serializePrompts(me?.prompts),
            max: PROMPTS_MAX,
            answerMax: PROMPT_ANSWER_MAX
        }
    });
});

router.put('/profile-prompts', protect, async (req, res) => {
    try {
        const input = Array.isArray(req.body?.prompts) ? req.body.prompts : null;
        if (!input || input.length > PROMPTS_MAX) {
            return res.status(400).json({ success: false, message: `حتى ${PROMPTS_MAX} أسئلة`, code: 'PROMPTS_INVALID' });
        }
        const seen = new Set();
        const clean = [];
        for (const item of input) {
            const key = typeof item?.key === 'string' ? item.key : '';
            const answer = typeof item?.answer === 'string' ? item.answer.trim().replace(/\n{3,}/g, '\n\n') : '';
            if (!byKey.has(key) || seen.has(key) || !answer || answer.length > PROMPT_ANSWER_MAX) {
                return res.status(400).json({ success: false, message: `كل جواب حتى ${PROMPT_ANSWER_MAX} حرفاً، وبلا تكرار للسؤال`, code: 'PROMPTS_INVALID' });
            }
            if (detectExternalPromotion(answer).detected || (await checkBannedWords(answer)).hasBannedWords) {
                return res.status(422).json({
                    success: false,
                    code: 'PROMPT_TEXT_BLOCKED',
                    message: 'أحد الأجوبة فيه محتوى غير مسموح (حسابات خارجية أو كلمات محظورة) — عدّله وأعد المحاولة',
                    data: { key }
                });
            }
            seen.add(key);
            clean.push({ key, answer });
        }
        await User.updateOne({ _id: req.user._id }, { $set: { prompts: clean } });
        res.json({ success: true, data: { mine: serializePrompts(clean) } });
    } catch (error) {
        console.error('خطأ في حفظ أسئلة التعارف:', error);
        res.status(500).json({ success: false, message: 'فشل الحفظ' });
    }
});

module.exports = router;
