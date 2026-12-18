// Mobile Routes - قصص البروفايل
// صور فقط · 5 قصص نشطة مجاناً (10 لهلا+) · كل قصة 24 ساعة · يراها كل من يفتح البروفايل.
// المشاهدات: العدد لصاحب القصة دائماً، والأسماء لمشترك هلا+ فقط (مثل «الزوار»).
// قواعد لا تُرخى: لا قصص بين طرفَي حظر، ولا قصص لمحظور/معطَّل، والتخفي أو المشرف لا يُسجّل مشاهدة ظاهرة.
const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const mongoose = require('mongoose');
const User = require('../../models/User');
const Story = require('../../models/Story');
const StoryView = require('../../models/StoryView');
const { protect } = require('../../middleware/auth');
const { getFullUrl, getBlockState, isUserFullyBanned } = require('./helpers');
const { checkBannedWords } = require('../bannedWords');
const { detectExternalPromotion } = require('../../utils/externalPromotionDetector');
const { notifyStoryScreenshot, notifyFriendsOfStory } = require('../../utils/storyNotifications');
const { audienceClause, ownerAudienceFilter, canSeeAudience, areFriends, parseAudience, friendIdsOf, CLOSE_FRIENDS_MAX } = require('../../utils/storyAudience');
const { blockIfNude } = require('../../utils/nudity');
const storyArchive = require('../../utils/storyArchive');
const storyStickers = require('../../utils/storyStickers');
const storyChain = require('../../utils/storyChain');
const StoryChain = require('../../models/StoryChain');

// القصص النشطة: 5 مجاناً (كانت 3 حتى ٢٨ نوفمبر — طلب المالك)، 10 لمشترك هلا+
const STORY_MAX_ACTIVE = { free: 5, premium: 10 };
const STORY_TTL_MS = 24 * 60 * 60 * 1000;
const STORY_MAX_EDGE = 1920;
const STATUS_MAX_USERS = 200;
const STORY_TEXT_MAX = 250;
const STORY_BACKGROUNDS = 8;   // عدد خلفيات القصة النصّية في التطبيق (0…7)
// تفاعلات القصة المسموحة — قائمة ثابتة (لا نصّ حرّ يصل لصاحب القصة)
const STORY_REACTIONS = ['❤️', '😍', '😂', '😮', '😢', '🔥', '👏'];

// ⚠️ uploads/ephemeral لا uploads/stories: Nginx يقدّمه بـ private, no-store فلا يبقى في
//    Cloudflare بعد انتهاء القصة. مجلد جديد تحت /uploads/ كان سيُخزَّن 30 يوماً (immutable).
const STORY_DIR = path.join(__dirname, '..', '..', 'uploads', 'ephemeral');
if (!fs.existsSync(STORY_DIR)) fs.mkdirSync(STORY_DIR, { recursive: true });

const uploadStoryImage = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, STORY_DIR),
        filename: (req, file, cb) => cb(null, `story-up-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`)
    }),
    limits: { fileSize: 4 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (/^image\/(jpeg|jpg|png|heic|heif|webp)$/.test(file.mimetype)) return cb(null, true);
        cb(new Error('فقط الصور مسموحة'));
    }
});

function receiveStoryImage(req, res, next) {
    uploadStoryImage.single('image')(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ success: false, message: 'حجم الصورة كبير جداً', code: 'STORY_TOO_LARGE' });
        }
        return res.status(400).json({ success: false, message: err.message || 'ملف الصورة غير صالح', code: 'STORY_INVALID' });
    });
}

const isPremiumActive = (user) => !!(user?.isPremium && user.premiumExpiresAt && new Date(user.premiumExpiresAt) > new Date());
const maxStoriesFor = (user) => (isPremiumActive(user) ? STORY_MAX_ACTIVE.premium : STORY_MAX_ACTIVE.free);

// القصص النشطة فعلاً — الكنس كل 5 دقائق، فالوقت يُفحص هنا أيضاً
const activeFilter = (extra = {}) => ({ status: 'active', expiresAt: { $gt: new Date() }, ...extra });
// ما يراه غير صاحبها: النشطة غير المحجوبة (heldAt: null يطابق الحقل الغائب أيضاً)
const visibleFilter = (extra = {}) => activeFilter({ heldAt: null, ...extra });

/** 📊 الاستطلاع: الأعداد لصاحبها دائماً، ولغيره بعد أن يصوّت (كي لا يتأثر تصويته بالنتيجة) */
const serializePoll = (poll, { owner, myVote }) => {
    if (!poll?.question || !Array.isArray(poll.options) || poll.options.length !== 2) return undefined;
    const counts = [poll.counts?.[0] || 0, poll.counts?.[1] || 0];
    const showCounts = owner || myVote === 0 || myVote === 1;
    return {
        question: poll.question,
        options: poll.options,
        x: poll.x, y: poll.y, size: poll.size,
        ...(showCounts ? { counts } : {}),
        ...(owner ? {} : { myVote: myVote ?? null })
    };
};

const serialize = (story, { owner = false, viewed = false, myReaction = null, myVote = null, myView = null } = {}) => ({
    _id: story._id,
    kind: story.kind || 'image',
    text: story.kind === 'text' ? story.text : undefined,
    background: story.kind === 'text' ? (story.background || 0) : undefined,
    imageUrl: getFullUrl(story.imageUrl),
    width: story.width,
    height: story.height,
    createdAt: story.createdAt,
    expiresAt: story.expiresAt,
    locationTag: story.locationTag?.place ? story.locationTag : undefined,
    poll: serializePoll(story.poll, { owner, myVote }),
    askBox: story.askBox?.prompt ? story.askBox : undefined,
    ...storyStickers.serializeStickers(story, { owner, view: myView }),
    music: story.music?.trackId ? story.music : undefined,
    // count يُضاف بعد التسلسل (withChainCounts) — عدد من شاركوا في السلسلة
    chain: story.chain?.id ? { id: story.chain.id, prompt: story.chain.prompt, x: story.chain.x, y: story.chain.y, size: story.chain.size } : undefined,
    audience: story.audience || 'everyone',
    ...(owner
        ? { viewCount: story.viewCount || 0, screenshotCount: story.screenshotCount || 0, reactionCount: story.reactionCount || 0, held: !!story.heldAt, heldReason: story.heldAt ? (story.heldReason || 'reports') : undefined }
        : { viewed, myReaction })
});

/** 🔗 عدد المشاركين لكل سلسلة في القائمة — استعلام واحد */
async function withChainCounts(list) {
    const chainIds = [...new Set(list.filter(s => s.chain?.id).map(s => String(s.chain.id)))];
    if (!chainIds.length) return list;
    const chains = await StoryChain.find({ _id: { $in: chainIds } }).select('count').lean();
    const counts = new Map(chains.map(c => [String(c._id), c.count || 1]));
    list.forEach(s => { if (s.chain?.id) s.chain.count = counts.get(String(s.chain.id)) || 1; });
    return list;
}

// 🗂️ التطبيق الجديد يرسل archive=1 حسب إعداد المستخدم — القديم لا يرسل فلا تُحفظ قصته
const wantsArchive = (body) => body?.archive === '1' || body?.archive === true;

const unlinkQuiet = (p) => { if (p) { try { fs.unlinkSync(p); } catch (e) { /* ignore */ } } };

