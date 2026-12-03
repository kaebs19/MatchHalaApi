// ✨ خلفية الاسم (utils/nameStyle.js)
// GET /api/mobile/name-style   ← { style, saved, catalog: {part: {id: 'free'|'plus'}} }
// PUT /api/mobile/name-style   { style: { bg, shape, color, weight, deco } | null }
// تظهر للآخرين في: /users/:id/profile، /swipes/cards، /users/search، و`nameStyles` في POST /statuses (القائمة والترويسة)

const express = require('express');
const router = express.Router();
const User = require('../../models/User');
const { protect } = require('../../middleware/auth');
const { CATALOG, publicNameStyle, validateChoice } = require('../../utils/nameStyle');

router.get('/name-style', protect, async (req, res) => {
    const me = await User.findById(req.user._id).select('nameStyle isPremium').lean();
    res.json({
        success: true,
        data: { style: publicNameStyle(me?.nameStyle, me?.isPremium), saved: me?.nameStyle || null, catalog: CATALOG }
    });
});

router.put('/name-style', protect, async (req, res) => {
    try {
        const { style, error } = validateChoice(req.body?.style, !!req.user.isPremium);
        if (error) return res.status(error.httpStatus).json({ success: false, code: error.code, message: error.message });
        await User.updateOne({ _id: req.user._id }, style ? { $set: { nameStyle: style } } : { $unset: { nameStyle: 1 } });
        res.json({ success: true, data: { style } });
    } catch (err) {
        console.error('خطأ في حفظ خلفية الاسم:', err);
        res.status(500).json({ success: false, message: 'فشل الحفظ' });
    }
});

module.exports = router;
