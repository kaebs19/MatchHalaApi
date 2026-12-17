// MatchHala - كشف طلب الأموال (قرار المالك ٩ ديسمبر ٢٠٢٦)
//
// ثلاث درجات:
//  1. بيانات دفع قاطعة (آيبان، محفظة عملات رقمية) ← paymentDetails() يُستدعى من
//     detectExternalPromotion فتُحجب الرسالة وتُحسب مخالفة بسلّم الحسابات الخارجية نفسه
//     (والنبذة والاسم وطلب المحادثة يمرّون به أصلاً).
//  2. طلب أموال محتمل («حوّل لي مبلغ»، «رقم حسابك»، STC Pay…) ← detectMoneyRequest():
//     الرسالة تصل، والمستلم وحده يرى بطاقة تنبيه بزرّ إبلاغ. لا مخالفة على المرسل ولا يُخبَر.
//  3. النمط: طلبات إلى 3 أشخاص مختلفين خلال 7 أيام ← «🚩 يحتاج مراجعة» في اللوحة،
//     وإيقاف بدء المحادثات الجديدة 24س إن كان الحساب أحدث من 14 يوماً،
//     أو أبلغ عنه شخصان بسبب احتيال خلال 7 أيام (onFraudReport).
//
// ⚠️ الكلمات وحدها («فلوس»، «ريال») لا تكفي: صديقان يتكلّمان عن المال كثيراً.
//    الطلب = فعل طلب + مبلغ/وسيلة، أو سؤال عن رقم الحساب، أو ذكر وسيلة تحويل.

const PATTERN_WINDOW_DAYS = 7;
const PATTERN_RECIPIENTS = 3;
const NEW_ACCOUNT_DAYS = 14;
const FRAUD_REPORTERS = 2;
const PAUSE_HOURS = 24;

// ─── التطبيع: بلا تشكيل/تطويل، همزات موحّدة، أرقام لاتينية ───
function normalize(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[ً-ٰٟـ]/g, '')
        .replace(/[أإآٱ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/ؤ/g, 'و')
        .replace(/ئ/g, 'ي')
        .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
        .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0))
        .replace(/\s+/g, ' ')
        .trim();
}

// ═══════════════════════════════════════════════════════════════
// الدرجة 1: بيانات دفع
// ═══════════════════════════════════════════════════════════════
const PAYMENT_PATTERNS = [
    // آيبان: رمز الدولة + رقمان + 12–30 رقماً (بمسافات/شرطات اختيارية) — السعودية والخليج كلها أرقام
    { regex: /\b(?:sa|ae|kw|qa|bh|om|eg|jo|lb|iq|ps|tr|ma|tn|dz)\s?\d{2}(?:[\s-]?\d){12,30}\b/gi, category: 'iban' },
    // آيبان أوروبي بحروف البنك (GB/DE…)
    { regex: /\b(?:gb|ie|nl)\s?\d{2}[\s-]?[a-z]{4}(?:[\s-]?\d){10,18}\b/gi, category: 'iban' },
    // إيثريوم / USDT-ERC20
    { regex: /\b0x[a-f0-9]{40}\b/gi, category: 'crypto_wallet' },
    // بتكوين bech32
    { regex: /\bbc1[a-z0-9]{25,59}\b/gi, category: 'crypto_wallet' },
    // ترون / USDT-TRC20
    { regex: /\bT[1-9A-HJ-NP-Za-km-z]{33}\b/g, category: 'crypto_wallet' },
    // بتكوين القديم: يبدأ 1 أو 3 — يُشترط خليط أرقام وحروف (checkLegacy)
    { regex: /\b[13][a-km-zA-HJ-NP-Z1-9]{25,34}\b/g, category: 'crypto_wallet', check: m => /\d/.test(m.slice(1)) && /[a-z]/i.test(m) }
];

/**
 * @returns {{ matched: string[], categories: string[], redacted: string }}
 */
function paymentDetails(text) {
    const src = String(text || '').replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660));
    let redacted = src === text ? String(text || '') : src;
    const matched = [];
    const categories = new Set();
    for (const { regex, category, check } of PAYMENT_PATTERNS) {
        regex.lastIndex = 0;
        const hits = (src.match(regex) || []).filter(m => !check || check(m));
        if (hits.length === 0) continue;
        matched.push(...hits);
        categories.add(category);
        for (const h of hits) redacted = redacted.split(h).join('***');
    }
    return { matched, categories: [...categories], redacted };
}