// @route   POST /api/mobile/stories
// @desc    نشر قصة (multipart: image)
// @access  Private
router.post('/stories', protect, receiveStoryImage, async (req, res) => {
    const uploaded = req.file?.path;
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'لم يتم رفع صورة', code: 'STORY_INVALID' });
        }
        const gate = await publishGate(req);
        if (gate) {
            unlinkQuiet(uploaded);
            return res.status(gate.status).json(gate.body);
        }
        const activeCount = await Story.countDocuments(activeFilter({ user: req.user._id }));

        // ✍️ نصّ على الصورة (هلا+) — التطبيق يرسمه في الصورة ويرسله هنا: البكسلات لا تُفحص،
        //    فالنصّ يمرّ على الفلاتر نفسها ويُحفظ في text للإشراف
        const caption = typeof req.body?.caption === 'string' ? req.body.caption.trim() : '';
        if (caption) {
            // القصة النصّية بملصقات تُرسم صورة في التطبيق — نصّها للجميع كالقصة النصّية
            const refusal = !isPremiumActive(req.user) && req.body.textStory !== '1'
                ? { status: 403, message: 'النص على القصة ميزة لمشتركي هلا+', code: 'STORY_PREMIUM_REQUIRED' }
                : caption.length > STORY_TEXT_MAX
                    ? { status: 400, message: `النصّ حتى ${STORY_TEXT_MAX} حرفاً`, code: 'STORY_INVALID' }
                    : (detectExternalPromotion(caption).detected || (await checkBannedWords(caption)).hasBannedWords)
                        ? { status: 422, message: 'النص يحتوي محتوى غير مسموح (حسابات خارجية أو كلمات محظورة) — عدّله وأعد المحاولة', code: 'STORY_TEXT_BLOCKED' }
                        : null;
            if (refusal) {
                unlinkQuiet(uploaded);
                return res.status(refusal.status).json({ success: false, message: refusal.message, code: refusal.code });
            }
        }

        // 📍 ملصق المدينة (اختياري): اسم + موضع نسبي. خطأ فيه يُسقطه ولا يرفض القصة
        const locationTag = await parseLocationTag(req.body?.locationTag);

        // 📊/❓ استطلاع و«اسألني» — نصّ كتبه المستخدم: المحظور يرفض القصة (لا يُسقط بصمت)
        const interactive = await parseInteractive(req.body);
        if (interactive.error) {
            unlinkQuiet(uploaded);
            return res.status(interactive.error.status).json({ success: false, message: interactive.error.message, code: interactive.error.code });
        }
        // 🧩 اختبار / منزلق / عدّ تنازلي — بالقواعد نفسها
        const stickers = await storyStickers.parseStickers(req.body, textBlocked, BLOCKED_TEXT);
        if (stickers.error) {
            unlinkQuiet(uploaded);
            return res.status(stickers.error.status).json({ success: false, message: stickers.error.message, code: stickers.error.code });
        }
        // 🎵 أغنية و🔗 «أضف قصتك»
        const music = await storyChain.parseMusic(req.body);
        const chain = music.error ? {} : await storyChain.parseChain(req.body, textBlocked, BLOCKED_TEXT);
        const extraError = music.error || chain.error;
        if (extraError) {
            unlinkQuiet(uploaded);
            return res.status(extraError.status).json({ success: false, message: extraError.message, code: extraError.code });
        }

        // 🛡️ كشف العُري على خادمنا (utils/nudity) — المكشوف يُمنع ويُحفظ للمراجعة
        // ⏸ اشتباه العُري لا يرفض: القصة تُنشر محجوبة عن الآخرين حتى يراجعها المشرف (utils/nudity/review.js)
        const nudity = await blockIfNude({ filePath: uploaded, userId: req.user._id, source: 'story', hold: true });

        // إعادة ترميز: تطبيق اتجاه EXIF، تصغير، وإسقاط كل البيانات الوصفية (الموقع GPS)
        const sharp = require('sharp');
        const fileName = `story-${Date.now()}-${crypto.randomBytes(12).toString('hex')}.jpg`;
        const outPath = path.join(STORY_DIR, fileName);
        let info;
        try {
            info = await sharp(uploaded)
                .rotate()
                .resize({ width: STORY_MAX_EDGE, height: STORY_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: 82, mozjpeg: true })
                .toFile(outPath);
        } catch (e) {
            unlinkQuiet(uploaded);
            unlinkQuiet(outPath);
            return res.status(400).json({ success: false, message: 'ملف الصورة غير صالح', code: 'STORY_INVALID' });
        }
        unlinkQuiet(uploaded);

        const story = await Story.create({
            user: req.user._id,
            imageUrl: `/uploads/ephemeral/${fileName}`,
            text: caption || null,
            ...(locationTag ? { locationTag } : {}),
            ...(interactive.poll ? { poll: interactive.poll } : {}),
            ...(interactive.askBox ? { askBox: interactive.askBox } : {}),
            ...(stickers.quiz ? { quiz: stickers.quiz } : {}),
            ...(stickers.slider ? { slider: stickers.slider } : {}),
            ...(stickers.countdown ? { countdown: stickers.countdown } : {}),
            ...(music.music ? { music: music.music } : {}),
            audience: parseAudience(req.body?.audience),
            ownerArchive: wantsArchive(req.body),
            width: info.width,
            height: info.height,
            expiresAt: new Date(Date.now() + STORY_TTL_MS),
            ...(nudity?.held ? { heldAt: new Date(), heldReason: 'nudity' } : {})
        });
        if (chain.chain) {
            const attached = await storyChain.attachChain(chain.chain, story, req.user._id).catch(e => { console.error('🔗 سلسلة القصة:', e.message); return null; });
            if (attached) {
                story.chain = attached;
                await Story.updateOne({ _id: story._id }, { $set: { chain: attached } });
            }
        }
        if (nudity?.held) {
            if (nudity.blockedImageId) {
                await require('../../models/BlockedImage').updateOne({ _id: nudity.blockedImageId }, { $set: { story: story._id } });
            }
        } else {
            notifyFriendsOfStory(story, req.user).catch(e => console.error('friend-story notify:', e.message));
        }

        res.status(201).json({
            success: true,
            data: { story: (await withChainCounts([serialize(story.toObject ? story.toObject() : story, { owner: true })]))[0], active: activeCount + 1, max: maxStoriesFor(req.user), freeMax: STORY_MAX_ACTIVE.free, premiumMax: STORY_MAX_ACTIVE.premium }
        });
    } catch (error) {
        unlinkQuiet(uploaded);
        console.error('خطأ في نشر القصة:', error);
        res.status(500).json({ success: false, message: 'فشل نشر القصة' });
    }
});

/** ملصق المدينة من التطبيق (JSON نصّي في multipart) — null إن لم يكن صالحاً.
 *  الاسم نصّ من العميل فيمرّ على الفلاتر: لا يصير مدخلاً لحساب خارجي يُضغط عليه */
async function parseLocationTag(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    let tag;
    try { tag = JSON.parse(raw); } catch { return null; }
    const place = typeof tag?.place === 'string' ? tag.place.trim() : '';
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null);
    const x = num(tag?.x), y = num(tag?.y), size = num(tag?.size);
    if (!place || place.length > 60 || x == null || y == null || size == null) return null;
    if (detectExternalPromotion(place).detected || (await checkBannedWords(place)).hasBannedWords) return null;
    return { place, x, y, size };
}

const POLL_QUESTION_MAX = 80;
const POLL_OPTION_MAX = 25;
const ASK_PROMPT_MAX = 80;
const BLOCKED_TEXT = { status: 422, message: 'النص يحتوي محتوى غير مسموح (حسابات خارجية أو كلمات محظورة) — عدّله وأعد المحاولة', code: 'STORY_TEXT_BLOCKED' };
const textBlocked = async (t) => detectExternalPromotion(t).detected || (await checkBannedWords(t)).hasBannedWords;
const unitNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null);

/** poll / askBox من multipart (JSON نصّي). يُرجع { poll, askBox } أو { error } */
async function parseInteractive(body = {}) {
    const out = {};
    const parse = (raw) => { if (typeof raw !== 'string' || !raw) return null; try { return JSON.parse(raw); } catch { return undefined; } };

    const poll = parse(body.poll);
    if (poll === undefined) return { error: { status: 400, message: 'استطلاع غير صالح', code: 'STORY_INVALID' } };
    if (poll) {
        const question = typeof poll.question === 'string' ? poll.question.trim() : '';
        const options = Array.isArray(poll.options) ? poll.options.map(o => (typeof o === 'string' ? o.trim() : '')) : [];
        const x = unitNum(poll.x), y = unitNum(poll.y), size = unitNum(poll.size);
        if (!question || question.length > POLL_QUESTION_MAX || options.length !== 2 || options.some(o => !o || o.length > POLL_OPTION_MAX)
            || x == null || y == null || size == null) {
            return { error: { status: 400, message: `الاستطلاع: سؤال حتى ${POLL_QUESTION_MAX} حرفاً وخياران حتى ${POLL_OPTION_MAX} حرفاً`, code: 'STORY_INVALID' } };
        }
        for (const t of [question, ...options]) if (await textBlocked(t)) return { error: BLOCKED_TEXT };
        out.poll = { question, options, counts: [0, 0], x, y, size };
    }

    const ask = parse(body.askBox);
    if (ask === undefined) return { error: { status: 400, message: 'صندوق السؤال غير صالح', code: 'STORY_INVALID' } };
    if (ask) {
        const prompt = typeof ask.prompt === 'string' ? ask.prompt.trim() : '';
        const x = unitNum(ask.x), y = unitNum(ask.y), size = unitNum(ask.size);
        if (!prompt || prompt.length > ASK_PROMPT_MAX || x == null || y == null || size == null) {
            return { error: { status: 400, message: `«اسألني»: حتى ${ASK_PROMPT_MAX} حرفاً`, code: 'STORY_INVALID' } };
        }
        if (await textBlocked(prompt)) return { error: BLOCKED_TEXT };
        out.askBox = { prompt, x, y, size };
    }
    return out;
}

// قبل أي نشر: ممنوع/محظور + الحدّ. يُرجع ردّ الرفض أو null
async function publishGate(req) {
    if (isUserFullyBanned(req.user) || req.user.suspension?.isSuspended) {
        return { status: 403, body: { success: false, message: 'لا يمكنك نشر قصص حالياً', code: 'STORY_FORBIDDEN' } };
    }
    // منع من المشرف لفترة (لوحة التحكم ← قصص المستخدم)
    const banUntil = req.user.storyBan?.until ? new Date(req.user.storyBan.until) : null;
    if (banUntil && banUntil > new Date()) {
        const day = banUntil.toLocaleDateString('ar-SA', { day: 'numeric', month: 'long' });
        return {
            status: 403,
            body: {
                success: false,
                message: `أنت ممنوع من نشر القصص حتى ${day} لمخالفة سياسة المحتوى`,
                code: 'STORY_BANNED',
                data: { until: banUntil, reason: req.user.storyBan.reason || null }
            }
        };
    }
    const activeCount = await Story.countDocuments(activeFilter({ user: req.user._id }));
    const max = maxStoriesFor(req.user);
    if (activeCount >= max) {
        const premium = isPremiumActive(req.user);
        return {
            status: 429,
            body: {
                success: false,
                message: premium
                    ? `لديك ${max} قصص نشطة — احذف واحدة أو انتظر انتهاءها`
                    : `مسموح ${max} قصص نشطة — اشترك في هلا+ لإضافة حتى ${STORY_MAX_ACTIVE.premium}`,
                code: 'STORY_LIMIT',
                data: { max, active: activeCount, freeMax: STORY_MAX_ACTIVE.free, premiumMax: STORY_MAX_ACTIVE.premium, isPremium: premium }
            }
        };
    }
    return null;
}

