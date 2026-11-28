// 📊 إحصاءات القصص لصاحبها (٢٨ نوفمبر ٢٠٢٦).
// المشاهدات (StoryView) تُحذف عند انتهاء القصة — فـ `snapshot` يحفظ ملخّصها في `Story.insights` قبل الحذف
// (storySweeper.endStory)، و`live` يحسبه للنشطة من StoryView مباشرة. الردود تُعدّ عند الإرسال (`countReply`)
// لأن عدّها لاحقاً من الرسائل يمسح ~16 مليون رسالة بلا فهرس على storyRef.

const mongoose = require('mongoose');
const Story = require('../models/Story');
const StoryView = require('../models/StoryView');
const { friendIdsOf } = require('./storyAudience');

const HOURS = 24;

/** ملخّص مشاهدات قصص من StoryView: { [storyId]: { viewsByHour, friendViews, reactions } } */
async function summarize(stories, ownerId) {
    if (!stories.length) return {};
    const friends = new Set((await friendIdsOf(ownerId)).map(String));
    const created = new Map(stories.map(s => [String(s._id), new Date(s.createdAt).getTime()]));
    const views = await StoryView.find({ story: { $in: stories.map(s => s._id) }, isHidden: false })
        .select('story viewer viewedAt reaction').lean();
    const out = {};
    for (const v of views) {
        const id = String(v.story);
        const row = out[id] || (out[id] = { viewsByHour: Array(HOURS).fill(0), friendViews: 0, reactions: {} });
        const hour = Math.floor((new Date(v.viewedAt).getTime() - created.get(id)) / 3600000);
        row.viewsByHour[Math.min(HOURS - 1, Math.max(0, hour))] += 1;
        if (friends.has(String(v.viewer))) row.friendViews += 1;
        if (v.reaction) row.reactions[v.reaction] = (row.reactions[v.reaction] || 0) + 1;
    }
    return out;
}

/** قبل حذف المشاهدات عند انتهاء القصة */
async function snapshot(story) {
    const owner = story.user;
    const summary = (await summarize([story], owner))[String(story._id)]
        || { viewsByHour: Array(HOURS).fill(0), friendViews: 0, reactions: {} };
    await Story.updateOne({ _id: story._id }, { $set: { insights: summary } });
}

/** ردّ على قصة (رسالة بـ storyRef) — جواب «اسألني» يبدأ بـ ❓ */
function countReply(storyRef, content) {
    if (!storyRef?.story) return;
    const inc = { replyCount: 1 };
    if (typeof content === 'string' && content.trimStart().startsWith('❓')) inc.askAnswerCount = 1;
    Story.updateOne({ _id: storyRef.story }, { $inc: inc }).catch(e => console.error('⚠️ عدّ ردّ القصة:', e.message));
}

module.exports = { summarize, snapshot, countReply, HOURS, isId: mongoose.isValidObjectId };
