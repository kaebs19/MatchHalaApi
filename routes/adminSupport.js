// 💬 محادثات «فريق هلا» في اللوحة (utils/supportThread.js)
// GET  /api/admin/support?filter=unread|all&page=1   ← المحادثات (غير المقروءة أولاً)
// GET  /api/admin/support/:userId                     ← المحادثة كاملة + تصفير غير المقروء للفريق
// POST /api/admin/support/:userId/messages { text, reportId? } أو multipart مع image ← ردّ المشرف (push + سوكت)
// الحسابات المحذوفة لا تظهر (userDeleted — تُعلَّم في cleanupDeletedUser أو حين تُكتشف هنا)

const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { protect, adminOnly } = require('../middleware/auth');
const SupportThread = require('../models/SupportThread');
const User = require('../models/User');
const support = require('../utils/supportThread');
const supportImages = require('../utils/supportImages');
const fs = require('fs');

const PAGE = 30;

router.get('/', protect, adminOnly, async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const live = { userDeleted: { $ne: true } };
        const q = req.query.filter === 'unread' ? { ...live, unreadForTeam: { $gt: 0 } } : live;
        const [found, total, unreadThreads] = await Promise.all([
            SupportThread.find(q, { user: 1, unreadForTeam: 1, unreadForUser: 1, lastMessageAt: 1, messages: { $slice: -1 } })
                .sort({ unreadForTeam: -1, lastMessageAt: -1 })
                .skip((page - 1) * PAGE).limit(PAGE)
                .lean(),
            SupportThread.countDocuments(q),
            SupportThread.countDocuments({ ...live, unreadForTeam: { $gt: 0 } })
        ]);
        // ⚠️ بلا populate: يُبدِّل المحذوف بـ null فيضيع معرّفه
        const users = new Map((await User.find({ _id: { $in: found.map(t => t.user) } }).select('name email profileImage').lean())
            .map(u => [String(u._id), u]));
        // حساب حُذف بغير مسار الحذف المعتاد (أو قبل الميزة) ← يُعلَّم ويختفي من الآن
        const orphans = found.filter(t => !users.has(String(t.user))).map(t => t.user);
        if (orphans.length) {
            await SupportThread.updateMany({ user: { $in: orphans } }, { $set: { userDeleted: true, unreadForTeam: 0 } }).catch(() => {});
        }
        const threads = found.filter(t => users.has(String(t.user))).map(t => ({ ...t, user: users.get(String(t.user)) }));
        res.json({
            success: true,
            data: {
                threads: threads.map(t => ({
                    userId: t.user?._id ? String(t.user._id) : String(t.user),
                    user: t.user?._id ? { name: t.user.name, email: t.user.email, profileImage: t.user.profileImage } : null,
                    unreadForTeam: t.unreadForTeam || 0,
                    seenByUser: (t.unreadForUser || 0) === 0,
                    lastMessageAt: t.lastMessageAt,
                    lastMessage: t.messages?.[0] ? support.publicMessage(t.messages[0]) : null
                })),
                total, unreadThreads, page, pages: Math.ceil(total / PAGE)
            }
        });
    } catch (e) {
        console.error('admin/support:', e.message);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.get('/:userId', protect, adminOnly, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.userId)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const t = await SupportThread.findOneAndUpdate(
            { user: req.params.userId }, { $set: { unreadForTeam: 0 } }, { new: true }
        ).lean();
        const user = await User.findById(req.params.userId).select('name email profileImage').lean();
        res.json({
            success: true,
            data: {
                user: user ? { id: String(user._id), name: user.name, email: user.email, profileImage: user.profileImage } : null,
                messages: (t?.messages || []).map(support.publicMessage),
                seenByUser: (t?.unreadForUser || 0) === 0
            }
        });
    } catch (e) {
        console.error('admin/support/:id:', e.message);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.post('/:userId/messages', protect, adminOnly, supportImages.receiveImage, async (req, res) => {
    const uploaded = req.file?.path || null;
    const reject = (status, message) => {
        if (uploaded) { try { fs.unlinkSync(uploaded); } catch (_) {} }
        return res.status(status).json({ success: false, message });
    };
    try {
        if (!mongoose.isValidObjectId(req.params.userId)) return reject(400, 'معرّف غير صالح');
        const text = String(req.body?.text || '').trim();
        if (!text && !uploaded) return reject(400, 'اكتب الردّ أو أرفق صورة');
        if (!(await User.exists({ _id: req.params.userId }))) return reject(404, 'المستخدم غير موجود');
        const reportId = mongoose.isValidObjectId(req.body?.reportId) ? req.body.reportId : null;
        let image = null;
        if (uploaded) {
            image = await supportImages.store(uploaded);
            if (!image) return res.status(400).json({ success: false, message: 'ملف الصورة غير صالح' });
        }
        const saved = await support.postTeamText(req.params.userId, text, { adminId: req.user._id, reportId, image });
        await SupportThread.updateOne({ user: req.params.userId }, { $set: { unreadForTeam: 0 } });
        res.status(201).json({ success: true, data: { message: support.publicMessage(saved) } });
    } catch (e) {
        if (uploaded) { try { fs.unlinkSync(uploaded); } catch (_) {} }
        console.error('admin/support/messages:', e.message);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

module.exports = router;