// @route   POST /api/mobile/stories/text
// @desc    قصة نصّية { text ≤250, background 0…7 } — فلتر الترويج الخارجي والكلمات المحظورة (422)
// @access  Private
router.post('/stories/text', protect, async (req, res) => {
    try {
        const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
        if (!text) {
            return res.status(400).json({ success: false, message: 'اكتب نصّ القصة', code: 'STORY_INVALID' });
        }
        if (text.length > STORY_TEXT_MAX) {
            return res.status(400).json({ success: false, message: `النصّ حتى ${STORY_TEXT_MAX} حرفاً`, code: 'STORY_INVALID' });
        }
        const gate = await publishGate(req);
        if (gate) return res.status(gate.status).json(gate.body);

        // ⚠️ النصّ الحرّ الوحيد في القصص — يفلت منه الترويج لحسابات خارجية إن لم يُفحص
        if (detectExternalPromotion(text).detected || (await checkBannedWords(text)).hasBannedWords) {
            return res.status(422).json({
                success: false,
                message: 'النص يحتوي محتوى غير مسموح (حسابات خارجية أو كلمات محظورة) — عدّله وأعد المحاولة',
                code: 'STORY_TEXT_BLOCKED'
            });
        }

        const bg = Number.isInteger(req.body?.background) && req.body.background >= 0 && req.body.background < STORY_BACKGROUNDS
            ? req.body.background : 0;
        const story = await Story.create({
            user: req.user._id,
            kind: 'text',
            text,
            background: bg,
            audience: parseAudience(req.body?.audience),
            ownerArchive: wantsArchive(req.body),
            expiresAt: new Date(Date.now() + STORY_TTL_MS)
        });
        notifyFriendsOfStory(story, req.user).catch(e => console.error('friend-story notify:', e.message));
        const active = await Story.countDocuments(activeFilter({ user: req.user._id }));
        res.status(201).json({ success: true, data: { story: serialize(story, { owner: true }), active, max: maxStoriesFor(req.user), freeMax: STORY_MAX_ACTIVE.free, premiumMax: STORY_MAX_ACTIVE.premium } });
    } catch (error) {
        console.error('خطأ في نشر قصة نصّية:', error);
        res.status(500).json({ success: false, message: 'فشل نشر القصة' });
    }
});

// @route   GET /api/mobile/stories/me
// @desc    قصصي النشطة مع عدد المشاهدات
// @access  Private
router.get('/stories/me', protect, async (req, res) => {
    try {
        const stories = await Story.find(activeFilter({ user: req.user._id })).sort({ createdAt: 1 }).lean();
        res.json({
            success: true,
            data: { stories: await withChainCounts(stories.map(s => serialize(s, { owner: true }))), max: maxStoriesFor(req.user), freeMax: STORY_MAX_ACTIVE.free, premiumMax: STORY_MAX_ACTIVE.premium }
        });
    } catch (error) {
        console.error('خطأ في جلب قصصي:', error);
        res.status(500).json({ success: false, message: 'فشل جلب القصص' });
    }
});

// @route   GET /api/mobile/users/:userId/stories
// @desc    قصص مستخدم (مع «شاهدتُها؟» لكل قصة)
// @access  Private
router.get('/users/:userId/stories', protect, async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        const isOwner = String(userId) === String(req.user._id);

        if (!isOwner) {
            const owner = await User.findById(userId).select('isActive bannedWords suspension').lean();
            if (!owner || isUserFullyBanned(owner)) {
                return res.json({ success: true, data: { stories: [] } });
            }
            const block = await getBlockState(req.user._id, userId);
            if (block.blocked) {
                return res.json({ success: true, data: { stories: [] } });
            }
        }

        // صاحبها يرى المحجوبة (مع held)، وغيره لا — و«الأصدقاء فقط» لأصدقائه، و«المقرّبون» لقائمته
        const audience = await ownerAudienceFilter(userId, req.user._id);
        const stories = await Story.find((isOwner ? activeFilter : visibleFilter)({ user: userId, ...audience })).sort({ createdAt: 1 }).lean();
        let viewedSet = new Set();
        const reactionMap = new Map();
        const voteMap = new Map();
        const viewMap = new Map();
        if (!isOwner && stories.length) {
            const seen = await StoryView.find({ viewer: req.user._id, story: { $in: stories.map(s => s._id) } })
                .select('story reaction pollVote quizAnswer sliderValue countdownRemind').lean();
            viewedSet = new Set(seen.map(v => String(v.story)));
            seen.forEach(v => {
                viewMap.set(String(v.story), v);
                if (v.reaction) reactionMap.set(String(v.story), v.reaction);
                if (v.pollVote === 0 || v.pollVote === 1) voteMap.set(String(v.story), v.pollVote);
            });
        }

        const muted = !isOwner && (req.user.storyMutedUsers || []).some(id => String(id) === String(userId));
        res.json({
            success: true,
            data: {
                stories: await withChainCounts(stories.map(s => serialize(s, {
                    owner: isOwner,
                    viewed: viewedSet.has(String(s._id)),
                    myReaction: reactionMap.get(String(s._id)) || null,
                    myVote: voteMap.has(String(s._id)) ? voteMap.get(String(s._id)) : null,
                    myView: viewMap.get(String(s._id)) || null
                }))),
                muted
            }
        });
    } catch (error) {
        console.error('خطأ في جلب قصص المستخدم:', error);
        res.status(500).json({ success: false, message: 'فشل جلب القصص' });
    }
});

// @route   GET /api/mobile/stories/feed?limit=30
// @desc    «القصص» من الاكتشاف: أصحاب القصص مرتّبين — غير المُشاهَد أولاً، ثم بنقاط:
//          التفاعل (تفاعلات ×4 + مشاهدات، لوغاريتمي) + المشترك/الموثّق + الحداثة + عشوائية مقصودة
//          (لا يتكرّر الترتيب نفسه)، مع خفض قوي للمُبلَّغ عنها والحسابات المخفية (خفض لا استبعاد).
//          يُستبعد: أنا، الحظر بأي اتجاه، المكتومون، المحظورون كلياً وغير النشطين. المحجوبة بالبلاغات
//          لا تظهر أصلاً (visibleFilter). العميل يجلب قصص كل صاحب حين يحين دوره في العارض.
// @access  Private
const FEED_MAX = 50;
const FEED_CANDIDATES = 400;
router.get('/stories/feed', protect, async (req, res) => {
    try {
        const limit = Math.min(FEED_MAX, Math.max(1, parseInt(req.query.limit, 10) || 30));
        const me = String(req.user._id);

        const groups = await Story.aggregate([
            { $match: visibleFilter(await audienceClause(req.user._id)) },
            { $group: {
                _id: '$user',
                storyIds: { $push: '$_id' },
                latest: { $max: '$createdAt' },
                views: { $sum: '$viewCount' },
                reactions: { $sum: '$reactionCount' },
                reports: { $sum: '$reportCount' },
                close: { $max: { $cond: [{ $eq: ['$audience', 'close'] }, 1, 0] } }
            } },
            { $sort: { latest: -1 } },
            { $limit: FEED_CANDIDATES }
        ]);
        if (!groups.length) return res.json({ success: true, data: { owners: [] } });

        const myBlocked = new Set((req.user.blockedUsers || []).map(String));
        const myMuted = new Set((req.user.storyMutedUsers || []).map(String));
        const owners = await User.find({ _id: { $in: groups.map(g => g._id) } })
            .select('name profileImage photos isActive bannedWords suspension blockedUsers isPremium premiumExpiresAt verification.isVerified hidden')
            .lean();
        const ownerById = new Map(owners.map(u => [String(u._id), u]));

        const now = Date.now();
        const visible = groups.filter(g => {
            const id = String(g._id);
            const u = ownerById.get(id);
            return u && id !== me
                && u.isActive !== false
                && !isUserFullyBanned(u)
                && !myBlocked.has(id) && !myMuted.has(id)
                && !(u.blockedUsers || []).some(b => String(b) === me);
        });

        const allStoryIds = visible.flatMap(g => g.storyIds);
        const seen = allStoryIds.length
            ? await StoryView.find({ viewer: req.user._id, story: { $in: allStoryIds } }).select('story').lean()
            : [];
        const seenSet = new Set(seen.map(v => String(v.story)));

        const ranked = visible.map(g => {
            const u = ownerById.get(String(g._id));
            const ageHours = (now - new Date(g.latest).getTime()) / 3600000;
            const hidden = !!(u.hidden?.isHidden && (!u.hidden.hiddenUntil || new Date(u.hidden.hiddenUntil) > new Date()));
            const score =
                2.0 * Math.log1p((g.reactions || 0) * 4 + (g.views || 0))
                + (isPremiumActive(u) ? 1.5 : 0)
                + (u.verification?.isVerified ? 0.5 : 0)
                + 1.5 * Math.exp(-ageHours / 8)
                + Math.random() * 1.5
                - 2.5 * Math.min(3, g.reports || 0)
                - (hidden ? 4 : 0);
            return {
                u,
                count: g.storyIds.length,
                hasUnseen: g.storyIds.some(id => !seenSet.has(String(id))),
                close: g.close === 1,
                score
            };
        })
            .sort((a, b) => (b.hasUnseen - a.hasUnseen) || (b.score - a.score))
            .slice(0, limit);

        res.json({
            success: true,
            data: {
                owners: ranked.map(r => ({
                    _id: r.u._id,
                    name: r.u.name,
                    profileImage: getFullUrl(r.u.profileImage),
                    isPremium: isPremiumActive(r.u),
                    isVerified: !!r.u.verification?.isVerified,
                    count: r.count,
                    hasUnseen: r.hasUnseen,
                    ...(r.close ? { close: true } : {})
                }))
            }
        });
    } catch (error) {
        console.error('خطأ في خلاصة القصص:', error);
        res.status(500).json({ success: false, message: 'فشل جلب القصص' });
    }
});

