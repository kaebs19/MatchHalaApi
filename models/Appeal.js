// HalaChat Dashboard - Appeal Model
// نموذج الاستئناف في قاعدة البيانات

const mongoose = require('mongoose');

const appealSchema = new mongoose.Schema({
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: [true, 'المستخدم مطلوب'],
        index: true
    },
    reason: {
        type: String,
        required: [true, 'سبب الاستئناف مطلوب'],
        maxlength: [1000, 'سبب الاستئناف يجب ألا يتجاوز 1000 حرف'],
        trim: true
    },
    status: {
        type: String,
        enum: ['pending', 'forwarded', 'under_review', 'approved', 'rejected'],
        default: 'pending'
    },
    statusHistory: [{
        status: {
            type: String,
            enum: ['pending', 'forwarded', 'under_review', 'approved', 'rejected'],
            required: true
        },
        note: {
            type: String,
            default: ''
        },
        changedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User'
        },
        changedAt: {
            type: Date,
            default: Date.now
        }
    }],
    adminNote: {
        type: String,
        default: ''
    },
    // ✅ email خارجي لمن قدّم استئناف عام (جهاز محظور، لا login)
    publicEmail: {
        type: String,
        trim: true,
        lowercase: true,
        default: null
    },
    // ✅ هل الاستئناف قُدّم عبر المسار العام (بدون auth)
    isPublicAppeal: {
        type: Boolean,
        default: false
    },
    // ✅ نوع الاستئناف — لتمييز استئناف التعليق عن إخفاء الحساب
    appealType: {
        type: String,
        enum: ['suspension', 'hide', 'device_ban', 'other'],
        default: 'suspension'
    },
    // ✅ رسائل الاستئناف — محادثة ثنائية بين المستخدم والإدارة
    messages: [{
        sender: {
            type: String,
            enum: ['user', 'admin'],
            required: true
        },
        authorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User'
        },
        content: {
            type: String,
            // ✅ المحتوى اختياري إذا كانت الرسالة صورة فقط
            required: function () { return !this.image; },
            maxlength: 2000,
            trim: true,
            default: ''
        },
        // ✅ صورة يرفقها المشرف في طلب المراجعة (URL نسبي على السيرفر)
        image: { type: String, default: null },
        readByUser: { type: Boolean, default: false },
        readByAdmin: { type: Boolean, default: false },
        createdAt: { type: Date, default: Date.now }
    }],
    // ✅ مؤشرات سريعة للعدّ بدون حساب
    unreadForUser: { type: Number, default: 0 },
    unreadForAdmin: { type: Number, default: 0 },
    actionType: {
        type: String,
        enum: ['suspension', 'ban', 'device_ban', 'restriction', 'warning', 'hide'],
        required: [true, 'نوع الإجراء المستأنف مطلوب']
    },
    suspensionLevel: {
        type: Number,
        min: 1,
        max: 5
    },
    resolvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    },
    resolvedAt: {
        type: Date
    },
    // ✅ إغلاق تلقائي: تنتهي مدة العقوبة المستأنفة → يختفي الاستئناف من لوحة الأدمن
    autoClosed: {
        type: Boolean,
        default: false
    },
    autoClosedAt: {
        type: Date,
        default: null
    }
}, {
    timestamps: true
});

// Indexes للبحث السريع
appealSchema.index({ status: 1 });
appealSchema.index({ actionType: 1 });
appealSchema.index({ createdAt: -1 });
appealSchema.index({ user: 1, status: 1 });
appealSchema.index({ status: 1, autoClosed: 1 });

const Appeal = mongoose.model('Appeal', appealSchema);

module.exports = Appeal;
