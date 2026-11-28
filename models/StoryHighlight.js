// MatchHala - StoryHighlight Model
// ⭐ القصص المميّزة على الملف (٢٨ نوفمبر ٢٠٢٦): مجموعات بعنوان تبقى بعد انتهاء القصة.
// القصة المثبّتة تُعلَّم ownerArchive فيحفظ الكنس صورتها عند الانتهاء (utils/storyArchive.js)،
// وتُعرض للآخرين بجمهورها الأصلي وتختفي إن حُجبت بالبلاغات أو حذفها المشرف أو صاحبها.

const mongoose = require('mongoose');

const storyHighlightSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true, maxlength: 20 },
    // بالترتيب الذي اختاره صاحبها
    stories: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Story' }],
    // الغلاف قصة من المجموعة (افتراضياً الأولى)
    cover: { type: mongoose.Schema.Types.ObjectId, ref: 'Story', default: null },
    order: { type: Number, default: 0 }
}, { timestamps: true });

storyHighlightSchema.index({ stories: 1 });

module.exports = mongoose.model('StoryHighlight', storyHighlightSchema);
