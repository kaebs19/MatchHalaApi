// MatchHala - Message Model
// نموذج الرسالة في قاعدة البيانات

const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
    // للمحادثات الخاصة
    conversation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Conversation',
        required: true
    },

    sender: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: [true, 'المرسل مطلوب']
    },
    content: {
        type: String,
        required: [function() { return this.type === 'text'; }, 'محتوى الرسالة مطلوب'],
        trim: true,
        default: ''
    },
    // رابط الوسائط (للصور والفيديو والملفات)
    mediaUrl: {
        type: String,
        default: ''
    },
    type: {
        type: String,
        enum: ['text', 'image', 'file', 'audio', 'video', 'system', 'game'],
        default: 'text'
    },
    status: {
        type: String,
        enum: ['sent', 'delivered', 'read'],
        default: 'sent'
    },
    // تتبع من قرأ الرسالة
    readBy: [{
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        readAt: { type: Date, default: Date.now }
    }],
    // الرد على رسالة
    replyTo: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Message'
    },

    // ↩️ ردّ على قصة — لقطة مرجعية بلا نسخة من الصورة (utils/storyReply.js).
    //    العملاء القدامى يتجاهلونه ويعرضون النصّ وحده.
    storyRef: {
        type: new mongoose.Schema({
            story: { type: mongoose.Schema.Types.ObjectId, ref: 'Story' },
            owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            kind: { type: String, enum: ['image', 'text'] },
            text: { type: String, default: null },
            background: { type: Number, default: null },
            imageUrl: { type: String, default: null },
            expiresAt: { type: Date },
            // 📤 أُرسلت القصة في المحادثة (ليست ردّاً عليها) — owner قد يكون طرفاً ثالثاً
            shared: { type: Boolean, default: undefined }
        }, { _id: false }),
        default: undefined
    },

    // مشاركة موقع مباشر — الفقاعة تعرض الموقع الحيّ بدل نص ثابت.
    // العملاء القدامى يتجاهلون الحقل ويعرضون content كموقع عادي (نقطة البداية).
    liveLocation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'LiveLocation',
        default: null
    },
    // ردود الفعل (Reactions)
    reactions: [{
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        emoji: { type: String, required: true },
        createdAt: { type: Date, default: Date.now }
    }],
    isDeleted: {
        type: Boolean,
        default: false
    },
    deletedAt: {
        type: Date
    },
    deletedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    // ✅ تعديل الرسالة (نصّية فقط، للمرسل، ضمن نافذة زمنية) — ميزة بريميوم
    isEdited: {
        type: Boolean,
        default: false
    },
    editedAt: {
        type: Date,
        default: null
    },
    // ✅ تشفير الرسالة كنجوم (من الأدمن) — النص يتحول لـ ★★★★
    isCensored: {
        type: Boolean,
        default: false
    },
    censoredAt: {
        type: Date,
        default: null
    },
    censoredBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    // ✅ مصدر الصورة (كاميرا أو معرض أو ملصق — الملصق صورة لتراه النسخ القديمة)
    imageSource: {
        type: String,
        enum: ['camera', 'gallery', 'sticker', null],
        default: null
    },
    // ✅ أبعاد الصورة — يحجز التطبيق مساحتها قبل التحميل فلا تقفز المحادثة
    //    عند وصول كل صورة. الرسائل القديمة بلا أبعاد تُعرض بنسبة افتراضية.
    mediaWidth: {
        type: Number,
        default: null
    },
    mediaHeight: {
        type: Number,
        default: null
    },
    // ✅ الوسائط المؤقتة: الصور (تختفي بعد المشاهدة) والفيديو (كل فيديو مؤقت)
    disappearing: {
        enabled: { type: Boolean, default: false },
        duration: { type: Number, default: null },    // مدة العرض بالثواني (5, 10, 30) — للفيديو: طوله
        // للفيديو فقط: once = يختفي بعد أول مشاهدة · 24h = يبقى يوماً من الإرسال
        mode: { type: String, enum: ['once', '24h'], default: undefined },
        expiresAt: { type: Date, default: null },      // وقت انتهاء الصلاحية
        viewedBy: [{
            user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            viewedAt: { type: Date, default: Date.now },
            expired: { type: Boolean, default: false },
            // ↩️ أغلق المشاهدة الأولى والوسيط محجوز لإعادة الفتح
            closedAt: { type: Date, default: null },
            // ↩️ استعمل إعادة الفتح الوحيدة (هلا+) — يراها المرسل
            replayedAt: { type: Date, default: null }
        }],
        // ↩️ أرسله تطبيق يُعلم المرسل بإعادة الفتح — الأقدم أُرسل بوعد المرة الواحدة
        replayable: { type: Boolean },
        // ↩️ حتى متى يبقى الوسيط بعد أول مشاهدة — المدة تُحسب من expiresAt بعد إعادة الفتح
        replayUntil: { type: Date, default: null },
        // ✅ أُبطل الرابط ونُقل الملف لأرشيف الأدمن (لا يُخدَم عبر الويب)
        destroyed: { type: Boolean, default: false },
        destroyedAt: { type: Date, default: null },
        // مسار الأرشيف — للإشراف فقط عبر endpoint خاص بالأدمن
        archivedPath: { type: String, default: null }
    },
    // ✅ إشعارات الأمان
    securityAlerts: [{
        type: { type: String, enum: ['screenshot', 'screen_record', 'photo_saved'] },
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        createdAt: { type: Date, default: Date.now }
    }],
    metadata: {
        fileUrl: String,
        fileName: String,
        fileSize: Number,
        mimeType: String
    },
    // ✅ بيانات الرسالة الصوتية
    audioWaveform: { type: [Number], default: undefined },
    audioDuration: { type: Number, default: null },
    // 🎥 مدة الفيديو بالثواني
    videoDuration: { type: Number, default: null },
    // 🎧 من سمع الرسالة الصوتية — لا يُسجَّل لمن فعّل القراءة الخفية
    listenedBy: [{
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        listenedAt: { type: Date, default: Date.now }
    }],
    // 🎮 ألعاب المحادثة — الحالة العلنية (utils/gameEngine.js) + اختيارات سرّية
    //    لا تصل للعميل قبل الكشف (select:false)
    game: { type: mongoose.Schema.Types.Mixed, default: undefined },
    gameSecret: { type: mongoose.Schema.Types.Mixed, default: undefined, select: false },
    // ✅ Photo Privacy Lock — صورة مقفلة (blurred) حتى يطلب المستلم unlock
    isBlurred: { type: Boolean, default: false },
    blurredUnlockedFor: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

    // ✅ Sensitive Content (Phase 1) — Additive only, backward-compatible
    // إذا الرسالة تحتوي محتوى حساس (مثلاً banned word category=sexual)
    hasFlaggedContent: { type: Boolean, default: false },
    // فئة المحتوى الحساس (sexual فقط حالياً، قابل للتوسيع)
    flaggedCategory: {
        type: String,
        enum: ['sexual', 'violence', 'hate', 'spam', 'other', null],
        default: null
    },
    // النص الأصلي قبل التكتيم — محمي بـ select: false (لا يُرجع افتراضياً)
    // يُرجع فقط عبر endpoint /reveal مع التحقق من الإذن + العمر + setting
    originalContent: { type: String, default: null, select: false },

    // ✅ ترويج خارجي (Snap/Insta/...) — محجوب تلقائياً + مخالفة
    isExternalPromoBlocked: { type: Boolean, default: false },
    externalPromoCategories: { type: [String], default: undefined },

    // ✅ استئناف الحجب
    appealStatus: {
        type: String,
        enum: ['pending', 'approved', 'rejected', null],
        default: null
    },
    appealReason: { type: String, default: null },
    appealedAt: { type: Date, default: null }
}, {
    timestamps: true
});

