// MatchHala - طلبات الأموال المرصودة (utils/moneyRequest.js)
// level: block = بيانات دفع حُجبت (آيبان/محفظة) · warn = طلب محتمل وصل مع تنبيه للمستلم
// TTL 90 يوماً: يكفي للمراجعة والنمط (7 أيام) وبلاغات الاحتيال (30 يوماً)

const mongoose = require('mongoose');

const moneyRequestFlagSchema = new mongoose.Schema({
    sender: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    conversation: { type: mongoose.Schema.Types.ObjectId, ref: 'Conversation', default: null },
    message: { type: mongoose.Schema.Types.ObjectId, ref: 'Message', default: null },
    text: { type: String, default: '' },
    level: { type: String, enum: ['block', 'warn'], required: true },
    categories: [{ type: String }],
    matched: [{ type: String }],
    source: { type: String, default: 'message' },   // message | request | bio | name
    // المراجعة من اللوحة
    reviewedAt: { type: Date, default: null },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewResult: { type: String, enum: [null, 'ok', 'scam'], default: null },
    createdAt: { type: Date, default: Date.now }
});

moneyRequestFlagSchema.index({ sender: 1, createdAt: -1 });
moneyRequestFlagSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 3600, name: 'ttl_90d' });

module.exports = mongoose.model('MoneyRequestFlag', moneyRequestFlagSchema);