// @route   POST /api/mobile/stories/status
// @desc    حالة القصص لعدة مستخدمين دفعة واحدة (شريط الأصدقاء، قائمة المحادثات، الاكتشاف)
//          body: { userIds: [...] } ← { statuses: { <userId>: { count, hasUnseen } } } — من لا قصة له لا يظهر
// @access  Private
router.post('/stories/status', protect, async (req, res) => {
    try {
        const raw = Array.isArray(req.body?.userIds) ? req.body.userIds : [];
        const me = String(req.user._id);
        const ids = [...new Set(raw.map(String))]
            .filter(id => mongoose.isValidObjectId(id) && id !== me)
            .slice(0, STATUS_MAX_USERS);
        if (!ids.length) return res.json({ success: true, data: { statuses: {} } });

        const objectIds = ids.map(id => new mongoose.Types.ObjectId(id));
        const grouped = await Story.aggregate([
            { $match: visibleFilter({ user: { $in: objectIds }, ...(await audienceClause(req.user._id)) }) },
            { $group: { _id: '$user', storyIds: { $push: '$_id' }, close: { $max: { $cond: [{ $eq: ['$audience', 'close'] }, 1, 0] } } } }
        ]);
        if (!grouped.length) return res.json({ success: true, data: { statuses: {} } });

        const ownerIds = grouped.map(g => g._id);
        const myBlocked = new Set((req.user.blockedUsers || []).map(String));
        const myMuted = new Set((req.user.storyMutedUsers || []).map(String));
        const owners = await User.find({ _id: { $in: ownerIds } })
            .select('isActive bannedWords suspension blockedUsers').lean();
        const allowed = new Set(owners
            .filter(u => !isUserFullyBanned(u))
            .filter(u => !myBlocked.has(String(u._id)))
            .filter(u => !myMuted.has(String(u._id)))
            .filter(u => !(u.blockedUsers || []).some(b => String(b) === me))
            .map(u => String(u._id)));

        const visible = grouped.filter(g => allowed.has(String(g._id)));
        const allStoryIds = visible.flatMap(g => g.storyIds);
        const seen = allStoryIds.length
            ? await StoryView.find({ viewer: req.user._id, story: { $in: allStoryIds } }).select('story').lean()
            : [];
        const seenSet = new Set(seen.map(v => String(v.story)));

        const statuses = {};
        for (const g of visible) {
            statuses[String(g._id)] = {
                count: g.storyIds.length,
                hasUnseen: g.storyIds.some(id => !seenSet.has(String(id))),
                // 💚 فيها قصة «للمقرّبين» ← حلقة خضراء
                ...(g.close === 1 ? { close: true } : {})
            };
        }
        res.json({ success: true, data: { statuses } });
    } catch (error) {
        console.error('خطأ في حالة القصص:', error);
        res.status(500).json({ success: false, message: 'فشل جلب حالة القصص' });
    }
});

// @route   GET /api/mobile/stories/chains/:chainId
// @desc    🔗 «أضف قصتك»: العبارة والعدد ومن شارك بقصص نشطة أراها (الجمهور والحظر والمكتومون كالخلاصة)
// @access  Private
router.get('/stories/chains/:chainId', protect, async (req, res) => {
    try {
        const { chainId } = req.params;
        if (!mongoose.isValidObjectId(chainId)) return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        const chain = await StoryChain.findById(chainId).lean();
        if (!chain) return res.status(404).json({ success: false, message: 'انتهت هذه السلسلة', code: 'STORY_CHAIN_GONE' });

        const me = String(req.user._id);
        const rows = await Story.find(visibleFilter({ 'chain.id': chain._id, ...(await audienceClause(req.user._id)) }))
            .sort({ createdAt: -1 }).limit(200).select('user createdAt').lean();
        const ownerIds = [...new Set(rows.map(r => String(r.user)))];
        const owners = ownerIds.length ? await User.find({ _id: { $in: ownerIds } })
            .select('name profileImage isActive bannedWords suspension blockedUsers').lean() : [];
        const myBlocked = new Set((req.user.blockedUsers || []).map(String));
        const ok = new Map(owners
            .filter(u => u.isActive !== false && !isUserFullyBanned(u) && !myBlocked.has(String(u._id))
                && !(u.blockedUsers || []).some(b => String(b) === me))
            .map(u => [String(u._id), u]));
        const seenOwners = new Set();
        const participants = [];
        for (const r of rows) {
            const id = String(r.user);
            if (!ok.has(id) || seenOwners.has(id)) continue;
            seenOwners.add(id);
            const u = ok.get(id);
            participants.push({ storyId: r._id, user: { _id: u._id, name: u.name, profileImage: getFullUrl(u.profileImage) } });
            if (participants.length >= 50) break;
        }
        res.json({ success: true, data: { id: chain._id, prompt: chain.prompt, count: chain.count || 1, participants } });
    } catch (error) {
        console.error('خطأ في سلسلة القصة:', error);
        res.status(500).json({ success: false, message: 'فشل جلب السلسلة' });
    }
});

// 💚 «المقرّبون» — قائمة صاحب القصص من أصدقائه (قصص audience: 'close')
const closeFriendsView = async (userId) => {
    const me = await User.findById(userId).select('closeFriends').lean();
    const ids = me?.closeFriends || [];
    if (!ids.length) return [];
    // من لم يعد صديقاً أو صار غير نشط لا يُعرض (ولا يرى القصص — canSeeAudience يشترط الصداقة)
    const friends = new Set((await friendIdsOf(userId)).map(String));
    const users = await User.find({ _id: { $in: ids.filter(id => friends.has(String(id))) }, isActive: { $ne: false } })
        .select('name profileImage').lean();
    return users.map(u => ({ _id: u._id, name: u.name, profileImage: getFullUrl(u.profileImage) }));
};

// @route   GET /api/mobile/stories/close-friends
// @access  Private
router.get('/stories/close-friends', protect, async (req, res) => {
    try {
        res.json({ success: true, data: { users: await closeFriendsView(req.user._id), max: CLOSE_FRIENDS_MAX } });
    } catch (error) {
        console.error('خطأ في جلب المقرّبين:', error);
        res.status(500).json({ success: false, message: 'فشل جلب القائمة' });
    }
});

// @route   PUT /api/mobile/stories/close-friends  { userIds: [...] } — تستبدل القائمة؛ الأصدقاء المقبولون وحدهم
// @access  Private
router.put('/stories/close-friends', protect, async (req, res) => {
    try {
        const raw = Array.isArray(req.body?.userIds) ? req.body.userIds : null;
        if (!raw) return res.status(400).json({ success: false, message: 'قائمة غير صالحة', code: 'CLOSE_FRIENDS_INVALID' });
        const wanted = [...new Set(raw.map(String))].filter(id => mongoose.isValidObjectId(id) && id !== String(req.user._id));
        if (wanted.length > CLOSE_FRIENDS_MAX) {
            return res.status(400).json({ success: false, message: `حتى ${CLOSE_FRIENDS_MAX} شخصاً`, code: 'CLOSE_FRIENDS_LIMIT' });
        }
        const friends = new Set((await friendIdsOf(req.user._id)).map(String));
        const ids = wanted.filter(id => friends.has(id)).map(id => new mongoose.Types.ObjectId(id));
        await User.updateOne({ _id: req.user._id }, ids.length ? { $set: { closeFriends: ids } } : { $unset: { closeFriends: 1 } });
        res.json({ success: true, data: { users: await closeFriendsView(req.user._id), max: CLOSE_FRIENDS_MAX } });
    } catch (error) {
        console.error('خطأ في حفظ المقرّبين:', error);
        res.status(500).json({ success: false, message: 'فشل حفظ القائمة' });
    }
});

// @route   POST /api/mobile/stories/:storyId/view
// @desc    تسجيل مشاهدة (مرة لكل مشاهد) — التخفي/المشرف مخفيّة ولا تُعدّ
// @access  Private
router.post('/stories/:storyId/view', protect, async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!mongoose.isValidObjectId(storyId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        const story = await Story.findOne(visibleFilter({ _id: storyId })).select('user kind imageUrl audience').lean();
        if (!story || !(await canSeeAudience(story, req.user._id))) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
        }
        const ownerId = String(story.user);
        if (ownerId === String(req.user._id)) {
            return res.json({ success: true, data: { recorded: false } });
        }
        const block = await getBlockState(req.user._id, ownerId);
        if (block.blocked) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
        }

        const isHidden = !!req.user.stealthMode || req.user.role === 'admin';
        const result = await StoryView.updateOne(
            { story: story._id, viewer: req.user._id },
            { $setOnInsert: { owner: story.user, isHidden, viewedAt: new Date() } },
            { upsert: true }
        );
        const isNew = result.upsertedCount > 0;

        if (isNew && !isHidden) {
            const updated = await Story.findOneAndUpdate(
                { _id: story._id },
                { $inc: { viewCount: 1 } },
                { returnDocument: 'after', projection: { viewCount: 1 } }
            ).lean();
            if (global.io && updated) {
                global.io.to(`user:${ownerId}`).emit('story:viewed', { storyId: String(story._id), viewCount: updated.viewCount });
            }
        }
        res.json({ success: true, data: { recorded: isNew && !isHidden } });
    } catch (error) {
        console.error('خطأ في تسجيل مشاهدة القصة:', error);
        res.status(500).json({ success: false, message: 'فشل تسجيل المشاهدة' });
    }
});

