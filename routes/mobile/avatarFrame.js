// 🖼️ إطار الصورة (utils/avatarFrame.js)
// GET /api/mobile/avatar-frame   ← { frame, saved, catalog: {id: 'free'|'plus'} }
// PUT /api/mobile/avatar-frame   { frame: '<id>' | null }
// يظهر للآخرين في: /users/:id/profile، /swipes/cards، /users/search، و`avatarFrames` في POST /statuses

const express = require('express');
const router = express.Router();
const User = require('../../models/User');
const { protect } = require('../../middleware/auth');
const { FRAMES, publicAvatarFrame, validateFrame } = require('../../utils/avatarFrame');

router.get('/avatar-frame', protect, async (req, res) => {
    const me = await User.findById(req.user._id).select('avatarFrame isPremium').lean();
    res.json({
        success: true,
        data: { frame: publicAvatarFrame(me?.avatarFrame, me?.isPremium), saved: me?.avatarFrame || null, catalog: FRAMES }
    });
});

router.put('/avatar-frame', protect, async (req, res) => {
    try {
        const { frame, error } = validateFrame(req.body?.frame, !!req.user.isPremium);
        if (error) return res.status(error.httpStatus).json({ success: false, code: error.code, message: error.message });
        await User.updateOne({ _id: req.user._id }, frame ? { $set: { avatarFrame: frame } } : { $unset: { avatarFrame: 1 } });
        res.json({ success: true, data: { frame } });
    } catch (err) {
        console.error('خطأ في حفظ إطار الصورة:', err);
        res.status(500).json({ success: false, message: 'فشل الحفظ' });
    }
});

module.exports = router;
