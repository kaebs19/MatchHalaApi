// ⏸ «تعليق للمراجعة» بدل الرفض (٢٨ نوفمبر ٢٠٢٦، قرار المالك — ~90% من اشتباه النموذج صور عادية):
// • القصة: نُشرت محجوبة (heldReason: nudity). «خطأ في الكشف» ← تظهر، «عُري فعلاً» ← تُحذف (removed).
// • صورة الملف/المعرض: رُفضت بـ «قيد المراجعة» ونسختها محفوظة. «خطأ في الكشف» ← توضع في الملف تلقائياً (مرة) + إشعار.
//   لا تُوضع إن كان صاحبها ممنوعاً من تغيير الصور أو حسابه غير نشط، أو امتلأ معرضه.

const fs = require('fs');
const os = require('os');
const path = require('path');

// ما رُفض قبل «قيد المراجعة» قيل لصاحبه «اختر صورة أخرى» — لا يوضع في ملفه فجأة
const APPLY_SINCE = new Date('2026-11-28T03:58:00Z');

const notify = (userId, title, body, type) =>
    require('../../services/pushNotificationService').sendNotificationToUser(userId, { title, body }, { type })
        .catch(e => console.error('⚠️ إشعار المراجعة:', e.message));

async function releaseStory(item) {
    if (!item.story) return false;
    const Story = require('../../models/Story');
    const r = await Story.updateOne({ _id: item.story, heldReason: 'nudity', status: 'active' }, { $set: { heldAt: null, heldReason: null } });
    if (r.modifiedCount) notify(item.user, '✅ قصتك ظاهرة الآن', 'راجع فريق هلا قصتك ولم يجد فيها مخالفة — صارت ظاهرة لمتابعيك.', 'story_held');
    return r.modifiedCount > 0;
}

async function removeStory(item) {
    if (!item.story) return false;
    const Story = require('../../models/Story');
    const story = await Story.findOne({ _id: item.story, status: 'active' });
    if (!story) return false;
    await require('../storySweeper').endStory(story, 'removed');
    notify(item.user, '🗑️ حُذفت قصتك', 'حذف فريق هلا إحدى قصصك لمخالفتها سياسة المحتوى.', 'story_removed');
    return true;
}

/** صورة ملف/معرض رُفضت اشتباهاً — توضع في الملف بعد «خطأ في الكشف». يُرجع ملاحظة النتيجة */
async function applyPhoto(item) {
    const BlockedImage = require('../../models/BlockedImage');
    const User = require('../../models/User');
    if (item.appliedAt || item.publishedAfterWarning || !['profile', 'gallery'].includes(item.source)) return null;
    const { blockedFilePath } = require('./index');
    const src = blockedFilePath(item.file);
    const done = async (note, applied) => {
        await BlockedImage.updateOne({ _id: item._id }, { $set: { applyNote: note, ...(applied ? { appliedAt: new Date() } : {}) } });
        return note;
    };
    if (!src || !fs.existsSync(src)) return done('no_file', false);
    const user = await User.findById(item.user);
    if (!user || !user.isActive || user.suspension?.isSuspended) return done('inactive', false);
    const r = user.restrictions || {};
    if (r.photoBlocked && (!r.photoBlockedUntil || r.photoBlockedUntil > new Date())) return done('photo_blocked', false);
    if (new Date(item.createdAt) < APPLY_SINCE) return done('before_review_flow', false);
    // غيّر صورة ملفه بعدها ← لا نستبدل اختياره الأحدث
    if (item.source === 'profile' && user.lastPhotoChange && new Date(user.lastPhotoChange) > new Date(item.createdAt)) return done('changed_since', false);

    const tmp = path.join(os.tmpdir(), `review-${item._id}.jpg`);
    fs.copyFileSync(src, tmp);
    const { processImage } = require('../imageProcessor');
    let processed;
    try {
        processed = await processImage(tmp, { prefix: item.source });
    } finally {
        try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
    }

    if (item.source === 'profile') {
        if (user.profileImage) {
            require('../photoHistory').archivePhoto(user, user.profileImage, { reason: 'user_replaced' });
        }
        user.profileImage = processed.original;
        if (user.photos?.length) user.photos = user.photos.filter(p => p.order !== 0);
        user.lastPhotoChange = new Date();
    } else {
        const gallery = (user.photos || []).filter(p => p.order > 0);
        if (gallery.length >= 5) return done('gallery_full', false);
        const nextOrder = gallery.length ? Math.max(...gallery.map(p => p.order)) + 1 : 1;
        if (!user.photos) user.photos = [];
        user.photos.push({ original: processed.original, medium: processed.medium, thumbnail: processed.thumbnail, order: nextOrder });
    }
    await user.save();
    notify(item.user, '✅ وُوفق على صورتك', item.source === 'profile' ? 'راجع فريق هلا صورتك وأصبحت صورة ملفك الآن.' : 'راجع فريق هلا صورتك وأُضيفت إلى معرضك.', 'photo_action');
    return done('applied', true);
}

/** ⚠️ نُشرت بعد التحذير و«متأكد» ثم أكّد المشرف العُري ← تُزال من الملف/المعرض إن كانت ما زالت فيه */
async function removePublishedPhoto(item) {
    if (!item.publishedAfterWarning || !item.publishedImage) return false;
    const User = require('../../models/User');
    const user = await User.findById(item.user);
    if (!user) return false;
    let removed = false;
    if (item.source === 'profile' && user.profileImage === item.publishedImage) {
        require('../photoHistory').archivePhoto(user, user.profileImage, { reason: 'admin_removed' });
        user.profileImage = null;
        if (user.photos?.length) user.photos = user.photos.filter(p => p.order !== 0);
        removed = true;
    } else if (item.source === 'gallery' && (user.photos || []).some(p => p.original === item.publishedImage)) {
        user.photos = user.photos.filter(p => p.original !== item.publishedImage);
        removed = true;
    }
    if (!removed) return false;
    await user.save();
    notify(item.user, '🗑️ حُذفت صورتك', 'حذف فريق هلا صورة من ملفك لمخالفتها سياسة المحتوى.', 'photo_action');
    return true;
}

/** بعد قرار المشرف */
async function onReviewed(item, status) {
    if (status === 'false_positive') {
        const released = await releaseStory(item);
        const applied = await applyPhoto(item);
        return { released, applied };
    }
    if (status === 'confirmed') {
        if (item.publishedAfterWarning) return { removed: await removePublishedPhoto(item) };
        return { removed: await removeStory(item) };
    }
    return {};
}

module.exports = { onReviewed, releaseStory, removeStory, applyPhoto, removePublishedPhoto };