// @route   POST /api/mobile/stories/:storyId/screenshot
// @desc    المشاهد التقط لقطة شاشة لقصة — تُعدّ مرة لكل مشاهد، وصاحبها يُبلَّغ لحظياً (story:screenshot)
//          التخفي/المشرف لا يُعدّ (مثل المشاهدة). يتطلّب مشاهدة مسجّلة (التطبيق يسجّلها عند الفتح).
// @access  Private
router.post('/stories/:storyId/screenshot', protect, async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!mongoose.isValidObjectId(storyId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        const story = await Story.findOne(visibleFilter({ _id: storyId })).select('user kind imageUrl audience').lean();
        if (!story || !(await canSeeAudience(story, req.user._id))) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
        }
        const ownerId = String(story.user);
        if (ownerId === String(req.user._id)) {
            return res.json({ success: true, data: { recorded: false } });
        }
        const block = await getBlockState(req.user._id, ownerId);
        if (block.blocked) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
        }

        // screenshotAt: null في الشرط = مرة واحدة لكل مشاهد حتى مع طلبات متزامنة
        const result = await StoryView.updateOne(
            { story: story._id, viewer: req.user._id, screenshotAt: null },
            { $set: { screenshotAt: new Date() } }
        );
        const isHidden = !!req.user.stealthMode || req.user.role === 'admin';
        const recorded = result.modifiedCount > 0 && !isHidden;

        if (recorded) {
            const updated = await Story.findOneAndUpdate(
                { _id: story._id },
                { $inc: { screenshotCount: 1 } },
                { returnDocument: 'after', projection: { screenshotCount: 1 } }
            ).lean();
            if (global.io && updated) {
                global.io.to(`user:${ownerId}`).emit('story:screenshot', { storyId: String(story._id), screenshotCount: updated.screenshotCount });
            }
            notifyStoryScreenshot(story, req.user).catch(e => console.error('story-screenshot notify:', e.message));
        }
        res.json({ success: true, data: { recorded } });
    } catch (error) {
        console.error('خطأ في تسجيل لقطة شاشة القصة:', error);
        res.status(500).json({ success: false, message: 'فشل التسجيل' });
    }
});

// @route   POST /api/mobile/stories/:storyId/react
// @desc    تفاعل المشاهد مع قصة: { emoji } من STORY_REACTIONS، أو emoji فارغ/null لإزالته.
//          واحد لكل مشاهد (يُستبدل). يظهر بجانب اسمه في قائمة المشاهدين (لهلا+)، وصاحبها
//          يُبلَّغ لحظياً (story:reaction) وبإشعار عند أول تفاعل فقط (لا إشعار مع كل تبديل).
//          التخفي/المشرف: يُحفظ ولا يُعدّ ولا يُبلَّغ — مثل المشاهدة.
// @access  Private
router.post('/stories/:storyId/react', protect, async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!mongoose.isValidObjectId(storyId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        const raw = req.body?.emoji;
        const emoji = raw ? String(raw) : null;
        if (emoji && !STORY_REACTIONS.includes(emoji)) {
            return res.status(400).json({ success: false, message: 'تفاعل غير مدعوم', code: 'STORY_INVALID' });
        }
        const story = await Story.findOne(visibleFilter({ _id: storyId })).select('user kind imageUrl audience').lean();
        if (!story || !(await canSeeAudience(story, req.user._id))) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
        }
        const ownerId = String(story.user);
        if (ownerId === String(req.user._id)) {
            return res.status(400).json({ success: false, message: 'لا يمكنك التفاعل مع قصتك', code: 'STORY_INVALID' });
        }
        const block = await getBlockState(req.user._id, ownerId);
        if (block.blocked) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
        }

        const isHidden = !!req.user.stealthMode || req.user.role === 'admin';
        // المشاهدة شرط للتفاعل — نُنشئها إن سبق الطلبُ طلبَ المشاهدة (يُرسلان معاً من التطبيق)
        const upsert = await StoryView.updateOne(
            { story: story._id, viewer: req.user._id },
            { $setOnInsert: { owner: story.user, isHidden, viewedAt: new Date() } },
            { upsert: true }
        );
        if (upsert.upsertedCount > 0 && !isHidden) {
            const viewed = await Story.findOneAndUpdate(
                { _id: story._id }, { $inc: { viewCount: 1 } },
                { returnDocument: 'after', projection: { viewCount: 1 } }
            ).lean();
            if (global.io && viewed) {
                global.io.to(`user:${ownerId}`).emit('story:viewed', { storyId: String(story._id), viewCount: viewed.viewCount });
            }
        }

        const before = await StoryView.findOneAndUpdate(
            { story: story._id, viewer: req.user._id },
            { $set: { reaction: emoji, reactedAt: emoji ? new Date() : null } },
            { returnDocument: 'before', projection: { reaction: 1 } }
        ).lean();
        const hadReaction = !!before?.reaction;

        let reactionCount = null;
        if (!isHidden && hadReaction !== !!emoji) {
            const updated = await Story.findOneAndUpdate(
                { _id: story._id }, { $inc: { reactionCount: emoji ? 1 : -1 } },
                { returnDocument: 'after', projection: { reactionCount: 1 } }
            ).lean();
            reactionCount = Math.max(0, updated?.reactionCount || 0);
        }

        if (!isHidden && global.io) {
            global.io.to(`user:${ownerId}`).emit('story:reaction', {
                storyId: String(story._id),
                reactionCount,
                viewerId: String(req.user._id),
                emoji
            });
        }

        // إشعار عند أول تفاعل فقط
        if (!isHidden && emoji && !hadReaction) {
            try {
                const Notification = require('../../models/Notification');
                const pushService = require('../../services/pushNotificationService');
                const name = req.user.name || 'مستخدم';
                const verb = req.user.gender === 'female' ? 'تفاعلت' : 'تفاعل';
                const image = getFullUrl(req.user.profileImage) || '';
                const title = `${emoji} تفاعل مع قصتك`;
                const body = `${name} ${verb} مع قصتك ${emoji}`;
                await Notification.create({
                    title, body,
                    type: 'story_reaction',
                    sender: req.user._id,
                    recipients: 'specific',
                    targetUsers: [ownerId],
                    data: { storyId: String(story._id), senderId: String(req.user._id), senderName: name, senderAvatar: image, emoji },
                    status: 'sent',
                    sentAt: new Date()
                });
                pushService.sendNotificationToUser(ownerId, { title, body }, {
                    type: 'story_reaction',
                    storyId: String(story._id),
                    senderId: String(req.user._id),
                    senderName: name,
                    senderImage: image,
                    storyImage: story.kind === 'text' || !story.imageUrl ? '' : (getFullUrl(story.imageUrl) || '')
                }, false).catch(() => {});
            } catch (notifErr) {
                console.error('story-reaction notify error:', notifErr.message);
            }
        }

        res.json({ success: true, data: { reaction: emoji } });
    } catch (error) {
        console.error('خطأ في تفاعل القصة:', error);
        res.status(500).json({ success: false, message: 'فشل التفاعل' });
    }
});

// @route   POST /api/mobile/stories/mute/:userId    — إخفاء قصص مستخدم (كتم)
// @route   DELETE /api/mobile/stories/mute/:userId  — إظهارها
// @desc    لا حلقة له في القوائم/شريط الأصدقاء (/stories/status). قصصه تبقى من بروفايله ولا يُعلَم بالكتم.
// @access  Private
// @route   POST /api/mobile/stories/:storyId/poll   { option: 0 | 1 }
// @desc    📊 التصويت في استطلاع القصة — مرة لكل مشاهد لا يُغيَّر؛ يُرجع الأعداد بعده
//          (التخفي/المشرف يُعدّ صوته رقماً ولا يظهر اسمه — مثل المشاهدة المخفية)
// @access  Private
router.post('/stories/:storyId/poll', protect, async (req, res) => {
    try {
        const { storyId } = req.params;
        const option = req.body?.option;
        if (!mongoose.isValidObjectId(storyId) || (option !== 0 && option !== 1)) {
            return res.status(400).json({ success: false, message: 'طلب غير صالح' });
        }
        const story = await Story.findOne(visibleFilter({ _id: storyId, 'poll.question': { $exists: true } }))
            .select('user audience poll').lean();
        if (!story || !(await canSeeAudience(story, req.user._id))) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
        }
        const ownerId = String(story.user);
        if (ownerId === String(req.user._id)) {
            return res.status(400).json({ success: false, message: 'لا تصوّت في استطلاعك', code: 'STORY_OWN_POLL' });
        }
        const block = await getBlockState(req.user._id, ownerId);
        if (block.blocked) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
        }

        const isHidden = !!req.user.stealthMode || req.user.role === 'admin';
        // المشاهدة أولاً (التطبيق يسجّلها عند الفتح عادةً) ثم الصوت ذرّياً: pollVote: null شرط
        await StoryView.updateOne(
            { story: story._id, viewer: req.user._id },
            { $setOnInsert: { owner: story.user, isHidden, viewedAt: new Date() } },
            { upsert: true }
        );
        const claimed = await StoryView.updateOne(
            { story: story._id, viewer: req.user._id, pollVote: null },
            { $set: { pollVote: option } }
        );
        let counts = [story.poll.counts?.[0] || 0, story.poll.counts?.[1] || 0];
        let myVote = option;
        if (claimed.modifiedCount > 0) {
            const updated = await Story.findOneAndUpdate(
                { _id: story._id },
                { $inc: { [`poll.counts.${option}`]: 1 } },
                { returnDocument: 'after', projection: { 'poll.counts': 1 } }
            ).lean();
            counts = [updated?.poll?.counts?.[0] || 0, updated?.poll?.counts?.[1] || 0];
            if (global.io) global.io.to(`user:${ownerId}`).emit('story:poll', { storyId: String(story._id), counts });
        } else {
            const mine = await StoryView.findOne({ story: story._id, viewer: req.user._id }).select('pollVote').lean();
            myVote = mine?.pollVote ?? option;
        }
        res.json({ success: true, data: { counts, myVote } });
    } catch (error) {
        console.error('خطأ في التصويت:', error);
        res.status(500).json({ success: false, message: 'فشل التصويت' });
    }
});