// ═══════════════════════════════════════════════════════════════
// الدرجة 2: طلب أموال
// ═══════════════════════════════════════════════════════════════
// (ت|ي)? للمضارع: «ترسل لي»، «تحول لي»، «يدز»
const VERB = '(?:ت|ي)?(?:حول|حولي|حوللي|حولولي|حولت|ارسل|ارسلي|ارسللي|رسل|رسلي|ابعث|ابعثي|ابعتلي|ابعثلي|دز|دزلي|دزيلي|اشحن|اشحني|اشحنلي|سلفني|سلفيني|ادفع|ادفعي|ادفعلي|اعطني|اعطيني|عطني|عطيني|ابي|ابغي|ابغا|ابا|احتاج|محتاج|محتاجه|بدي|ساعدني|ساعديني)';
const AMOUNT = '(?:فلوس|مبلغ|ريال|ريالات|دولار|دولارات|دينار|درهم|جنيه|رصيد|كاش|مصاري|بيزات|سلفه|قرض|حواله|ايتونز|قوقل بلاي|جوجل بلاي|بطاقه شحن|بطاقه سوا|\\d{2,}\\s*(?:ريال|دولار|\\$|sar|usd|الف))';

const REQUEST_PATTERNS = [
    // فعل طلب + (حتى 3 كلمات) + مبلغ/عملة
    { regex: new RegExp(`(?:^|[\\s،,.!؟?])${VERB}(?:\\s+\\S+){0,3}?\\s+${AMOUNT}`), category: 'ask_money' },
    // سؤال عن الحساب البنكي (الرقم نفسه = الدرجة 1)
    { regex: /(?:رقم حسابك|رقم الحساب|حسابك البنكي|حساب بنكي|ايبان|ايبانك|الايبان|تحويل بنكي|حواله بنكيه|\biban\b|bank account|account number)/, category: 'bank_account' },
    // وسائل تحويل
    { regex: /(?:stc ?pay|اس تي سي باي|استي سي باي|\burpay\b|يور باي|western union|ويسترن|\bpaypal\b|بايبال|باي بال|\bbinance\b|بينانس|\busdt\b|بتكوين|\bbitcoin\b|فودافون كاش|انستاباي|انستا باي|زين كاش|\bmoneygram\b|موني جرام)/, category: 'payment_app' },
    // بطاقات الهدايا
    { regex: /(?:\bgift ?card\b|\bitunes card\b|\bgoogle play card\b|بطاقه ايتونز|بطاقه قوقل|بطاقه جوجل|بطاقه هدايا|كود شحن|كرت شحن)/, category: 'gift_card' },
    // عرض بمقابل (طلب المالك ١٨ ديسمبر): «اعرض بمقابل»، «خدمات مدفوعة»، «بمقابل مادي»، «الدفع مقدّم»
    //    ⚠️ لا «بالمقابل» وحدها (= «في المقابل» في الكلام العادي) — «بمقابل/مقابل» بلا ال مع مال، أو بعد فعل عرض
    { regex: /(?:(?:^|[\s،,.!؟?])(?:ب|ب ?ال)?مقابل (?:مادي|مالي|مبلغ|فلوس|رسوم|سعر|بسيط|رمزي)|(?:^|[\s،,.!؟?])(?:ا|ن|ت|ي)?(?:عرض|قدم|سوي)(?:لك|لكم|لج)?(?:\s+\S+){0,2}?\s+(?:بمقابل|بفلوس|بمبلغ)|(?:^|[\s،,.!؟?])(?:خدمات|خدمه|محتوي|مكالمات|مكالمه|صور|فيديوهات|فيديو|كام|عروض) (?:مدفوع|مدفوعه|بمقابل|بفلوس)|(?:الدفع|التحويل|الحواله) (?:مقدم|مقدما)|الدفع (?:قبل|اول)|حول (?:اول|قبل|مقدم)|\bpaid (?:content|pics|photos|videos|services|calls?|cam)\b|\bfor a fee\b|\bpay (?:first|upfront|in advance)\b)/, category: 'paid_offer' },
    // إنجليزي
    { regex: /\b(?:send|transfer|wire|lend|give)\s+me\s+(?:some\s+)?(?:money|cash|\$\s?\d+|\d+\s?(?:\$|usd|dollars?|sar))/, category: 'ask_money' }
];

