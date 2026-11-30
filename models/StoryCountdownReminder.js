// MatchHala - StoryCountdownReminder
// ⏰ «ذكّرني» في ملصق العدّ التنازلي — مجموعة مستقلة لأن مشاهدات القصة تُحذف عند انتهائها (24س)
// والعدّ قد ينتهي بعدها (حتى 30 يوماً). utils/storyStickers.sweepCountdownReminders يرسلها.

const mongoose = require('mongoose');

const schema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    story: { type: mongoose.Schema.Types.ObjectId, ref: 'Story', required: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    title: { type: String, maxlength: 40 },
    endsAt: { type: Date, required: true },
    sentAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
});

schema.index({ story: 1, user: 1 }, { unique: true });
schema.index({ sentAt: 1, endsAt: 1 });
// تُحذف بعد 7 أيام من موعدها
schema.index({ endsAt: 1 }, { expireAfterSeconds: 7 * 86400, name: 'ttl_after_end' });

module.exports = mongoose.model('StoryCountdownReminder', schema);
