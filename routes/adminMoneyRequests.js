// 💸 طلبات الأموال في اللوحة (utils/moneyRequest.js)
// GET  /api/admin/money-requests?days=7&status=open|all&page=1 ← مجمّعة بالمرسل (الأكثر أشخاصاً أولاً)
// GET  /api/admin/money-requests/user/:id                   ← رسائل مستخدم واحد
// POST /api/admin/money-requests/user/:id/review { result: 'ok'|'scam' } ← يعلّم طلباته مراجَعة

const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { protect, adminOnly } = require('../middleware/auth');
const MoneyRequestFlag = require('../models/MoneyRequestFlag');
const User = require('../models/User');

const PAGE = 30;

router.get('/', protect, adminOnly, async (req, res) => {
    try {
        const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 90);
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const since = new Date(Date.now() - days * 86400000);
        const match = { createdAt: { $gte: since } };
        if (req.query.status !== 'all') match.reviewedAt = null;

        const [groups, totals] = await Promise.all([
            MoneyRequestFlag.aggregate([
                { $match: match },
                { $sort: { createdAt: -1 } },
                { $group: {
                    _id: '$sender',
                    count: { $sum: 1 },
                    blocked: { $sum: { $cond: [{ $eq: ['$level', 'block'] }, 1, 0] } },
                    recipients: { $addToSet: '$recipient' },
                    categories: { $push: '$categories' },
                    samples: { $push: { text: '$text', level: '$level', at: '$createdAt', source: '$source' } },
                    lastAt: { $first: '$createdAt' }
                } },
                { $project: {
                    count: 1, blocked: 1, lastAt: 1,
                    recipients: { $size: { $setDifference: ['$recipients', [null]] } },
                    categories: { $reduce: { input: '$categories', initialValue: [], in: { $setUnion: ['$$value', '$$this'] } } },
                    samples: { $slice: ['$samples', 3] }
                } },
                { $sort: { recipients: -1, lastAt: -1 } },
                { $facet: { items: [{ $skip: (page - 1) * PAGE }, { $limit: PAGE }], total: [{ $count: 'n' }] } }
            ]),
            MoneyRequestFlag.aggregate([
                { $match: { createdAt: { $gte: since } } },
                { $group: { _id: '$level', n: { $sum: 1 } } }
            ])
        ]);

        const items = groups[0]?.items || [];
        const users = await User.find({ _id: { $in: items.map(i => i._id) } })
            .select('name profileImage createdAt restrictions.messagingRestricted restrictions.messagingRestrictedUntil restrictions.restrictionReason suspension.isSuspended')
            .lean();
        const byId = new Map(users.map(u => [String(u._id), u]));
        const total = groups[0]?.total?.[0]?.n || 0;
        const stats = { warn: 0, block: 0 };
        totals.forEach(t => { stats[t._id] = t.n; });

        res.json({
            success: true,
            data: {
                items: items.map(i => ({ ...i, user: byId.get(String(i._id)) || null })),
                page, pages: Math.max(1, Math.ceil(total / PAGE)), total, stats, days
            }
        });
    } catch (err) {
        console.error('admin money-requests:', err.message);
        res.status(500).json({ success: false, message: 'فشل التحميل' });
    }
});

router.get('/user/:id', protect, adminOnly, async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
    const items = await MoneyRequestFlag.find({ sender: req.params.id })
        .sort({ createdAt: -1 }).limit(100)
        .populate('recipient', 'name profileImage')
        .lean();
    res.json({ success: true, data: { items } });
});

router.post('/user/:id/review', protect, adminOnly, async (req, res) => {
    const { result } = req.body || {};
    if (!mongoose.isValidObjectId(req.params.id) || !['ok', 'scam'].includes(result)) {
        return res.status(400).json({ success: false, message: 'طلب غير صالح' });
    }
    const r = await MoneyRequestFlag.updateMany(
        { sender: req.params.id, reviewedAt: null },
        { $set: { reviewedAt: new Date(), reviewedBy: req.user._id, reviewResult: result } }
    );
    res.json({ success: true, message: result === 'ok' ? 'عُلّمت سليمة' : 'عُلّمت احتيالاً — اتخذ الإجراء من صفحة المستخدم', data: { updated: r.modifiedCount } });
});

module.exports = router;
