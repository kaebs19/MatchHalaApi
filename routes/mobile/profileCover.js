// 🖼️ غلاف الملف الشخصي (utils/profileCover.js)
// GET    /api/mobile/profile-cover          ← { cover, saved, presets }
// PUT    /api/mobile/profile-cover          { preset: '<id>' | null }  — الجاهز يحلّ محلّ الصورة
// POST   /api/mobile/profile-cover/photo    multipart `coverPhoto` — هلا+ وحده، كشف العُري
// DELETE /api/mobile/profile-cover          — بلا غلاف
// يظهر للآخرين في /users/:id/profile (`profileCover`)

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const User = require('../../models/User');
const { protect } = require('../../middleware/auth');
const upload = require('../../config/multer');
const { processImage } = require('../../utils/imageProcessor');
const { getFullUrl } = require('./helpers');
const { PRESETS, validatePreset, publicCover } = require('../../utils/profileCover');

const removeFile = (rel) => {
    if (!rel) return;
    const p = path.join(__dirname, '..', '..', rel);
    fs.promises.unlink(p).catch(() => {});
};
const cleanup = (req) => { if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => {}); };

router.get('/profile-cover', protect, async (req, res) => {
    const me = await User.findById(req.user._id).select('profileCover isPremium').lean();
    res.json({
        success: true,
        data: {
            cover: publicCover(me?.profileCover, me?.isPremium, getFullUrl),
            saved: me?.profileCover ? { preset: me.profileCover.preset || null, photo: me.profileCover.photo ? getFullUrl(me.profileCover.photo) : null } : null,
            presets: PRESETS
        }
    });
});

router.put('/profile-cover', protect, async (req, res) => {
    try {
        const { preset, error } = validatePreset(req.body?.preset);
        if (error) return res.status(error.httpStatus).json({ success: false, code: error.code, message: error.message });
        const animated = req.body?.animated === true;
        if (animated && !req.user.isPremium) {
            return res.status(403).json({ success: false, code: 'COVER_PREMIUM_REQUIRED', message: 'الغلاف المتحرّك ميزة لمشتركي هلا+' });
        }
        const me = await User.findById(req.user._id).select('profileCover').lean();
        if (preset) {
            await User.updateOne({ _id: req.user._id }, { $set: { 'profileCover.preset': preset, 'profileCover.animated': animated && !!preset, 'profileCover.updatedAt': new Date() }, $unset: { 'profileCover.photo': 1 } });
        } else {
            await User.updateOne({ _id: req.user._id }, { $unset: { profileCover: 1 } });
        }
        removeFile(me?.profileCover?.photo);
        res.json({ success: true, data: { cover: preset ? (animated ? { preset, animated } : { preset }) : null } });
    } catch (err) {
        console.error('خطأ في حفظ الغلاف:', err);
        res.status(500).json({ success: false, message: 'فشل الحفظ' });
    }
});

router.post('/profile-cover/photo', protect, upload.single('coverPhoto'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'الصورة مطلوبة' });
        if (!req.user.isPremium) {
            cleanup(req);
            return res.status(403).json({ success: false, code: 'COVER_PREMIUM_REQUIRED', message: 'الغلاف بصورتك ميزة لمشتركي هلا+' });
        }
        const r = req.user.restrictions;
        if (r?.photoBlocked && (!r.photoBlockedUntil || new Date(r.photoBlockedUntil) > new Date())) {
            cleanup(req);
            return res.status(403).json({ success: false, code: 'PHOTO_BLOCKED', message: 'تم منعك من تغيير الصور مؤقتاً' });
        }
        // 🛡️ كشف العُري — المكشوف يُمنع ويُحفظ للمراجعة (بلا تحذير «متأكد»: الغلاف ليس صورة هوية)
        const nudity = await require('../../utils/nudity').blockIfNude({ filePath: req.file.path, userId: req.user._id, source: 'cover' });
        if (nudity && !nudity.published) return res.status(nudity.status).json(nudity.body);

        const processed = await processImage(req.file.path, { prefix: 'cover' });
        const me = await User.findById(req.user._id).select('profileCover').lean();
        await User.updateOne({ _id: req.user._id }, { $set: { 'profileCover.photo': processed.original, 'profileCover.updatedAt': new Date() } });
        removeFile(me?.profileCover?.photo);
        if (processed.thumbnail && processed.thumbnail !== processed.original) removeFile(processed.thumbnail);
        if (processed.medium && processed.medium !== processed.original) removeFile(processed.medium);
        res.json({ success: true, data: { cover: { photo: getFullUrl(processed.original), preset: me?.profileCover?.preset || null } } });
    } catch (err) {
        cleanup(req);
        console.error('خطأ في رفع الغلاف:', err);
        res.status(500).json({ success: false, message: 'فشل رفع الصورة' });
    }
});

router.delete('/profile-cover', protect, async (req, res) => {
    const me = await User.findById(req.user._id).select('profileCover').lean();
    await User.updateOne({ _id: req.user._id }, { $unset: { profileCover: 1 } });
    removeFile(me?.profileCover?.photo);
    res.json({ success: true, data: { cover: null } });
});

module.exports = router;
