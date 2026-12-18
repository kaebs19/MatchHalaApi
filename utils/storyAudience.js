// 👥 جمهور القصة: everyone (الافتراضي) أو friends أو close («المقرّبون»).
//    friends: الأصدقاء المقبولون وحدهم · close: من في قائمة صاحبها (User.closeFriends) وهو صديق ما زال.
// ⚠️ كل مسار يعرض قصة لغير صاحبها يمرّ بهذا: القائمة/الحالة/الخلاصة بـ audienceClause،
//    وقصص صاحب واحد بـ ownerAudienceFilter، والقصة المفردة (مشاهدة/تفاعل/لقطة/تصويت/ردّ/إرسال) بـ canSeeAudience.

const mongoose = require('mongoose');
const Friendship = require('../models/Friendship');

const AUDIENCES = ['everyone', 'friends', 'close'];
const RESTRICTED = ['friends', 'close'];
const CLOSE_FRIENDS_MAX = 200;

const User = () => require('../models/User');

/** معرّفات أصدقاء المستخدم المقبولين (ObjectId) */
async function friendIdsOf(userId) {
    const rows = await Friendship.find({
        status: 'accepted',
        $or: [{ requester: userId }, { recipient: userId }]
    }).select('requester recipient').lean();
    const me = String(userId);
    return rows.map(r => (String(r.requester) === me ? r.recipient : r.requester));
}

async function areFriends(a, b) {
    if (!a || !b) return false;
    return !!(await Friendship.exists({
        status: 'accepted',
        $or: [{ requester: a, recipient: b }, { requester: b, recipient: a }]
    }));
}

/** هل وضع صاحبُ القصص المشاهدَ في «المقرّبون»؟ (الصداقة تُفحص منفصلة) */
async function isCloseFriendOf(ownerId, viewerId) {
    if (!ownerId || !viewerId) return false;
    return !!(await User().exists({ _id: ownerId, closeFriends: viewerId }));
}

/** شرط Mongo: قصص الجميع + «الأصدقاء» لأصدقائي + «المقرّبون» لمن وضعني فيها من أصدقائي */
async function audienceClause(viewerId) {
    const [friends, closeOwners] = await Promise.all([
        friendIdsOf(viewerId),
        User().find({ closeFriends: viewerId }).select('_id').lean()
    ]);
    const friendSet = new Set(friends.map(String));
    const close = closeOwners.map(u => u._id).filter(id => friendSet.has(String(id)));
    return {
        $or: [
            { audience: { $nin: RESTRICTED } },
            { audience: 'friends', user: { $in: friends } },
            { audience: 'close', user: { $in: close } }
        ]
    };
}

/** قصص صاحب واحد يراها هذا المشاهد — {} لصاحبها */
async function ownerAudienceFilter(ownerId, viewerId) {
    if (String(ownerId) === String(viewerId)) return {};
    if (!(await areFriends(ownerId, viewerId))) return { audience: { $nin: RESTRICTED } };
    return (await isCloseFriendOf(ownerId, viewerId)) ? {} : { audience: { $ne: 'close' } };
}

/** قصة مفردة: هل يراها هذا المشاهد؟ (صاحبها دائماً) */
async function canSeeAudience(story, viewerId) {
    if (!story || !RESTRICTED.includes(story.audience)) return true;
    if (String(story.user) === String(viewerId)) return true;
    if (!(await areFriends(story.user, viewerId))) return false;
    return story.audience === 'friends' || isCloseFriendOf(story.user, viewerId);
}

const parseAudience = (raw) => (AUDIENCES.includes(raw) ? raw : 'everyone');

module.exports = {
    AUDIENCES, CLOSE_FRIENDS_MAX, friendIdsOf, areFriends, isCloseFriendOf,
    audienceClause, ownerAudienceFilter, canSeeAudience, parseAudience, isValidId: mongoose.isValidObjectId
};
