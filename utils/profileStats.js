// 📊 أرقام الملف (تصميم الملف الجديد، قرار ٩ ديسمبر): الأصدقاء والإعجابات المستلمة — العدد وحده.
// «من أعجب بي» بالأسماء يبقى لهلا+، والزوّار لا يُعرض عددهم (ميزة مدفوعة).
// القياس على الإنتاج: أكثر مستخدم إعجاباً (4,330) 31ms، والأصدقاء 40ms — ذاكرة 5 دقائق لكل نسخة.

const TTL_MS = 5 * 60 * 1000;
const cache = new Map();

async function profileStats(userId) {
    const key = String(userId);
    const hit = cache.get(key);
    if (hit && hit.at > Date.now() - TTL_MS) return hit.value;
    const Swipe = require('../models/Swipe');
    const Friendship = require('../models/Friendship');
    const [likes, friends] = await Promise.all([
        Swipe.countDocuments({ swiped: userId, type: { $in: ['like', 'superlike'] } }),
        Friendship.countDocuments({ $or: [{ requester: userId }, { recipient: userId }], status: 'accepted' })
    ]);
    const value = { friends, likes };
    if (cache.size > 20000) cache.clear();
    cache.set(key, { at: Date.now(), value });
    return value;
}

function forget(userId) { cache.delete(String(userId)); }

module.exports = { profileStats, forget };
