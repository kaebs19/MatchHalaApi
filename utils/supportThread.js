// 💬 محادثة «فريق هلا» — النشر والقراءة (models/SupportThread.js)
//
// رسائل الفريق تُبثّ بسوكت `support:message` لغرفة user:<id>. Push فقط لردّ المشرف النصّي
// (الرسائل التلقائية للبلاغات يرافقها إشعار report_result القائم — لا إشعار مكرّر).

const mongoose = require('mongoose');
const supportImages = require('./supportImages');
const SupportThread = require('../models/SupportThread');

const MAX_MESSAGES = 300;        // الأقدم يخرج
const USER_TEXT_MAX = 1000;
const TEAM_TEXT_MAX = 2000;

const CATEGORY_AR = {
    spam: 'رسائل مزعجة', harassment: 'تحرّش أو إزعاج', inappropriate_content: 'محتوى غير لائق',
    inappropriate: 'محتوى غير لائق', fake_profile: 'حساب مزيّف', hate_speech: 'خطاب كراهية',
    violence: 'عنف', fraud: 'احتيال', impersonation: 'انتحال شخصية', other: 'سبب آخر'
};

/** النصّ التلقائي لكل نوع — النتيجة عامة بلا تفاصيل العقوبة */
function autoText(kind, info = {}) {
    const who = info.reportedName ? ` عن «${info.reportedName}»` : '';
    switch (kind) {
        case 'received':
            return `استلمنا بلاغك${who}. سيراجعه فريق الإشراف ونخبرك بالنتيجة هنا. شكراً لحرصك على سلامة مجتمع هلا.`;
        case 'resolved':
            return `راجعنا بلاغك${who} واتخذنا الإجراء المناسب وفق إرشادات المجتمع. شكراً لك.`;
        case 'no_violation':
            return `راجعنا بلاغك${who} ولم نجد مخالفة لإرشادات المجتمع. إن تكرّر ما يزعجك يمكنك حظر المستخدم في أي وقت.`;
        case 'reviewed':
            return `راجعنا بلاغك${who} وأُغلق. شكراً لحرصك على سلامة مجتمع هلا.`;
        case 'cancelled':
            return `أُغلق بلاغك${who} بعد المراجعة.`;
        default:
            return '';
    }
}

async function reportInfoOf(report) {
    let reportedName = null;
    try {
        const ru = report.reportedUser;
        if (ru && typeof ru === 'object' && ru.name) reportedName = ru.name;
        else if (ru) {
            const User = require('../models/User');
            const u = await User.findById(ru).select('name').lean();
            reportedName = u?.name || null;
        }
    } catch (_) { /* الاسم اختياري */ }
    return { category: report.category || null, reportedName };
}

// 🖼️ نصّ الصورة بلا تعليق — النسخ القديمة تعرض text وحده فلا تظهر فقاعة فارغة؛ الجديدة تعرض caption تحت الصورة
const IMAGE_PLACEHOLDER = '📷 صورة';

function publicMessage(m) {
    const imageUrl = m.image?.file ? supportImages.urlFor(m.image.file) : null;
    return {
        id: String(m._id),
        from: m.from,
        kind: m.kind,
        text: m.text || (imageUrl ? IMAGE_PLACEHOLDER : ''),
        caption: m.text || '',
        image: imageUrl ? { url: imageUrl, width: m.image.width || null, height: m.image.height || null } : null,
        reportId: m.report ? String(m.report) : null,
        category: m.reportInfo?.category || null,
        categoryLabel: m.reportInfo?.category ? (CATEGORY_AR[m.reportInfo.category] || null) : null,
        reportedName: m.reportInfo?.reportedName || null,
        penalty: m.penalty?.action ? {
            level: m.penalty.level ?? null,
            action: m.penalty.action,
            until: m.penalty.until || null
        } : null,
        createdAt: m.createdAt
    };
}

function emitToUser(userId, event, payload) {
    try { global.io?.to(`user:${userId}`).emit(event, payload); } catch (_) {}
}

