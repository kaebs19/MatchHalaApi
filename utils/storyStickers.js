// 🧩 ملصقات القصة التفاعلية الجديدة (٣٠ نوفمبر، طلب المالك) — بنمط الاستطلاع: الملصق مرسوم في الصورة
// (النسخ القديمة تراه ثابتاً) وبياناته بموضعه، والعارض يرسم البطاقة حيّة فوقه.
//  • quiz: سؤال + 2…4 خيارات + الصحيح. الصحيح والأعداد لا تصل المشاهد قبل أن يجيب (مرة واحدة).
//  • slider: سؤال + إيموجي، المشاهد يختار 0…1 مرة واحدة؛ المتوسط يظهر بعد جوابه، ولصاحبها دائماً.
//  • countdown: عنوان + موعد (بعد دقيقة … 30 يوماً). «ذكّرني» في StoryCountdownReminder ← push عند الموعد.
// النصوص تمرّ على فلتر الترويج والكلمات المحظورة (المحظور يرفض القصة كالاستطلاع).

const QUIZ_QUESTION_MAX = 80;
const QUIZ_OPTION_MAX = 25;
const SLIDER_QUESTION_MAX = 80;
const COUNTDOWN_TITLE_MAX = 40;
const COUNTDOWN_MAX_MS = 30 * 86400000;
const COUNTDOWN_MIN_MS = 60 * 1000;

const unitNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null);
const parseJSON = (raw) => { if (typeof raw !== 'string' || !raw) return null; try { return JSON.parse(raw); } catch { return undefined; } };
const invalid = (message) => ({ error: { status: 400, message, code: 'STORY_INVALID' } });
const str = (v) => (typeof v === 'string' ? v.trim() : '');

/** إيموجي واحد أو اثنان — لا حروف ولا أرقام (لا نصّ حرّ يفلت من الفلتر) */
function validEmoji(e) {
    if (typeof e !== 'string' || !e || e.length > 12) return false;
    if (/[\p{L}\p{N}]/u.test(e.replace(/️|‍/g, ''))) return false;
    return /\p{Extended_Pictographic}/u.test(e);
}

/** يُرجع { quiz, slider, countdown } (ما وُجد منها) أو { error } */
async function parseStickers(body = {}, textBlocked, blockedError) {
    const out = {};

    const quiz = parseJSON(body.quiz);
    if (quiz === undefined) return invalid('الاختبار غير صالح');
    if (quiz) {
        const question = str(quiz.question);
        const options = Array.isArray(quiz.options) ? quiz.options.map(str) : [];
        const correct = quiz.correct;
        const x = unitNum(quiz.x), y = unitNum(quiz.y), size = unitNum(quiz.size);
        if (!question || question.length > QUIZ_QUESTION_MAX || options.length < 2 || options.length > 4
            || options.some(o => !o || o.length > QUIZ_OPTION_MAX)
            || !Number.isInteger(correct) || correct < 0 || correct >= options.length || x == null || y == null || size == null) {
            return invalid(`الاختبار: سؤال حتى ${QUIZ_QUESTION_MAX} حرفاً و2–4 خيارات حتى ${QUIZ_OPTION_MAX} حرفاً`);
        }
        for (const t of [question, ...options]) if (await textBlocked(t)) return { error: blockedError };
        out.quiz = { question, options, correct, counts: options.map(() => 0), x, y, size };
    }

    const slider = parseJSON(body.slider);
    if (slider === undefined) return invalid('المنزلق غير صالح');
    if (slider) {
        const question = str(slider.question);
        const x = unitNum(slider.x), y = unitNum(slider.y), size = unitNum(slider.size);
        if (!question || question.length > SLIDER_QUESTION_MAX || !validEmoji(slider.emoji) || x == null || y == null || size == null) {
            return invalid(`المنزلق: سؤال حتى ${SLIDER_QUESTION_MAX} حرفاً وإيموجي`);
        }
        if (await textBlocked(question)) return { error: blockedError };
        out.slider = { question, emoji: slider.emoji, count: 0, sum: 0, x, y, size };
    }

    const countdown = parseJSON(body.countdown);
    if (countdown === undefined) return invalid('العدّ التنازلي غير صالح');
    if (countdown) {
        const title = str(countdown.title);
        const endsAt = new Date(countdown.endsAt);
        const x = unitNum(countdown.x), y = unitNum(countdown.y), size = unitNum(countdown.size);
        const delta = endsAt.getTime() - Date.now();
        if (!title || title.length > COUNTDOWN_TITLE_MAX || !Number.isFinite(delta) || delta < COUNTDOWN_MIN_MS || delta > COUNTDOWN_MAX_MS
            || x == null || y == null || size == null) {
            return invalid(`العدّ التنازلي: عنوان حتى ${COUNTDOWN_TITLE_MAX} حرفاً وموعد خلال 30 يوماً`);
        }
        if (await textBlocked(title)) return { error: blockedError };
        out.countdown = { title, endsAt, reminders: 0, x, y, size };
    }
    return out;
}