/** 🧩 ما يلزم كل تفاعل مع ملصق: القصة ظاهرة له، ليست قصته، ولا حظر — ثم المشاهدة (upsert) */
async function stickerTarget(req, res, field) {
    const { storyId } = req.params;
    if (!mongoose.isValidObjectId(storyId)) { res.status(400).json({ success: false, message: 'طلب غير صالح' }); return null; }
    const story = await Story.findOne(visibleFilter({ _id: storyId, [field]: { $exists: true } }))
        .select(`user audience ${field.split('.')[0]}`).lean();
    const notFound = () => res.status(404).json({ success: false, message: 'القصة غير موجودة أو انتهت', code: 'STORY_NOT_FOUND' });
    if (!story || !(await canSeeAudience(story, req.user._id))) { notFound(); return null; }
    if (String(story.user) === String(req.user._id)) {
        res.status(400).json({ success: false, message: 'هذا ملصق قصتك', code: 'STORY_OWN_STICKER' });
        return null;
    }
    if ((await getBlockState(req.user._id, story.user)).blocked) { notFound(); return null; }
    const isHidden = !!req.user.stealthMode || req.user.role === 'admin';
    await StoryView.updateOne(
        { story: story._id, viewer: req.user._id },
        { $setOnInsert: { owner: story.user, isHidden, viewedAt: new Date() } },
        { upsert: true }
    );
    return story;
}

// @route   POST /api/mobile/stories/:storyId/quiz   { option }
// @desc    🧩 جواب الاختبار — مرة واحدة؛ يُرجع الأعداد والصحيح بعده
router.post('/stories/:storyId/quiz', protect, async (req, res) => {
    try {
        const option = req.body?.option;
        const story = await stickerTarget(req, res, 'quiz.question');
        if (!story) return;
        if (!Number.isInteger(option) || option < 0 || option >= story.quiz.options.length) {
            return res.status(400).json({ success: false, message: 'طلب غير صالح' });
        }
        const claimed = await StoryView.updateOne(
            { story: story._id, viewer: req.user._id, quizAnswer: null },
            { $set: { quizAnswer: option } }
        );
        let quiz = story.quiz;
        let myAnswer = option;
        if (claimed.modifiedCount > 0) {
            const updated = await Story.findOneAndUpdate({ _id: story._id }, { $inc: { [`quiz.counts.${option}`]: 1 } },
                { returnDocument: 'after', projection: { quiz: 1 } }).lean();
            quiz = updated?.quiz || quiz;
            if (global.io) global.io.to(`user:${story.user}`).emit('story:quiz', { storyId: String(story._id), counts: quiz.counts });
        } else {
            myAnswer = (await StoryView.findOne({ story: story._id, viewer: req.user._id }).select('quizAnswer').lean())?.quizAnswer ?? option;
        }
        res.json({ success: true, data: { counts: quiz.options.map((_, i) => quiz.counts?.[i] || 0), correct: quiz.correct, myAnswer } });
    } catch (error) {
        console.error('خطأ في جواب الاختبار:', error);
        res.status(500).json({ success: false, message: 'فشل الإرسال' });
    }
});

// @route   POST /api/mobile/stories/:storyId/slider   { value: 0…1 }
// @desc    🧩 منزلق الإيموجي — مرة واحدة؛ يُرجع المتوسط بعده
router.post('/stories/:storyId/slider', protect, async (req, res) => {
    try {
        const value = req.body?.value;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
            return res.status(400).json({ success: false, message: 'طلب غير صالح' });
        }
        const story = await stickerTarget(req, res, 'slider.question');
        if (!story) return;
        const v = Math.round(value * 1000) / 1000;
        const claimed = await StoryView.updateOne(
            { story: story._id, viewer: req.user._id, sliderValue: null },
            { $set: { sliderValue: v } }
        );
        let slider = story.slider;
        let myValue = v;
        if (claimed.modifiedCount > 0) {
            const updated = await Story.findOneAndUpdate({ _id: story._id }, { $inc: { 'slider.count': 1, 'slider.sum': v } },
                { returnDocument: 'after', projection: { slider: 1 } }).lean();
            slider = updated?.slider || slider;
            if (global.io) global.io.to(`user:${story.user}`).emit('story:slider', { storyId: String(story._id), count: slider.count, average: slider.count ? slider.sum / slider.count : null });
        } else {
            myValue = (await StoryView.findOne({ story: story._id, viewer: req.user._id }).select('sliderValue').lean())?.sliderValue ?? v;
        }
        const average = slider.count > 0 ? Math.round((slider.sum / slider.count) * 1000) / 1000 : null;
        res.json({ success: true, data: { average, count: slider.count || 0, myValue } });
    } catch (error) {
        console.error('خطأ في المنزلق:', error);
        res.status(500).json({ success: false, message: 'فشل الإرسال' });
    }
});

// @route   POST /api/mobile/stories/:storyId/countdown/remind   { on: true|false }
// @desc    ⏰ «ذكّرني» عند انتهاء العدّ — يُخزَّن خارج المشاهدات (تُحذف بانتهاء القصة)
router.post('/stories/:storyId/countdown/remind', protect, async (req, res) => {
    try {
        const on = req.body?.on !== false;
        const story = await stickerTarget(req, res, 'countdown.title');
        if (!story) return;
        if (new Date(story.countdown.endsAt) <= new Date()) {
            return res.status(400).json({ success: false, message: 'انتهى العدّ', code: 'COUNTDOWN_ENDED' });
        }
        const Reminder = require('../../models/StoryCountdownReminder');
        const changed = await StoryView.updateOne(
            { story: story._id, viewer: req.user._id, countdownRemind: !on },
            { $set: { countdownRemind: on } }
        );
        if (on) {
            await Reminder.updateOne(
                { story: story._id, user: req.user._id },
                { $setOnInsert: { owner: story.user, title: story.countdown.title, endsAt: story.countdown.endsAt } },
                { upsert: true }
            );
        } else {
            await Reminder.deleteOne({ story: story._id, user: req.user._id, sentAt: null });
        }
        if (changed.modifiedCount > 0) {
            await Story.updateOne({ _id: story._id }, { $inc: { 'countdown.reminders': on ? 1 : -1 } });
        }
        res.json({ success: true, data: { reminded: on } });
    } catch (error) {
        console.error('خطأ في تذكير العدّ:', error);
        res.status(500).json({ success: false, message: 'فشل الحفظ' });
    }
});

router.post('/stories/mute/:userId', protect, async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId) || String(userId) === String(req.user._id)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        await User.updateOne({ _id: req.user._id }, { $addToSet: { storyMutedUsers: userId } });
        res.json({ success: true, data: { muted: true } });
    } catch (error) {
        console.error('خطأ في إخفاء القصص:', error);
        res.status(500).json({ success: false, message: 'فشل إخفاء القصص' });
    }
});

router.delete('/stories/mute/:userId', protect, async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.isValidObjectId(userId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        await User.updateOne({ _id: req.user._id }, { $pull: { storyMutedUsers: userId } });
        res.json({ success: true, data: { muted: false } });
    } catch (error) {
        console.error('خطأ في إظهار القصص:', error);
        res.status(500).json({ success: false, message: 'فشل إظهار القصص' });
    }
});