async function pushMessage(userId, msg, { countForTeam = false } = {}) {
    const inc = msg.from === 'team' ? { unreadForUser: 1 } : { unreadForTeam: 1 };
    const thread = await SupportThread.findOneAndUpdate(
        { user: userId },
        {
            $push: { messages: { $each: [msg], $slice: -MAX_MESSAGES } },
            $inc: inc,
            $set: { lastMessageAt: msg.createdAt || new Date() }
        },
        { upsert: true, new: true, projection: { messages: { $slice: -1 }, unreadForUser: 1 } }
    );
    const saved = thread.messages[thread.messages.length - 1];
    if (msg.from === 'team') {
        emitToUser(String(userId), 'support:message', { message: publicMessage(saved), unread: thread.unreadForUser });
    }
    if (countForTeam || msg.from === 'user') {
        try { global.io?.to('admin-dashboard').emit('support:user-message', { userId: String(userId) }); } catch (_) {}
    }
    return saved;
}

/**
 * رسالة تلقائية عن بلاغ — مرة واحدة لكل (بلاغ، نوع). لا تُسقط أي عملية عند الفشل.
 * @param {object} report وثيقة البلاغ (reportedBy، reportedUser، category)
 * @param {'received'|'resolved'|'reviewed'|'no_violation'|'cancelled'} kind
 * @param {{ note?: string, adminId?: any }} opts note = نصّ المشرف الاختياري (يُضاف رسالةً بعدها)
 */
async function postReportUpdate(report, kind, opts = {}) {
    try {
        const userId = report?.reportedBy?._id || report?.reportedBy;
        if (!userId || !report?._id) return;
        // النتيجة لبلاغ قُدِّم بعد الميزة فقط (له رسالة استلام) — إغلاق المتراكم القديم لا يفتح آلاف المحادثات
        // (ردّ المشرف المكتوب يصل دائماً — كتبه قصداً)
        let auto = true;
        if (kind !== 'received') {
            auto = !!(await SupportThread.exists({
                user: userId, messages: { $elemMatch: { report: report._id, kind: 'received' } }
            }));
        }
        const exists = auto && await SupportThread.exists({
            user: userId, messages: { $elemMatch: { report: report._id, kind } }
        });
        if (auto && !exists) {
            const info = await reportInfoOf(report);
            await pushMessage(userId, {
                from: 'team', kind, text: autoText(kind, info), report: report._id,
                reportInfo: info, admin: opts.adminId || null, createdAt: new Date()
            });
        }
        const note = String(opts.note || '').trim();
        if (note) await postTeamText(userId, note, { adminId: opts.adminId, reportId: report._id });
    } catch (e) {
        console.error('supportThread.postReportUpdate:', e.message);
    }
}

/** ردّ من المشرف (نصّ و/أو صورة) — مع push. image = ناتج supportImages.store */
async function postTeamText(userId, text, { adminId = null, reportId = null, image = null } = {}) {
    const clean = String(text || '').trim().slice(0, TEAM_TEXT_MAX);
    if (!clean && !image) return null;
    const saved = await pushMessage(userId, {
        from: 'team', kind: 'text', text: clean, report: reportId || null,
        ...(image ? { image } : {}),
        admin: adminId, createdAt: new Date()
    });
    try {
        const push = require('../services/pushNotificationService');
        const body = image ? [IMAGE_PLACEHOLDER, clean].filter(Boolean).join(' · ') : clean;
        await push.sendNotificationToUser(String(userId), {
            title: 'مركز البلاغات',
            body: body.length > 120 ? body.slice(0, 117) + '…' : body
        }, { type: 'support_message' }, false);
    } catch (_) {}
    return saved;
}

/**
 * ⚖️ عقوبة من نظام التصعيد (middleware/escalation.js) — للمخالف نفسه.
 * بلا push (التصعيد يرسل إشعاره). عدة مستويات خلال دقيقة (الحظر النهائي يصعّد حتى 7 في حلقة)
 * تُدمج في رسالة واحدة تُحدَّث بآخر مستوى — لا سبع رسائل.
 */