/** view: مشاهدة هذا المستخدم (quizAnswer/sliderValue/countdownRemind) — للمشاهد وحده */
function serializeStickers(story, { owner = false, view = null } = {}) {
    const out = {};
    const q = story.quiz;
    if (q?.question && Array.isArray(q.options) && q.options.length >= 2) {
        const answered = Number.isInteger(view?.quizAnswer);
        out.quiz = {
            question: q.question, options: q.options, x: q.x, y: q.y, size: q.size,
            ...(owner || answered ? { counts: q.options.map((_, i) => q.counts?.[i] || 0), correct: q.correct } : {}),
            ...(owner ? {} : { myAnswer: answered ? view.quizAnswer : null })
        };
    }
    const s = story.slider;
    if (s?.question && s.emoji) {
        const answered = typeof view?.sliderValue === 'number';
        const average = s.count > 0 ? Math.round((s.sum / s.count) * 1000) / 1000 : null;
        out.slider = {
            question: s.question, emoji: s.emoji, x: s.x, y: s.y, size: s.size,
            ...(owner || answered ? { average, count: s.count || 0 } : {}),
            ...(owner ? {} : { myValue: answered ? view.sliderValue : null })
        };
    }
    const c = story.countdown;
    if (c?.title && c.endsAt) {
        out.countdown = {
            title: c.title, endsAt: c.endsAt, x: c.x, y: c.y, size: c.size,
            ...(owner ? { reminders: c.reminders || 0 } : { reminded: !!view?.countdownRemind })
        };
    }
    return out;
}

/** إعادة النشر من الأرشيف: الملصقات بأعداد مصفّرة، والعدّ المنتهي يسقط */
function resetForRepost(old) {
    const out = {};
    if (old.quiz?.question) out.quiz = { ...old.quiz, counts: old.quiz.options.map(() => 0) };
    if (old.slider?.question) out.slider = { ...old.slider, count: 0, sum: 0 };
    if (old.countdown?.title && new Date(old.countdown.endsAt) > new Date(Date.now() + COUNTDOWN_MIN_MS)) {
        out.countdown = { ...old.countdown, reminders: 0 };
    }
    return out;
}

/** ⏰ كل 5 دقائق (دورة storySweeper): من طلب التذكير وحلّ الموعد — مطالبة ذرّية بـ sentAt */
async function sweepCountdownReminders(now = new Date()) {
    const Reminder = require('../models/StoryCountdownReminder');
    const due = await Reminder.find({ sentAt: null, endsAt: { $lte: now } }).limit(500).lean();
    let sent = 0;
    for (const r of due) {
        const claimed = await Reminder.updateOne({ _id: r._id, sentAt: null }, { $set: { sentAt: now } });
        if (!claimed.modifiedCount) continue;
        // متأخر أكثر من يوم (توقّف الخادم مثلاً) ← لا إشعار قديم
        if (now - new Date(r.endsAt) > 86400000) continue;
        await require('../services/pushNotificationService').sendNotificationToUser(String(r.user), {
            title: '⏰ حان الموعد',
            body: r.title
        }, { type: 'story_countdown', storyId: String(r.story), senderId: String(r.owner) }, false).catch(() => null);
        sent += 1;
    }
    return sent;
}

module.exports = { parseStickers, serializeStickers, resetForRepost, sweepCountdownReminders, validEmoji };