// Indexes للبحث السريع
messageSchema.index({ conversation: 1, createdAt: -1 });
messageSchema.index({ sender: 1 });
messageSchema.index({ isDeleted: 1 });
// ✅ Compound index للرسائل غير المقروءة (يحل مشكلة N+1 query)
messageSchema.index({ conversation: 1, sender: 1, 'readBy.user': 1 });
// ✅ Index لحساب الصور اليومية (حد 2 صور/يوم)
messageSchema.index({ sender: 1, type: 1, createdAt: -1 });
// ✅ عدّ الصور في لوحة التحكم — جزئي على الصور وحدها (~87 ألفاً من 16 مليون).
//    ⚠️ الاسم والخيارات مطابقة لما أُنشئ يدوياً في الإنتاج.
messageSchema.index(
    { type: 1, isDeleted: 1 },
    { name: 'type_1_isDeleted_1_images', partialFilterExpression: { type: 'image' } }
);
// ✅ تذكير الألعاب (utils/gameReminders.js) — جزئي على رسائل الألعاب وحدها فيبقى صغيراً.
//    بدونه كان الاستعلام COLLSCAN على كل الرسائل (16 مليون، 24–45ث) كل 15 دقيقة.
//    ⚠️ الاسم والخيارات مطابقة لما أُنشئ يدوياً في الإنتاج — لا تغيّرها وإلا تعارض الفهرسان.
messageSchema.index(
    { 'game.status': 1, 'game.updatedAt': 1 },
    { name: 'game.status_1_game.updatedAt_1', partialFilterExpression: { type: 'game' } }
);