/**
 * @returns {{ detected: boolean, categories: string[], matched: string[] }}
 */
function detectMoneyRequest(text) {
    const n = normalize(text);
    if (!n) return { detected: false, categories: [], matched: [] };
    const categories = [];
    const matched = [];
    for (const { regex, category } of REQUEST_PATTERNS) {
        const m = n.match(regex);
        if (m) {
            if (!categories.includes(category)) categories.push(category);
            matched.push(m[0].trim());
        }
    }
    return { detected: categories.length > 0, categories, matched };
}

// ═══════════════════════════════════════════════════════════════
// التسجيل والنمط
// ═══════════════════════════════════════════════════════════════

/**
 * يسجّل طلباً (درجة 1 أو 2) ويقيّم النمط. لا يرمي أبداً.
 * @param {object} ctx { sender, recipient, conversationId, messageId, text, level: 'block'|'warn', categories, matched, source }
 * @returns {Promise<{ reviewFlagged: boolean, paused: boolean, recipients: number }>}
 */
async function recordMoneyRequest(ctx) {
    const out = { reviewFlagged: false, paused: false, recipients: 0 };
    try {
        const MoneyRequestFlag = require('../models/MoneyRequestFlag');
        await MoneyRequestFlag.create({
            sender: ctx.sender,
            recipient: ctx.recipient || null,
            conversation: ctx.conversationId || null,
            message: ctx.messageId || null,
            text: String(ctx.text || '').slice(0, 1000),
            level: ctx.level,
            categories: ctx.categories || [],
            matched: (ctx.matched || []).slice(0, 10),
            source: ctx.source || 'message'
        });
        Object.assign(out, await evaluatePattern(ctx.sender));
        await strikeNewcomer(ctx.sender);
    } catch (err) {
        console.error('⚠️ moneyRequest.record:', err.message);
    }
    return out;
}

// الحساب الجديد (اليوم الأول): طلب أموال من شخصين مختلفين = إشارة قوية ← flagged (utils/newcomerReview.js)
async function strikeNewcomer(senderId) {
    const User = require('../models/User');
    const u = await User.findById(senderId).select('createdAt newcomer.status').lean();
    if (!u?.createdAt || u.newcomer?.status !== 'pending') return false;
    const { REVIEW_WINDOW_MS, newcomerStrike } = require('./newcomerReview');
    if (Date.now() - new Date(u.createdAt).getTime() > REVIEW_WINDOW_MS) return false;
    if (await distinctRecipients(senderId, new Date(u.createdAt)) < 2) return false;
    return newcomerStrike(senderId, { reason: 'طلب أموال من شخصين في اليوم الأول', strong: true });
}

async function distinctRecipients(senderId, since) {
    const MoneyRequestFlag = require('../models/MoneyRequestFlag');
    const ids = await MoneyRequestFlag.distinct('recipient', {
        sender: senderId, createdAt: { $gte: since }, recipient: { $ne: null }
    });
    return ids.length;
}

async function evaluatePattern(senderId) {
    const out = { reviewFlagged: false, paused: false, recipients: 0 };
    const since = new Date(Date.now() - PATTERN_WINDOW_DAYS * 86400000);
    out.recipients = await distinctRecipients(senderId, since);
    if (out.recipients < PATTERN_RECIPIENTS) return out;

    const User = require('../models/User');
    const user = await User.findById(senderId).select('createdAt restrictions').lean();
    if (!user) return out;

    out.reviewFlagged = await flagForReview(senderId, `🚩 يحتاج مراجعة: طلب أموال من ${out.recipients} أشخاص خلال ${PATTERN_WINDOW_DAYS} أيام`, since);

    const ageDays = (Date.now() - new Date(user.createdAt).getTime()) / 86400000;
    if (ageDays < NEW_ACCOUNT_DAYS) {
        out.paused = await pauseNewChats(senderId, 'طلب أموال من عدة أشخاص — حساب جديد');
    }
    return out;
}

