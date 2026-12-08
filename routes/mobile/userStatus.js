// 💭 حالة المستخدم (utils/userStatus.js)
// GET    /api/mobile/status            ← حالتي (null إن لم توجد أو انتهت)
// PUT    /api/mobile/status            { text, emoji, duration: '24h'|'forever' } — النصّ يمرّ على الفلاتر
// DELETE /api/mobile/status            ← مسح حالتي
// POST   /api/mobile/statuses          { userIds } ← { statuses: { id: status }, presence: { id: {state, lastSeen} } } لقائمة المحادثات وشريط الأصدقاء
//   (قائمة المحادثات تُزامَن بالتفاضل بـ updatedAt المحادثة — الحالة فيها كانت ستبقى قديمة، فنداء مستقل)

const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const User = require('../../models/User');
const { protect } = require('../../middleware/auth');
const { checkBannedWords } = require('../bannedWords');
const { detectExternalPromotion } = require('../../utils/externalPromotionDetector');
const { isUserFullyBanned } = require('./helpers');
const { STATUS_TEXT_MAX, STATUS_BATCH_MAX, publicStatus, normalizeInput } = require('../../utils/userStatus');
const { publicNameStyle } = require('../../utils/nameStyle');
const { publicAvatarFrame } = require('../../utils/avatarFrame');
const { publicPresence, PRESENCE_SELECT } = require('../../utils/presenceState');

router.get('/status', protect, async (req, res) => {
    const me = await User.findById(req.user._id).select('userStatus').lean();
    res.json({ success: true, data: { status: publicStatus(me?.userStatus), textMax: STATUS_TEXT_MAX } });
});

router.put('/status', protect, async (req, res) => {
    try {
        const { status, error } = normalizeInput(req.body);
        if (error) return res.status(error.httpStatus).json({ success: false, code: error.code, message: error.message });
        if (status.text && (detectExternalPromotion(status.text).detected || (await checkBannedWords(status.text)).hasBannedWords)) {
            return res.status(422).json({
                success: false,
                code: 'STATUS_TEXT_BLOCKED',
                message: 'الحالة فيها محتوى غير مسموح (حسابات خارجية أو كلمات محظورة) — عدّلها وأعد المحاولة'
            });
        }
        await User.updateOne({ _id: req.user._id }, { $set: { userStatus: status } });
        res.json({ success: true, data: { status: publicStatus(status) } });
    } catch (err) {
        console.error('خطأ في حفظ الحالة:', err);
        res.status(500).json({ success: false, message: 'فشل الحفظ' });
    }
});

router.delete('/status', protect, async (req, res) => {
    await User.updateOne({ _id: req.user._id }, { $unset: { userStatus: 1 } });
    res.json({ success: true, data: { status: null } });
});

router.post('/statuses', protect, async (req, res) => {
    try {
        const raw = Array.isArray(req.body?.userIds) ? req.body.userIds : [];
        const ids = [...new Set(raw.map(String))]
            .filter(id => mongoose.isValidObjectId(id))
            .slice(0, STATUS_BATCH_MAX);
        if (!ids.length) return res.json({ success: true, data: { statuses: {}, nameStyles: {}, avatarFrames: {}, presence: {} } });

        const me = String(req.user._id);
        const myBlocked = new Set((req.user.blockedUsers || []).map(String));
        const now = new Date();
        // الحالة أو خلفية الاسم (nameStyles — النسخ القديمة تتجاهله)
        const users = await User.find({
            _id: { $in: ids },
            $or: [
                { 'userStatus.updatedAt': { $exists: true }, $or: [{ 'userStatus.expiresAt': null }, { 'userStatus.expiresAt': { $gt: now } }] },
                { nameStyle: { $exists: true } },
                { avatarFrame: { $exists: true } }
            ]
        }).select('userStatus nameStyle avatarFrame isPremium isActive bannedWords suspension blockedUsers selfHidden.active').lean();

        const statuses = {};
        const nameStyles = {};
        const avatarFrames = {};
        for (const u of users) {
            const id = String(u._id);
            if (id !== me) {
                if (isUserFullyBanned(u) || myBlocked.has(id)) continue;
                if ((u.blockedUsers || []).some(b => String(b) === me)) continue;
            }
            const s = publicStatus(u.userStatus, now.getTime());
            if (s) statuses[id] = s;
            const style = publicNameStyle(u.nameStyle, u.isPremium);
            if (style) nameStyles[id] = style;
            const frame = publicAvatarFrame(u.avatarFrame, u.isPremium);
            if (frame) avatarFrames[id] = frame;
        }
        // 🟢🟡 متصل/بعيد/غير متصل — هنا لأن قائمة المحادثات تُزامَن بالتفاضل فلا يتحدّث حضورها (النسخ القديمة تتجاهله)
        const presenceUsers = await User.find({ _id: { $in: ids.filter(id => id !== me) } })
            .select(`${PRESENCE_SELECT} isActive bannedWords suspension blockedUsers`).lean();
        const visible = presenceUsers.filter(u => {
            const id = String(u._id);
            if (u.isActive === false || isUserFullyBanned(u) || myBlocked.has(id)) return false;
            return !(u.blockedUsers || []).some(b => String(b) === me);
        });
        const presence = await publicPresence(visible);
        res.json({ success: true, data: { statuses, nameStyles, avatarFrames, presence } });
    } catch (err) {
        console.error('خطأ في جلب الحالات:', err);
        res.status(500).json({ success: false, message: 'فشل جلب الحالات' });
    }
});

module.exports = router;