// ✅ «مُسلَّمة عند الاتصال» (markPendingMessagesDelivered في server.js) — جزئي على status:'sent' وحدها (~0.75%).
//    بدونه كان كل اتصال سوكت يقرأ كل رسائل محادثات المستخدم من القرص (حتى 21ث؛ 4100ث/يوم، ٢٧ نوفمبر ٢٠٢٦).
//    ⚠️ الاسم والخيارات مطابقة لما أُنشئ يدوياً في الإنتاج.
messageSchema.index(
    { conversation: 1, createdAt: -1 },
    { name: 'conversation_1_createdAt_-1_sent', partialFilterExpression: { status: 'sent' } }
);

// ✅ كنس الفيديو المؤقت (utils/disappearingMedia.js) والحدّ اليومي — جزئي على الفيديو وحده.
//    ⚠️ الاسم والخيارات مطابقة لما أُنشئ يدوياً في الإنتاج.
messageSchema.index(
    { 'disappearing.expiresAt': 1 },
    { name: 'disappearing.expiresAt_1_videos', partialFilterExpression: { type: 'video' } }
);

// دالة للحذف الناعم
messageSchema.methods.softDelete = function() {
    this.isDeleted = true;
    this.deletedAt = new Date();
    return this.save();
};

// دالة للحصول على معرف المحادثة
messageSchema.methods.getChatId = function() {
    return this.conversation;
};

// ✅ Post-save hook: عند إنشاء رسالة جديدة، أعد إظهار المحادثة لمن أخفاها
// (reset chats / delete account / user_delete) — لكن استبعد من أخفاها بسبب block
messageSchema.post('save', async function(doc) {
    try {
        if (!doc.conversation || doc.type === 'system' || doc.isDeleted) return;
        if (!doc.wasNew) return; // فقط للرسائل الجديدة (ليس التحديثات)
        await mongoose.model('Conversation').findByIdAndUpdate(doc.conversation, {
            $pull: { hiddenFor: { reason: { $ne: 'block' } } }
        });
    } catch (e) {
        console.error('[Message post-save] unhide error:', e.message);
    }
});

// تتبع isNew في pre-save (post-save لا يرى isNew بسبب توقيت Mongoose)
messageSchema.pre('save', function() {
    this.wasNew = this.isNew;
});

const Message = mongoose.model('Message', messageSchema);

module.exports = Message;
