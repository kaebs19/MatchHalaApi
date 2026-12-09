// ⏱️ «يردّ عادةً خلال…» في ملف الآخرين (٩ ديسمبر ٢٠٢٦، اقتراح أقرّه المالك — بدل «متصل» المكرّرة في الملف).
// الوسيط بين رسالة الطرف الآخر وأول ردّ للمستخدم، من آخر 40 رسالة في أحدث 20 محادثة مقبولة خلال 30 يوماً.
// كل استعلام على الفهرس {conversation, createdAt} بحدّ 40 — وذاكرة 6 ساعات لكل نسخة، فلا يُحسب إلا نادراً.
// أقل من 5 ردود = لا شيء (الرقم من عيّنة صغيرة مضلّل). ⚠️ من يخفي حضوره لا يُرسل له (يكشف نشاطه).

const TTL_MS = 6 * 60 * 60 * 1000;
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_GAP_MS = 3 * 24 * 60 * 60 * 1000;
const MIN_SAMPLES = 5;
const SKIP_TYPES = new Set(['system', 'game']);
const cache = new Map();

/** الفجوات بالمللي ثانية — الرسائل لمحادثة واحدة بترتيب زمني تصاعدي */
function replyGaps(messages, userId) {
    const me = String(userId);
    const gaps = [];
    let waitingSince = null;
    for (const m of messages) {
        if (!m || SKIP_TYPES.has(m.type) || !m.sender) continue;
        const at = new Date(m.createdAt).getTime();
        if (String(m.sender) === me) {
            if (waitingSince != null) {
                const gap = at - waitingSince;
                if (gap >= 0 && gap <= MAX_GAP_MS) gaps.push(gap);
                waitingSince = null;
            }
        } else if (waitingSince == null) {
            waitingSince = at;
        }
    }
    return gaps;
}

function median(values) {
    if (!values.length) return null;
    const s = [...values].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** minutes (<15د) · hour (<1س) · hours (<6س) · day (<24س) · null */
function bucketOf(ms) {
    if (ms == null) return null;
    if (ms < 15 * 60 * 1000) return 'minutes';
    if (ms < 60 * 60 * 1000) return 'hour';
    if (ms < 6 * 60 * 60 * 1000) return 'hours';
    if (ms < 24 * 60 * 60 * 1000) return 'day';
    return null;
}

function speedFromConversations(conversationMessages, userId) {
    const gaps = conversationMessages.flatMap(list => replyGaps(list, userId));
    if (gaps.length < MIN_SAMPLES) return null;
    return bucketOf(median(gaps));
}

async function replySpeed(userId) {
    const key = String(userId);
    const hit = cache.get(key);
    if (hit && hit.at > Date.now() - TTL_MS) return hit.value;

    const Conversation = require('../models/Conversation');
    const Message = require('../models/Message');
    const since = new Date(Date.now() - WINDOW_MS);
    const convs = await Conversation.find({ participants: userId, status: 'accepted', isActive: true, updatedAt: { $gte: since } })
        .sort({ updatedAt: -1 }).limit(20).select('_id').lean();
    const lists = await Promise.all(convs.map(c =>
        Message.find({ conversation: c._id, createdAt: { $gte: since } })
            .sort({ createdAt: -1 }).limit(40).select('sender type createdAt').lean()
            .then(list => list.reverse())
    ));
    const value = speedFromConversations(lists, userId);
    if (cache.size > 20000) cache.clear();
    cache.set(key, { at: Date.now(), value });
    return value;
}

module.exports = { replySpeed, replyGaps, speedFromConversations, bucketOf, median };
