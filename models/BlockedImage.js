// MatchHala - BlockedImage
// 🛡️ صورة منعها كشف العُري (utils/nudity) — نسختها في private/blocked-images، والمشرف يراجعها في «🛡️ الصور الممنوعة».
// status: pending ← confirmed (عُري فعلاً) | false_positive (خطأ في الكشف — لقياس العتبة)

const mongoose = require('mongoose');

const blockedImageSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    source: { type: String, enum: ['story', 'profile', 'gallery', 'cover'], required: true },
    file: { type: String, default: null },
    scores: {
        porn: Number, hentai: Number, sexy: Number, neutral: Number, drawing: Number
    },
    status: { type: String, enum: ['pending', 'confirmed', 'false_positive'], default: 'pending', index: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    // ⏸ «تعليق للمراجعة» بدل الرفض (utils/nudity/review.js): القصة نُشرت محجوبة — «خطأ في الكشف» يُظهرها و«عُري فعلاً» يحذفها
    story: { type: mongoose.Schema.Types.ObjectId, ref: 'Story', default: null },
    // صورة الملف/المعرض: «خطأ في الكشف» يضعها في الملف تلقائياً مرة واحدة
    appliedAt: { type: Date, default: null },
    applyNote: { type: String, default: null },
    // ⚠️ تحذير بدل التعليق (٣٠ نوفمبر، صورة الملف/المعرض): صاحبها رأى التحذير وضغط «متأكد» فنُشرت فوراً.
    //    «عُري فعلاً» ← تُزال من ملفه (review.removePublishedPhoto)؛ «خطأ في الكشف» ← لا شيء (ظاهرة أصلاً)
    publishedAfterWarning: { type: Boolean, default: false },
    publishedImage: { type: String, default: null },
    createdAt: { type: Date, default: Date.now }
});

// 90 يوماً مثل كنس الملفات
blockedImageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86400, name: 'ttl_90d' });

module.exports = mongoose.model('BlockedImage', blockedImageSchema);
