// 🎵 أغنية الملف (utils/profileSong.js) — هلا+
// GET    /api/mobile/profile-song         ← { song, saved }
// PUT    /api/mobile/profile-song         { trackId }  — 403 PROFILE_SONG_PREMIUM_REQUIRED، 404 TRACK_NOT_FOUND
// DELETE /api/mobile/profile-song
// يظهر للآخرين في /users/:id/profile (`profileSong`)

const express = require('express');
const router = express.Router();
const User = require('../../models/User');
const { protect } = require('../../middleware/auth');
const { lookupTrack, publicSong } = require('../../utils/profileSong');

const premiumNow = (u) => !!(u?.isPremium && u.premiumExpiresAt && new Date(u.premiumExpiresAt) > new Date());

router.get('/profile-song', protect, async (req, res) => {
    const me = await User.findById(req.user._id).select('profileSong isPremium premiumExpiresAt').lean();
    res.json({ success: true, data: { song: publicSong(me?.profileSong, premiumNow(me)), saved: publicSong(me?.profileSong, true) } });
});

router.put('/profile-song', protect, async (req, res) => {
    try {
        if (!premiumNow(req.user)) {
            return res.status(403).json({ success: false, code: 'PROFILE_SONG_PREMIUM_REQUIRED', message: 'أغنية الملف ميزة لمشتركي هلا+' });
        }
        const { song, error } = await lookupTrack(req.body?.trackId);
        if (error === 'TRACK_INVALID') return res.status(400).json({ success: false, code: error, message: 'أغنية غير صالحة' });
        if (error === 'TRACK_NOT_FOUND') return res.status(404).json({ success: false, code: error, message: 'لم نجد هذه الأغنية' });
        if (error) return res.status(502).json({ success: false, code: error, message: 'تعذّر الوصول إلى Apple Music، حاول لاحقاً' });
        await User.updateOne({ _id: req.user._id }, { $set: { profileSong: song } });
        res.json({ success: true, data: { song: publicSong(song, true) } });
    } catch (err) {
        console.error('خطأ في حفظ أغنية الملف:', err);
        res.status(500).json({ success: false, message: 'فشل الحفظ' });
    }
});

router.delete('/profile-song', protect, async (req, res) => {
    await User.updateOne({ _id: req.user._id }, { $unset: { profileSong: 1 } });
    res.json({ success: true, data: { song: null } });
});

module.exports = router;
