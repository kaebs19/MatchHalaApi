// 🔗 «أضف قصتك» (١٨ ديسمبر، كإنستغرام): ملصق بعبارة في قصة، ومن يضغط «شارك» ينشر قصته بالملصق نفسه.
// السلسلة تبقى ما دامت فيها قصص؛ العدد يزيد مع كل مشاركة (لا ينقص بانتهاء القصص — «N شاركوا»).
// العبارة تمرّ على فلتر الترويج والكلمات المحظورة (utils/storyChain.js).

const mongoose = require('mongoose');

const storyChainSchema = new mongoose.Schema({
    prompt: { type: String, required: true, maxlength: 60 },
    creator: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    rootStory: { type: mongoose.Schema.Types.ObjectId, ref: 'Story', default: null },
    count: { type: Number, default: 1 },
    lastAt: { type: Date, default: Date.now }
}, { timestamps: true });

module.exports = mongoose.model('StoryChain', storyChainSchema);
