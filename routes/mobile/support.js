// 💬 محادثة «فريق هلا» للمستخدم (utils/supportThread.js)
// GET  /api/mobile/support/summary   ← { thread: { unread, lastMessage, lastMessageAt } | null } — لصفّ قائمة المحادثات
// GET  /api/mobile/support           ← { messages (آخر 100)، unread } — لا يعلّمها مقروءة
// POST /api/mobile/support/read      ← تصفير غير المقروء
// POST /api/mobile/support/messages  { text } أو multipart { text?, image } ← ردّ المستخدم (حدّ: رسالة كل 3ث، 30 في اليوم، 10 صور)
// DELETE /api/mobile/support          ← «حذف المحادثة» من قائمته (userClearedAt) — تعود مع رسالة جديدة من الفريق

const express = require('express');
const router = express.Router();
const { protect } = require('../../middleware/auth');
const SupportThread = require('../../models/SupportThread');
const support = require('../../utils/supportThread');
const supportImages = require('../../utils/supportImages');
const fs = require('fs');

const DAILY_MAX = 30;
const DAILY_IMAGES_MAX = 10;
const MIN_GAP_MS = 3000;

router.get('/support/summary', protect, async (req, res) => {
    try {
        res.json({ success: true, data: { thread: await support.summaryFor(req.user._id) } });
    } catch (e) {
        console.error('support/summary:', e.message);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.get('/support', protect, async (req, res) => {
    try {
        const t = await SupportThread.findOne({ user: req.user._id }, { messages: { $slice: -100 }, unreadForUser: 1, userClearedAt: 1 }).lean();
        res.json({
            success: true,
            data: {
                messages: support.visibleToUser(t).map(support.publicMessage),
                unread: t?.unreadForUser || 0,
                textMax: support.USER_TEXT_MAX
            }
        });
    } catch (e) {
        console.error('support:', e.message);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.post('/support/read', protect, async (req, res) => {
    await SupportThread.updateOne({ user: req.user._id }, { $set: { unreadForUser: 0 } }).catch(() => {});
    res.json({ success: true });
});

router.post('/support/messages', protect, supportImages.receiveImage, async (req, res) => {
    const uploaded = req.file?.path || null;
    const reject = (status, body) => {
        if (uploaded) { try { fs.unlinkSync(uploaded); } catch (_) {} }
        return res.status(status).json({ success: false, ...body });
    };
    try {
        const text = String(req.body?.text || '').trim();
        if (!text && !uploaded) return reject(400, { code: 'SUPPORT_TEXT_EMPTY', message: 'اكتب رسالتك' });
        if (text.length > support.USER_TEXT_MAX) {
            return reject(400, { code: 'SUPPORT_TEXT_TOO_LONG', message: `الحدّ ${support.USER_TEXT_MAX} حرف` });
        }
        // ردّ المستخدم يكون على ما وصله من الفريق — لا محادثة تُفتح من الصفر
        const t = await SupportThread.findOne({ user: req.user._id }, { messages: { $slice: -DAILY_MAX } }).lean();
        if (!t) return reject(404, { code: 'SUPPORT_NO_THREAD', message: 'لا توجد محادثة في مركز البلاغات' });
        const mine = (t.messages || []).filter(m => m.from === 'user');
        const now = Date.now();
        const last = mine[mine.length - 1];
        if (last && now - new Date(last.createdAt).getTime() < MIN_GAP_MS) {
            return reject(429, { code: 'SUPPORT_TOO_FAST', message: 'انتظر قليلاً قبل الرسالة التالية' });
        }
        const today = mine.filter(m => now - new Date(m.createdAt).getTime() < 86400000);
        if (today.length >= DAILY_MAX) {
            return reject(429, { code: 'SUPPORT_DAILY_LIMIT', message: 'وصلت حدّ الرسائل اليوم — سنردّ عليك قريباً' });
        }
        if (uploaded && today.filter(m => m.image?.file).length >= DAILY_IMAGES_MAX) {
            return reject(429, { code: 'SUPPORT_IMAGE_LIMIT', message: `الحدّ ${DAILY_IMAGES_MAX} صور في اليوم` });
        }
        let image = null;
        if (uploaded) {
            image = await supportImages.store(uploaded);
            if (!image) return res.status(400).json({ success: false, code: 'SUPPORT_IMAGE_INVALID', message: 'ملف الصورة غير صالح' });
        }
        const saved = await support.postUserText(req.user._id, text, { image });
        res.status(201).json({ success: true, data: { message: support.publicMessage(saved) } });
    } catch (e) {
        if (uploaded) { try { fs.unlinkSync(uploaded); } catch (_) {} }
        console.error('support/messages:', e.message);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

router.delete('/support', protect, async (req, res) => {
    try {
        await support.clearForUser(req.user._id);
        res.json({ success: true });
    } catch (e) {
        console.error('support/delete:', e.message);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

module.exports = router;
