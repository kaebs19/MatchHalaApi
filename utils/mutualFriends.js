// 🤝 الأصدقاء المشتركون في ملف الآخرين (٩ ديسمبر ٢٠٢٦، اقتراح أقرّه المالك).
// المُشاهِد يعرفهم أصلاً (أصدقاؤه)، فلا يكشف إلا أن صاحب الملف صديقٌ لهم أيضاً — مثل فيسبوك.
// قائمتا صداقة مقبولة (فهرسا requester/recipient+status) ثم التقاطع؛ المحذوف/غير النشط/المخفي لا يُعدّ.

const Friendship = require('../models/Friendship');
const User = require('../models/User');

const MAX_FRIENDS = 5000;

async function friendIds(userId) {
    const rows = await Friendship.find({ status: 'accepted', $or: [{ requester: userId }, { recipient: userId }] })
        .select('requester recipient').limit(MAX_FRIENDS).lean();
    const me = String(userId);
    return rows.map(r => String(r.requester) === me ? String(r.recipient) : String(r.requester));
}

/** { count, users: [{id, name, profileImage}] } أو null حين لا مشترك */
async function mutualFriends(viewerId, ownerId, getFullUrl = (p) => p) {
    if (!viewerId || !ownerId || String(viewerId) === String(ownerId)) return null;
    const [mine, theirs] = await Promise.all([friendIds(viewerId), friendIds(ownerId)]);
    if (!mine.length || !theirs.length) return null;
    const set = new Set(mine);
    const shared = theirs.filter(id => set.has(id));
    if (!shared.length) return null;
    const visible = { _id: { $in: shared }, isActive: true, 'selfHidden.active': { $ne: true } };
    const [count, users] = await Promise.all([
        User.countDocuments(visible),
        User.find(visible).sort({ lastLogin: -1 }).limit(3).select('name profileImage').lean()
    ]);
    if (!count) return null;
    return {
        count,
        users: users.map(u => ({ id: String(u._id), name: u.name, profileImage: u.profileImage ? getFullUrl(u.profileImage) : null }))
    };
}

module.exports = { mutualFriends, friendIds };