const PENALTY_MERGE_MS = 60 * 1000;
async function postPenalty(userId, { level, action, until = null, title, body, reason }) {
    try {
        // العنوان (pushTitle) لا يُكتب — بطاقة التطبيق لها عنوانها بحسب نوع العقوبة
        const text = [body || title, reason ? `السبب: ${reason}` : null].filter(Boolean).join('\n')
            .slice(0, TEAM_TEXT_MAX);
        const penalty = { level, action, until };
        const t = await SupportThread.findOne({ user: userId }, { messages: { $slice: -1 }, unreadForUser: 1 }).lean();
        const last = t?.messages?.[0];
        if (level > 0 && last && last.kind === 'penalty' && last.penalty?.level > 0 && Date.now() - new Date(last.createdAt).getTime() < PENALTY_MERGE_MS) {
            const updated = await SupportThread.findOneAndUpdate(
                { user: userId, 'messages._id': last._id },
                { $set: { 'messages.$.text': text, 'messages.$.penalty': penalty } },
                { new: true, projection: { messages: { $elemMatch: { _id: last._id } }, unreadForUser: 1 } }
            );
            const saved = updated?.messages?.[0];
            if (saved) emitToUser(String(userId), 'support:message', { message: publicMessage(saved), unread: updated.unreadForUser });
            return saved;
        }
        return await pushMessage(userId, { from: 'team', kind: 'penalty', text, penalty, createdAt: new Date() });
    } catch (e) {
        console.error('supportThread.postPenalty:', e.message);
    }
}

/** إشعار للمخالف بلا تصعيد: حذف رسالته (message_removed) أو قفل محادثة (conversation_locked) */
async function postNotice(userId, kind, text, { push = false } = {}) {
    try {
        const saved = await pushMessage(userId, { from: 'team', kind, text, createdAt: new Date() });
        if (push) {
            const pushSvc = require('../services/pushNotificationService');
            await pushSvc.sendNotificationToUser(String(userId), {
                title: 'مركز البلاغات', body: text.length > 120 ? text.slice(0, 117) + '…' : text
            }, { type: 'support_message' }, false);
        }
        return saved;
    } catch (e) {
        console.error('supportThread.postNotice:', e.message);
    }
}

/**
 * التنبيه الرسمي من المشرف (قوالب «تنبيه رسمي» في صفحة المستخدم) ← بطاقة «تنبيه على حسابك» بزرّ الاعتراض.
 * kind: penalty بمستوى 0 كي تعرضه النسخ الحالية من التطبيق كما هي. بلا push — sendOfficialWarning يرسله.
 * لا يُدمج مع رسائل التصعيد (postPenalty) عمداً.
 */
async function postOfficialWarning(userId, { title, body, warningId } = {}) {
    try {
        const text = [title, body].filter(Boolean).join('\n').slice(0, TEAM_TEXT_MAX);
        if (!text.trim()) return null;
        return await pushMessage(userId, {
            from: 'team', kind: 'penalty', text, createdAt: new Date(),
            penalty: { level: 0, action: 'warn', until: null }
        });
    } catch (e) {
        console.error('supportThread.postOfficialWarning:', e.message);
    }
}

// أنواع إشعارات الإشراف التي تُنسخ للمحادثة — القيمة: نوع البطاقة (warn/restrict/suspend = بزرّ الاعتراض، null = إجراء بلا اعتراض)
// ⚠️ غير المذكور لا يُنسخ: message_deleted يكتبه reports.js بنفسه، official_warning ← postOfficialWarning، التصعيد ← postPenalty (skipSupport)،
//    وتحذيرات الترويج الخارجي التلقائية (promo_warning/external_promo) نظام منفصل بنافذته — تُغرق المحادثة.
const MIRROR_TYPES = {
    warning: 'warn', account_warning: 'warn',
    account_restricted: 'restrict', restriction: 'restrict',
    account_suspended: 'suspend',
    photo_action: null, photo_removed: null, photo_changed: null, name_action: null,
    story_removed: null, story_held: null, story_banned: null,
    conversations_wiped: null, conversations_censored: null,
    account_hidden: null, account_unhidden: null,
    restriction_lifted: null, account_unsuspended: null
};
const MIRROR_DEDUPE_MS = 15 * 1000;