// Violation «يحتاج مراجعة» مرة واحدة لكل نافذة
async function flagForReview(userId, reason, since) {
    const Violation = require('../models/Violation');
    const exists = await Violation.exists({ user: userId, type: 'money_request', createdAt: { $gte: since } });
    if (exists) return false;
    await Violation.create({
        user: userId,
        type: 'money_request',
        reason,
        action: 'none',
        source: 'auto',
        evidence: { kind: 'text', text: reason }
    });
    return true;
}

/**
 * إيقاف بدء المحادثات الجديدة 24س (المحادثات القائمة تعمل) — كإيقاف الحسابات الخارجية.
 * ⚠️ لا يغلب تقييداً أشدّ أو أطول قائماً.
 */
async function pauseNewChats(userId, why) {
    const User = require('../models/User');
    const user = await User.findById(userId).select('restrictions');
    if (!user) return false;
    const until = new Date(Date.now() + PAUSE_HOURS * 3600000);
    const r = user.restrictions || (user.restrictions = {});
    const active = r.messagingRestricted && (!r.messagingRestrictedUntil || new Date(r.messagingRestrictedUntil) > new Date());
    if (active && (r.messagingRestrictedLevel === 'all' || !r.messagingRestrictedUntil || new Date(r.messagingRestrictedUntil) >= until)) {
        return false;
    }
    await User.updateOne({ _id: userId }, {
        $set: {
            'restrictions.messagingRestricted': true,
            'restrictions.messagingRestrictedUntil': until,
            'restrictions.messagingRestrictedLevel': 'new_only',
            'restrictions.restrictionReason': 'money_request'
        }
    });
    try {
        await require('./supportThread').postPenalty(userId, {
            level: 0, action: 'restrict', until,
            body: `أُوقف بدء محادثات جديدة لمدة 24 ساعة بسبب طلب أموال من عدة أشخاص. محادثاتك الحالية تعمل كالمعتاد، وحسابك محال لمراجعة فريق الإشراف.`,
            reason: 'طلب أموال'
        });
    } catch (_) { /* غير حرج */ }
    console.log(`💸 money_request pause: ${userId} (${why})`);
    return true;
}

/**
 * بلاغ احتيال جديد على مستخدم: شخصان مختلفان خلال 7 أيام + له طلب أموال مسجَّل خلال 30 يوماً
 * ← مراجعة + إيقاف. (بلا شرط الطلب المسجَّل يكفي حسابان لإيقاف أي أحد.)
 */
async function onFraudReport(reportedUserId) {
    try {
        if (!reportedUserId) return { paused: false };
        const MoneyRequestFlag = require('../models/MoneyRequestFlag');
        const hasFlag = await MoneyRequestFlag.exists({
            sender: reportedUserId, createdAt: { $gte: new Date(Date.now() - 30 * 86400000) }
        });
        if (!hasFlag) return { paused: false };
        const Report = require('../models/Report');
        const since = new Date(Date.now() - PATTERN_WINDOW_DAYS * 86400000);
        const reporters = await Report.distinct('reportedBy', {
            reportedUser: reportedUserId, category: 'fraud', createdAt: { $gte: since }
        });
        if (reporters.length < FRAUD_REPORTERS) return { paused: false };
        await flagForReview(reportedUserId, `🚩 يحتاج مراجعة: طلب أموال + ${reporters.length} بلاغات احتيال خلال ${PATTERN_WINDOW_DAYS} أيام`, since);
        const paused = await pauseNewChats(reportedUserId, 'بلاغات احتيال');
        return { paused };
    } catch (err) {
        console.error('⚠️ moneyRequest.onFraudReport:', err.message);
        return { paused: false };
    }
}

const PAYMENT_CATEGORIES = ['iban', 'crypto_wallet'];

module.exports = {
    normalize,
    paymentDetails,
    detectMoneyRequest,
    recordMoneyRequest,
    evaluatePattern,
    onFraudReport,
    pauseNewChats,
    PAYMENT_CATEGORIES,
    PATTERN_RECIPIENTS,
    PATTERN_WINDOW_DAYS,
    NEW_ACCOUNT_DAYS
};