// @route   GET /api/mobile/stories/:storyId/viewers
// @desc    من شاهد قصتي — العدد للجميع، الأسماء لمشترك هلا+
// @access  Private (صاحب القصة فقط)
router.get('/stories/:storyId/viewers', protect, async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!mongoose.isValidObjectId(storyId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        const story = await Story.findOne({ _id: storyId, user: req.user._id, status: 'active' }).lean();
        if (!story) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة', code: 'STORY_NOT_FOUND' });
        }

        // ❤️ التفاعلات لكل إيموجي — أعداد بلا أسماء، فهي للجميع مثل عدد المشاهدات
        const reactionTally = await StoryView.aggregate([
            { $match: { story: story._id, isHidden: false, reaction: { $ne: null } } },
            { $group: { _id: '$reaction', count: { $sum: 1 } } },
            { $sort: { count: -1 } }
        ]);
        const reactions = reactionTally.map(r => ({ emoji: r._id, count: r.count }));

        // 🚫 المحظورون بالاتجاهين لا يظهرون — مثل قائمة الزوار
        const blockedMeIds = await User.distinct('_id', { blockedUsers: req.user._id });
        const excluded = [...(req.user.blockedUsers || []), ...blockedMeIds];
        const VIEWER_FIELDS = 'name profileImage country isActive bannedWords suspension verification.isVerified';
        // 👥 «أصدقاؤك» فلتر في قائمة المشاهدين — العلاقة يعرفها صاحب القصة أصلاً
        const friendSet = new Set((await friendIdsOf(req.user._id)).map(String));
        const person = (u) => ({
            _id: u._id,
            name: u.name,
            profileImage: getFullUrl(u.profileImage),
            country: u.country,
            isVerified: u.verification?.isVerified || false,
            isFriend: friendSet.has(String(u._id))
        });

        // 📸 من التقط لقطة شاشة — للجميع لا لهلا+ وحده (قرار المالك ٥ نوفمبر): حماية لصاحب القصة
        const shotViews = await StoryView.find({ story: story._id, isHidden: false, screenshotAt: { $ne: null }, viewer: { $nin: excluded } })
            .sort({ screenshotAt: -1 })
            .limit(200)
            .populate('viewer', VIEWER_FIELDS)
            .lean();
        const screenshotters = shotViews
            .filter(v => v.viewer && !isUserFullyBanned(v.viewer))
            .map(v => ({ viewer: person(v.viewer), viewedAt: v.viewedAt, screenshotAt: v.screenshotAt, reaction: null }));

        if (!isPremiumActive(req.user)) {
            return res.json({
                success: true,
                data: { viewCount: story.viewCount || 0, screenshotCount: story.screenshotCount || 0, reactionCount: story.reactionCount || 0, reactions, screenshotters, viewers: [], isPremiumRequired: true }
            });
        }

        const views = await StoryView.find({ story: story._id, isHidden: false, viewer: { $nin: excluded } })
            .sort({ viewedAt: -1 })
            .limit(500)
            .populate('viewer', 'name profileImage country isActive bannedWords suspension verification.isVerified')
            .lean();

        res.json({
            success: true,
            data: {
                viewCount: story.viewCount || 0,
                screenshotCount: story.screenshotCount || 0,
                reactionCount: story.reactionCount || 0,
                reactions,
                screenshotters,
                viewers: views
                    .filter(v => v.viewer && !isUserFullyBanned(v.viewer))
                    .map(v => ({
                        viewer: person(v.viewer),
                        viewedAt: v.viewedAt,
                        // 📸 التقط لقطة شاشة — اسمه لمشترك هلا+ فقط مثل المشاهدة
                        screenshotAt: v.screenshotAt || null,
                        // ❤️ تفاعل المشاهد — اسمه لهلا+ فقط مثل المشاهدة
                        reaction: v.reaction || null,
                        reactedAt: v.reactedAt || null,
                        // 📊 صوته في الاستطلاع (0/1) — اسمه لهلا+ مثل المشاهدة
                        pollVote: v.pollVote ?? null,
                        quizAnswer: v.quizAnswer ?? null,
                        sliderValue: v.sliderValue ?? null
                    })),
                isPremiumRequired: false
            }
        });
    } catch (error) {
        console.error('خطأ في جلب مشاهدي القصة:', error);
        res.status(500).json({ success: false, message: 'فشل جلب المشاهدين' });
    }
});

// ════════ 📊 إحصاءات قصصي (utils/storyInsights.js) ════════

// @route   GET /api/mobile/stories/insights?days=7|30|90
// @desc    ملخّص الفترة + سلسلة يومية + كل قصة بأرقامها (النشطة حيّة من StoryView، والمنتهية من لقطتها)
// @access  Private
router.get('/stories/insights', protect, async (req, res) => {
    try {
        const days = [7, 30, 90].includes(parseInt(req.query.days, 10)) ? parseInt(req.query.days, 10) : 30;
        const since = new Date(Date.now() - days * 86400000);
        const insights = require('../../utils/storyInsights');
        const rows = await Story.find({ user: req.user._id, createdAt: { $gte: since }, status: { $ne: 'removed' } })
            .sort({ createdAt: -1 }).limit(300).lean();
        const now = new Date();
        const live = rows.filter(r => r.status === 'active' && r.expiresAt > now);
        const liveStats = await insights.summarize(live, req.user._id);
        const empty = () => ({ viewsByHour: Array(insights.HOURS).fill(0), friendViews: 0, reactions: {} });

        const stories = rows.map(r => {
            const isLive = r.status === 'active' && r.expiresAt > now;
            const st = isLive ? (liveStats[String(r._id)] || empty())
                : (r.insights ? { viewsByHour: r.insights.viewsByHour || [], friendViews: r.insights.friendViews || 0, reactions: r.insights.reactions || {} } : null);
            const archived = r.status === 'expired' && r.ownerArchive && !r.archiveRemovedAt && (r.kind === 'text' || r.ownerArchiveFile);
            return {
                _id: r._id,
                kind: r.kind || 'image',
                text: r.kind === 'text' ? r.text : undefined,
                background: r.kind === 'text' ? (r.background || 0) : undefined,
                imageUrl: r.kind === 'text' ? null
                    : isLive ? getFullUrl(r.imageUrl)
                    : archived ? getFullUrl(storyArchive.imagePath(r._id, req.user._id)) : null,
                width: r.width,
                height: r.height,
                createdAt: r.createdAt,
                expiresAt: r.expiresAt,
                audience: r.audience || 'everyone',
                state: isLive ? 'live' : (r.status === 'deleted' ? 'deleted' : (archived ? 'archived' : 'ended')),
                views: r.viewCount || 0,
                reactions: r.reactionCount || 0,
                screenshots: r.screenshotCount || 0,
                replies: r.replyCount || 0,
                askAnswers: r.askAnswerCount || 0,
                poll: r.poll?.question ? { question: r.poll.question, options: r.poll.options, counts: r.poll.counts || [0, 0] } : undefined,
                hasAsk: !!r.askBox?.prompt,
                friendViews: st ? st.friendViews : null,
                viewsByHour: st ? st.viewsByHour : null,
                reactionsByEmoji: st ? Object.entries(st.reactions instanceof Map ? Object.fromEntries(st.reactions) : st.reactions)
                    .map(([emoji, count]) => ({ emoji, count })).sort((a, b) => b.count - a.count) : []
            };
        });

        // السلسلة اليومية بأيام الفترة كلها (يوم UTC) — المشاهدات منسوبة ليوم نشر القصة
        const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
        const daily = new Map();
        for (let i = days - 1; i >= 0; i--) daily.set(dayKey(Date.now() - i * 86400000), { date: dayKey(Date.now() - i * 86400000), stories: 0, views: 0, reactions: 0 });
        stories.forEach(s => {
            const d = daily.get(dayKey(s.createdAt));
            if (d) { d.stories += 1; d.views += s.views; d.reactions += s.reactions; }
        });

        const sum = (k) => stories.reduce((a, s) => a + (s[k] || 0), 0);
        const emojiTotals = {};
        stories.forEach(s => s.reactionsByEmoji.forEach(r => { emojiTotals[r.emoji] = (emojiTotals[r.emoji] || 0) + r.count; }));
        const known = stories.filter(s => s.friendViews != null);
        const best = stories.reduce((b, s) => (!b || s.views > b.views ? s : b), null);

        res.json({
            success: true,
            data: {
                days,
                summary: {
                    stories: stories.length,
                    live: stories.filter(s => s.state === 'live').length,
                    views: sum('views'),
                    reactions: sum('reactions'),
                    screenshots: sum('screenshots'),
                    replies: sum('replies'),
                    votes: stories.reduce((a, s) => a + (s.poll ? s.poll.counts.reduce((x, y) => x + y, 0) : 0), 0),
                    avgViews: stories.length ? Math.round(sum('views') / stories.length) : 0,
                    friendShare: known.length && known.reduce((a, s) => a + s.views, 0)
                        ? Math.round(100 * known.reduce((a, s) => a + s.friendViews, 0) / known.reduce((a, s) => a + s.views, 0)) : null,
                    bestStoryId: best && best.views > 0 ? best._id : null
                },
                daily: [...daily.values()],
                topReactions: Object.entries(emojiTotals).map(([emoji, count]) => ({ emoji, count })).sort((a, b) => b.count - a.count),
                stories
            }
        });
    } catch (error) {
        console.error('خطأ في إحصاءات القصص:', error);
        res.status(500).json({ success: false, message: 'فشل جلب الإحصاءات' });
    }
});

// ════════ 🗂️ أرشيف قصصي (utils/storyArchive.js) ════════

const archiveFilter = (userId, extra = {}) => ({
    user: userId, status: 'expired', ownerArchive: true, archiveRemovedAt: null,
    $or: [{ kind: 'text' }, { ownerArchiveFile: { $ne: null } }],
    ...extra
});

const serializeArchived = (story, userId) => ({
    ...serialize(story, { owner: true }),
    imageUrl: story.kind === 'text' ? null : getFullUrl(storyArchive.imagePath(story._id, userId)),
    archivedAt: story.endedAt || story.expiresAt,
    // المحجوبة بالبلاغات لا تُعاد للنشر — كانت ستتجاوز الحجب
    canRepost: !story.heldAt
});

