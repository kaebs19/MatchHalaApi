// MatchHala - Story Model
// قصص البروفايل: صور فقط، 3 قصص نشطة كحدّ أقصى، كل قصة 24 ساعة.
// الملف في uploads/ephemeral (Nginx: private, no-store — Cloudflare لا يحتفظ بنسخة بعد الانتهاء).
// الكنس الدوري في utils/storySweeper.js يُنهي المنتهية ويحذف ملفها (أو يؤرشفه إن كان مُبلَّغاً عنه).

const mongoose = require('mongoose');

const storySchema = new mongoose.Schema({
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    // image = صورة · text = نصّ على خلفية (يمرّ على فلتر الترويج والكلمات المحظورة)
    kind: { type: String, enum: ['image', 'text'], default: 'image' },
    imageUrl: { type: String, default: null },
    text: { type: String, default: null, maxlength: 250 },
    background: { type: Number, default: 0 },
    // 📍 ملصق المدينة المرسوم في الصورة — موضعه نسبياً (0…1) ليصير قابلاً للضغط في العارض.
    //    اسم المدينة فقط (لا إحداثيات — خصوصية)؛ يمرّ على فلتر الترويج والكلمات المحظورة
    locationTag: {
        type: new mongoose.Schema({
            place: { type: String, maxlength: 60 },
            x: Number, y: Number, size: Number
        }, { _id: false }),
        default: undefined
    },
    // 📊 استطلاع بخيارين — يُرسم في العارض حيّاً (ليس في الصورة)؛ النصوص تمرّ على الفلاتر
    poll: {
        type: new mongoose.Schema({
            question: { type: String, maxlength: 80 },
            options: [{ type: String, maxlength: 25 }],
            counts: { type: [Number], default: [0, 0] },
            x: Number, y: Number, size: Number
        }, { _id: false }),
        default: undefined
    },
    // ❓ «اسألني» — الجواب يصل صاحبها ردّاً على القصة (مسار الرد نفسه وفلاتره)
    askBox: {
        type: new mongoose.Schema({
            prompt: { type: String, maxlength: 80 },
            x: Number, y: Number, size: Number
        }, { _id: false }),
        default: undefined
    },
    // 🧩 ملصقات تفاعلية (utils/storyStickers.js) — مرسومة في الصورة، والعارض يرسمها حيّة فوقها
    quiz: {
        type: new mongoose.Schema({
            question: { type: String, maxlength: 80 },
            options: [{ type: String, maxlength: 25 }],
            correct: Number,
            counts: { type: [Number], default: undefined },
            x: Number, y: Number, size: Number
        }, { _id: false }),
        default: undefined
    },
    slider: {
        type: new mongoose.Schema({
            question: { type: String, maxlength: 80 },
            emoji: { type: String, maxlength: 12 },
            count: { type: Number, default: 0 },
            sum: { type: Number, default: 0 },
            x: Number, y: Number, size: Number
        }, { _id: false }),
        default: undefined
    },
    countdown: {
        type: new mongoose.Schema({
            title: { type: String, maxlength: 40 },
            endsAt: Date,
            reminders: { type: Number, default: 0 },
            x: Number, y: Number, size: Number
        }, { _id: false }),
        default: undefined
    },
    // 🎵 ملصق أغنية (Apple Music، معاينة 30ث تُشغَّل بالضغط فقط) — البيانات من iTunes Lookup (utils/storyChain.js)
    music: {
        type: new mongoose.Schema({
            trackId: String, title: String, artist: String, artwork: String, preview: String, url: String,
            x: Number, y: Number, size: Number
        }, { _id: false }),
        default: undefined
    },
    // 🔗 «أضف قصتك» — السلسلة (models/StoryChain) وعبارتها وموضع الملصق
    chain: {
        type: new mongoose.Schema({
            id: { type: mongoose.Schema.Types.ObjectId, ref: 'StoryChain' },
            prompt: { type: String, maxlength: 60 },
            x: Number, y: Number, size: Number
        }, { _id: false }),
        default: undefined
    },
    // 👥 من يراها: everyone أو friends أو close «المقرّبون» (utils/storyAudience.js)
    audience: { type: String, enum: ['everyone', 'friends', 'close'], default: 'everyone' },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    status: {
        type: String,
        enum: ['active', 'deleted', 'expired', 'removed'], // removed = حذفها المشرف
        default: 'active'
    },
    expiresAt: { type: Date, required: true },
    // المشاهدات الظاهرة فقط (المخفية بوضع التخفي/المشرف لا تُعدّ)
    viewCount: { type: Number, default: 0 },
    // لقطات الشاشة: مرة لكل مشاهد (StoryView.screenshotAt) — الظاهرة فقط، مثل viewCount
    screenshotCount: { type: Number, default: 0 },
    // عدد المشاهدين المتفاعلين (لا عدد التبديلات)
    reactionCount: { type: Number, default: 0 },
    // بلاغات عليها — المُبلَّغ عنها تُؤرشف عند الانتهاء بدل الحذف (دليل للمشرف)
    reportCount: { type: Number, default: 0 },
    // حُجبت تلقائياً عند STORY_HOLD_REPORTS بلاغاً (routes/mobile/reports.js) — لا يراها غير صاحبها حتى
    // يُظهرها المشرف (POST /api/admin/stories/:id/release) أو يحذفها أو تنتهي
    heldAt: { type: Date, default: null },
    // سبب الحجب: reports (3 بلاغات) أو nudity (كشف العُري — قيد المراجعة، utils/nudity/review.js)
    heldReason: { type: String, enum: ['reports', 'nudity', null], default: null },
    archivedPath: { type: String, default: null },
    // 🗂️ أرشيف صاحبها (utils/storyArchive.js): نُشرت بـ archive=1 ← تبقى له بعد الانتهاء حتى يحذفها
    ownerArchive: { type: Boolean, default: false },
    ownerArchiveFile: { type: String, default: null },
    archiveRemovedAt: { type: Date, default: null },
    // 📊 إحصاءات (utils/storyInsights.js): ملخّص المشاهدات يُحفظ قبل حذفها عند الانتهاء، والردود تُعدّ عند الإرسال
    insights: {
        type: new mongoose.Schema({
            viewsByHour: [Number],
            friendViews: Number,
            reactions: { type: Map, of: Number }
        }, { _id: false }),
        default: undefined
    },
    replyCount: { type: Number, default: 0 },
    askAnswerCount: { type: Number, default: 0 },
    endedAt: { type: Date, default: null },
    // ⏳ أُرسل تذكير «تنتهي خلال ساعة» لصاحبها (utils/storyNotifications.js)
    expiryReminded: { type: Boolean, default: false }
}, { timestamps: true });

// القصص النشطة لمستخدم (البروفايل، الحدّ)، والكنس
storySchema.index({ user: 1, status: 1, expiresAt: 1 });
storySchema.index({ status: 1, expiresAt: 1 });
// 🔗 قصص سلسلة «أضف قصتك» (متناثر: قلّة من القصص فيها)
storySchema.index({ 'chain.id': 1, createdAt: -1 }, { sparse: true });

module.exports = mongoose.model('Story', storySchema);
