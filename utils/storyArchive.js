// 🗂️ أرشيف القصص الخاص بصاحبها (٢٨ نوفمبر ٢٠٢٦، قرار المالك: يبقى حتى يحذفه صاحبه).
// • القصة تدخل الأرشيف فقط إن نُشرت بـ archive=1 (التطبيق الجديد، حسب إعداد المستخدم) —
//   القصص القديمة نُشرت بوعد «تختفي بعد 24 ساعة» فلا تُحفظ.
// • عند الانتهاء (expired وحده — لا حذف صاحبها ولا حذف المشرف) تُنسخ الصورة إلى
//   private/story-archive (خارج /uploads: Nginx يخدم /uploads للعموم و Cloudflare يخزّنه).
// • تُقدَّم لصاحبها وحده برابط موقَّع قصير العمر (HMAC) — CachedAsyncImage لا يرسل التوكن.
// • حذف الحساب يمحو الأرشيف (cleanupDeletedUser).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ARCHIVE_DIR = path.join(__dirname, '..', 'private', 'story-archive');
const EPHEMERAL_DIR = path.join(__dirname, '..', 'uploads', 'ephemeral');
const TOKEN_WINDOW_MS = 6 * 60 * 60 * 1000;

/** إخراج قصص من كل المجموعات المميّزة، وحذف المجموعات التي فرغت */
async function pullFromHighlights(storyIds) {
    if (!storyIds?.length) return;
    const StoryHighlight = require('../models/StoryHighlight');
    await StoryHighlight.updateMany({ stories: { $in: storyIds } }, { $pull: { stories: { $in: storyIds } } });
    await StoryHighlight.deleteMany({ stories: { $size: 0 } });
}

const secret = () => process.env.JWT_SECRET || 'dev-secret';

/** ينسخ صورة القصة للأرشيف قبل أن ينقلها الكنس — يُرجع اسم الملف أو null */
function keepCopy(story) {
    try {
        if (!story?.imageUrl) return null;
        const fileName = path.basename(String(story.imageUrl).split('?')[0]);
        const source = path.join(EPHEMERAL_DIR, fileName);
        if (!fileName || !fs.existsSync(source)) return null;
        fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
        fs.copyFileSync(source, path.join(ARCHIVE_DIR, fileName));
        return fileName;
    } catch (e) {
        console.error('⚠️ نسخ القصة للأرشيف فشل:', e.message);
        return null;
    }
}

const filePath = (fileName) => (fileName ? path.join(ARCHIVE_DIR, path.basename(fileName)) : null);

function removeFile(fileName) {
    const p = filePath(fileName);
    if (!p) return;
    try { fs.unlinkSync(p); } catch (e) { /* غير موجود */ }
}

const sign = (storyId, userId, exp) =>
    crypto.createHmac('sha256', secret()).update(`story-archive.${storyId}.${userId}.${exp}`).digest('hex').slice(0, 32);

/** رابط الصورة الموقَّع — ثابت داخل نافذة 6 ساعات كي يبقى كاش الجهاز صالحاً */
function imagePath(storyId, userId, now = Date.now()) {
    const exp = Math.ceil(now / TOKEN_WINDOW_MS) * TOKEN_WINDOW_MS + TOKEN_WINDOW_MS;
    return `/api/mobile/stories/archive/${storyId}/image?u=${userId}&e=${exp}&t=${sign(storyId, userId, exp)}`;
}

function verify(storyId, { u, e, t } = {}) {
    const exp = Number(e);
    if (!u || !t || !Number.isFinite(exp) || exp < Date.now()) return false;
    const expected = sign(storyId, u, exp);
    return t.length === expected.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(expected));
}

/** حذف الحساب: كل ملفات أرشيفه + تعليمها محذوفة */
async function purgeUser(userId) {
    const Story = require('../models/Story');
    const rows = await Story.find({ user: userId, ownerArchive: true, archiveRemovedAt: null }).select('ownerArchiveFile').lean();
    rows.forEach(r => removeFile(r.ownerArchiveFile));
    if (rows.length) {
        await Story.updateMany({ _id: { $in: rows.map(r => r._id) } }, { $set: { archiveRemovedAt: new Date(), ownerArchiveFile: null } });
    }
    await require('../models/StoryHighlight').deleteMany({ user: userId });
    return rows.length;
}

module.exports = { ARCHIVE_DIR, EPHEMERAL_DIR, pullFromHighlights, keepCopy, filePath, removeFile, imagePath, verify, purgeUser };
