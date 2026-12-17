// 💬 محادثة «فريق هلا» — واحدة لكل مستخدم (٩ ديسمبر، قرار المالك)
//
// تظهر في قائمة المحادثات بالتطبيق (صفّ رسمي أعلى القائمة) وفيها:
//   - رسائل تلقائية عن البلاغات: «استلمنا بلاغك» عند الإنشاء، والنتيجة عند الحلّ/الرفض/الإلغاء
//   - ردود نصّية من المشرف (اللوحة) — اختيارية
//   - ردود المستخدم (يستطيع الردّ) — تظهر في اللوحة «💬 فريق هلا»
//   - للمخالف: تحذيراته وتقييداته (kind: penalty) وحذف رسالته/قفل محادثته (message_removed، conversation_locked)
// ⚠️ ليست Conversation: لا حساب «فريق هلا» وهمي يظهر في الاكتشاف أو يخضع لحدود الطلبات والحظر.
//    النتيجة عامة («اتخذنا إجراءً») بلا تفاصيل العقوبة — خصوصية الطرف الآخر.

const mongoose = require('mongoose');

const supportMessageSchema = new mongoose.Schema({
    from: { type: String, enum: ['team', 'user'], required: true },
    // received | resolved | no_violation | cancelled | text
    kind: { type: String, default: 'text' },
    text: { type: String, default: '', maxlength: 2000 },
    report: { type: mongoose.Schema.Types.ObjectId, ref: 'Report', default: null },
    // لقطة من البلاغ لبطاقة الرسالة (المستخدم المُبلَّغ عنه قد يُحذف لاحقاً)
    reportInfo: {
        category: String,
        reportedName: String
    },
    admin: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // 🖼️ صورة مرفقة (١٨ ديسمبر) — الملف في private/support-images، والرابط موقَّع (utils/supportImages.js)
    //    text = التعليق (قد يكون فارغاً)
    image: {
        file: String,
        width: Number,
        height: Number
    },
    // ⚖️ للمخالف (kind: penalty): مستوى التصعيد ونوعه وموعد انتهائه — زرّ «اعتراض» في التطبيق
    penalty: {
        level: Number,
        action: String,          // warn | restrict | suspend | ban
        until: Date
    },
    createdAt: { type: Date, default: Date.now }
}, { _id: true });

const supportThreadSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    messages: { type: [supportMessageSchema], default: [] },
    unreadForUser: { type: Number, default: 0 },
    unreadForTeam: { type: Number, default: 0 },
    lastMessageAt: { type: Date, default: Date.now, index: true },
    // 🗑️ «حذف المحادثة» من قائمة المستخدم: يرى ما بعده فقط، والمشرف يرى كل شيء (السجلّ للإشراف)
    userClearedAt: { type: Date, default: null },
    // حساب محذوف ← يختفي من «مركز البلاغات» في اللوحة (cleanupDeletedUser، أو عند اكتشافه في القائمة)
    userDeleted: { type: Boolean, default: false }
}, { timestamps: true });

supportThreadSchema.index({ unreadForTeam: -1, lastMessageAt: -1 });

module.exports = mongoose.model('SupportThread', supportThreadSchema);