// @route   GET /api/mobile/stories/archive?before=<ISO expiresAt>&limit=30
// @desc    أرشيف قصصي المنتهية — الأحدث أولاً
// @access  Private
router.get('/stories/archive', protect, async (req, res) => {
    try {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 60);
        const before = req.query.before ? new Date(req.query.before) : null;
        const extra = before && !isNaN(before) ? { expiresAt: { $lt: before } } : {};
        const rows = await Story.find(archiveFilter(req.user._id, extra))
            .sort({ expiresAt: -1 })
            .limit(limit + 1)
            .lean();
        const page = rows.slice(0, limit);
        const total = before ? undefined : await Story.countDocuments(archiveFilter(req.user._id));
        res.json({
            success: true,
            data: {
                stories: page.map(st => serializeArchived(st, req.user._id)),
                hasMore: rows.length > limit,
                nextBefore: rows.length > limit ? page[page.length - 1].expiresAt : null,
                total
            }
        });
    } catch (error) {
        console.error('خطأ في جلب أرشيف القصص:', error);
        res.status(500).json({ success: false, message: 'فشل جلب الأرشيف' });
    }
});

// @route   GET /api/mobile/stories/archive/:storyId/image?u=&e=&t=
// @desc    صورة قصة مؤرشفة — رابط موقَّع لصاحبها (بلا توكن: محمّل الصور لا يرسله)
// @access  توقيع HMAC
router.get('/stories/archive/:storyId/image', async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!mongoose.isValidObjectId(storyId) || !storyArchive.verify(storyId, req.query)) {
            return res.status(403).end();
        }
        const story = await Story.findOne(archiveFilter(req.query.u, { _id: storyId })).select('ownerArchiveFile').lean();
        const file = storyArchive.filePath(story?.ownerArchiveFile);
        if (!file || !fs.existsSync(file)) return res.status(404).end();
        res.set('Cache-Control', 'private, max-age=21600');
        res.sendFile(file);
    } catch (error) {
        res.status(500).end();
    }
});

async function removeFromArchive(userId, ids) {
    const rows = await Story.find(archiveFilter(userId, { _id: { $in: ids } })).select('ownerArchiveFile').lean();
    rows.forEach(r => storyArchive.removeFile(r.ownerArchiveFile));
    if (rows.length) {
        await Story.updateMany({ _id: { $in: rows.map(r => r._id) } }, { $set: { archiveRemovedAt: new Date(), ownerArchiveFile: null } });
        await storyArchive.pullFromHighlights(rows.map(r => r._id));
    }
    return rows.map(r => String(r._id));
}

// @route   POST /api/mobile/stories/archive/delete { ids } أو { all: true }
// @desc    حذف من أرشيفي نهائياً
// @access  Private
router.post('/stories/archive/delete', protect, async (req, res) => {
    try {
        let ids;
        if (req.body?.all === true) {
            ids = await Story.distinct('_id', archiveFilter(req.user._id));
        } else {
            const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
            ids = [...new Set(raw.map(String))].filter(id => mongoose.isValidObjectId(id)).slice(0, 100);
        }
        if (!ids.length && req.body?.all !== true) {
            return res.status(400).json({ success: false, message: 'لا قصص محددة' });
        }
        const deleted = await removeFromArchive(req.user._id, ids);
        res.json({ success: true, message: `حُذفت ${deleted.length} من الأرشيف`, data: { deleted } });
    } catch (error) {
        console.error('خطأ في حذف من الأرشيف:', error);
        res.status(500).json({ success: false, message: 'فشل الحذف من الأرشيف' });
    }
});

// @route   POST /api/mobile/stories/archive/:storyId/repost { audience?, archive? }
// @desc    إعادة نشر قصة من الأرشيف قصةً جديدة 24 ساعة (الاستطلاع يبدأ من الصفر)
// @access  Private
router.post('/stories/archive/:storyId/repost', protect, async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!mongoose.isValidObjectId(storyId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        const old = await Story.findOne(archiveFilter(req.user._id, { _id: storyId })).lean();
        if (!old) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة', code: 'STORY_NOT_FOUND' });
        }
        if (old.heldAt) {
            return res.status(403).json({ success: false, message: 'لا يمكن إعادة نشر قصة حُجبت بالبلاغات', code: 'STORY_FORBIDDEN' });
        }
        const gate = await publishGate(req);
        if (gate) return res.status(gate.status).json(gate.body);

        let imageUrl = null;
        if (old.kind !== 'text') {
            const src = storyArchive.filePath(old.ownerArchiveFile);
            if (!src || !fs.existsSync(src)) {
                return res.status(404).json({ success: false, message: 'صورة القصة غير متاحة', code: 'STORY_NOT_FOUND' });
            }
            const fileName = `story-${Date.now()}-${crypto.randomBytes(12).toString('hex')}.jpg`;
            fs.copyFileSync(src, path.join(STORY_DIR, fileName));
            imageUrl = `/uploads/ephemeral/${fileName}`;
        }
        const story = await Story.create({
            user: req.user._id,
            kind: old.kind || 'image',
            imageUrl,
            text: old.text || null,
            background: old.background || 0,
            ...(old.locationTag?.place ? { locationTag: old.locationTag } : {}),
            ...(old.poll?.question ? { poll: { ...old.poll, counts: [0, 0] } } : {}),
            ...(old.askBox?.prompt ? { askBox: old.askBox } : {}),
            ...storyStickers.resetForRepost(old),
            audience: req.body?.audience ? parseAudience(req.body.audience) : (old.audience || 'everyone'),
            ownerArchive: req.body?.archive === undefined ? true : wantsArchive(req.body),
            width: old.width,
            height: old.height,
            expiresAt: new Date(Date.now() + STORY_TTL_MS)
        });
        notifyFriendsOfStory(story, req.user).catch(e => console.error('friend-story notify:', e.message));
        const active = await Story.countDocuments(activeFilter({ user: req.user._id }));
        res.status(201).json({ success: true, data: { story: serialize(story, { owner: true }), active, max: maxStoriesFor(req.user), freeMax: STORY_MAX_ACTIVE.free, premiumMax: STORY_MAX_ACTIVE.premium } });
    } catch (error) {
        console.error('خطأ في إعادة نشر قصة:', error);
        res.status(500).json({ success: false, message: 'فشل إعادة النشر' });
    }
});

// @route   POST /api/mobile/stories/:storyId/archive-now
// @desc    🗂️ إنهاء قصتي الآن مع حفظها في أرشيفي (تختفي عن الآخرين وتبقى لي) — حتى لو كان الأرشيف مطفأً
// @access  Private (صاحب القصة)
router.post('/stories/:storyId/archive-now', protect, async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!mongoose.isValidObjectId(storyId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        const story = await Story.findOne({ _id: storyId, user: req.user._id, status: 'active' });
        if (!story) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة', code: 'STORY_NOT_FOUND' });
        }
        story.ownerArchive = true;   // endStory يحفظ نسخة الصاحب لما انتهى بـ expired وownerArchive
        await require('../../utils/storySweeper').endStory(story, 'expired');
        res.json({ success: true, message: 'نُقلت القصة إلى أرشيفك' });
    } catch (error) {
        console.error('خطأ في أرشفة القصة:', error);
        res.status(500).json({ success: false, message: 'فشلت أرشفة القصة' });
    }
});

// @route   POST /api/mobile/stories/delete-batch { ids: [storyId] }
// @desc    حذف عدة قصص لي دفعة واحدة — نفس منطق الحذف المفرد (المُبلَّغ عنها تُؤرشف)
// @access  Private (صاحب القصص)
router.post('/stories/delete-batch', protect, async (req, res) => {
    try {
        const raw = Array.isArray(req.body?.ids) ? req.body.ids : [];
        const ids = [...new Set(raw.map(String))].filter(id => mongoose.isValidObjectId(id)).slice(0, 20);
        if (!ids.length) {
            return res.status(400).json({ success: false, message: 'لا قصص محددة' });
        }
        const stories = await Story.find({ _id: { $in: ids }, user: req.user._id, status: 'active' });
        const { endStory } = require('../../utils/storySweeper');
        const deleted = [];
        for (const story of stories) {
            try {
                await endStory(story, 'deleted');
                deleted.push(String(story._id));
            } catch (e) {
                console.error('⚠️ حذف قصة ضمن دفعة فشل:', String(story._id), e.message);
            }
        }
        res.json({ success: true, message: `تم حذف ${deleted.length} قصة`, data: { deleted } });
    } catch (error) {
        console.error('خطأ في حذف القصص:', error);
        res.status(500).json({ success: false, message: 'فشل حذف القصص' });
    }
});

// @route   DELETE /api/mobile/stories/:storyId
// @desc    حذف قصتي — المُبلَّغ عنها تُؤرشف (دليل للمشرف) بدل الحذف
// @access  Private (صاحب القصة)
router.delete('/stories/:storyId', protect, async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!mongoose.isValidObjectId(storyId)) {
            return res.status(400).json({ success: false, message: 'معرّف غير صالح' });
        }
        const story = await Story.findOne({ _id: storyId, user: req.user._id, status: 'active' });
        if (!story) {
            return res.status(404).json({ success: false, message: 'القصة غير موجودة', code: 'STORY_NOT_FOUND' });
        }
        await require('../../utils/storySweeper').endStory(story, 'deleted');
        res.json({ success: true, message: 'تم حذف القصة' });
    } catch (error) {
        console.error('خطأ في حذف القصة:', error);
        res.status(500).json({ success: false, message: 'فشل حذف القصة' });
    }
});

module.exports = router;