/** نسخة من إشعار إشرافي في المحادثة. لا يرمي ولا يُنتظَر. */
function mirrorNotification(userId, notification, type) {
    if (!Object.prototype.hasOwnProperty.call(MIRROR_TYPES, type) || !mongoose.isValidObjectId(String(userId))) return null;
    return (async () => {
        try {
            const title = String(notification?.title || '').trim();
            const body = String(notification?.body || '').trim();
            const text = [title, body].filter(Boolean).join('\n').slice(0, TEAM_TEXT_MAX);
            if (!text) return null;
            // نفس الإشعار مرتين (مسار يرسل مرتين) ← رسالة واحدة
            const t = await SupportThread.findOne({ user: userId }, { messages: { $slice: -1 } }).lean();
            const last = t?.messages?.[0];
            if (last && last.text === text && Date.now() - new Date(last.createdAt).getTime() < MIRROR_DEDUPE_MS) return null;
            const action = MIRROR_TYPES[type];
            return await pushMessage(userId, {
                from: 'team', kind: action ? 'penalty' : 'moderation', text, createdAt: new Date(),
                ...(action ? { penalty: { level: 0, action, until: null } } : {})
            });
        } catch (e) {
            console.error('supportThread.mirrorNotification:', e.message);
            return null;
        }
    })();
}

async function postUserText(userId, text, { image = null } = {}) {
    const clean = String(text || '').trim().slice(0, USER_TEXT_MAX);
    if (!clean && !image) return null;
    return pushMessage(userId, { from: 'user', kind: 'text', text: clean, ...(image ? { image } : {}), createdAt: new Date() });
}

/** رسائل المستخدم بعد «حذف المحادثة» (userClearedAt) — المشرف يرى الكلّ */
function visibleToUser(thread) {
    const cleared = thread?.userClearedAt ? new Date(thread.userClearedAt).getTime() : 0;
    return (thread?.messages || []).filter(m => !cleared || new Date(m.createdAt).getTime() > cleared);
}

async function summaryFor(userId) {
    const t = await SupportThread.findOne({ user: userId }, { messages: { $slice: -1 }, unreadForUser: 1, lastMessageAt: 1, userClearedAt: 1 }).lean();
    const last = visibleToUser(t)[0];
    if (!last) return null;
    return { unread: t.unreadForUser || 0, lastMessage: publicMessage(last), lastMessageAt: t.lastMessageAt };
}

/** 🗑️ «حذف المحادثة» من قائمة المستخدم — تعود مع أول رسالة جديدة من الفريق */
async function clearForUser(userId) {
    await SupportThread.updateOne({ user: userId }, { $set: { userClearedAt: new Date(), unreadForUser: 0 } });
}

/** حذف الحساب: تختفي من اللوحة وتُمحى صوره (النصّ يبقى سجلّاً للإشراف) */
async function purgeUser(userId) {
    const t = await SupportThread.findOne({ user: userId }, { 'messages.image.file': 1 }).lean();
    if (!t) return 0;
    const files = (t.messages || []).map(m => m.image?.file).filter(Boolean);
    files.forEach(f => supportImages.removeFile(f));
    await SupportThread.updateOne({ user: userId }, { $set: { userDeleted: true, unreadForTeam: 0 }, $unset: { 'messages.$[].image': '' } });
    return files.length;
}

module.exports = {
    postReportUpdate, postTeamText, postUserText, postPenalty, clearForUser, purgeUser, visibleToUser, IMAGE_PLACEHOLDER, postNotice, postOfficialWarning, mirrorNotification, MIRROR_TYPES, summaryFor, publicMessage, autoText,
    USER_TEXT_MAX, TEAM_TEXT_MAX, CATEGORY_AR, isValidId: (id) => mongoose.isValidObjectId(id)
};
