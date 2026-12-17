// 🖼️ صور «مركز البلاغات» (١٨ ديسمبر، طلب المالك): المستخدم يرفق لقطة دليلاً، والمشرف يردّ بصورة.
//
// ⚠️ خاصة: في private/support-images (خارج /uploads — Nginx يخدمه للعموم وCloudflare يخزّنه 30 يوماً).
//    تُخدم برابط موقَّع HMAC (6 ساعات، ثابت داخل النافذة كي يبقى كاش الجهاز صالحاً) — محمّل صور التطبيق
//    و<img> في اللوحة لا يرسلان التوكن. كأرشيف القصص (utils/storyArchive.js)، والمحدِّد العام يتخطّاه (server.js).
// الصورة تُعاد ترميزاً JPEG ≤1600 بلا EXIF/GPS. حذف الحساب يمحو صوره (cleanupDeletedUser ← purgeUser).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');

const DIR = path.join(__dirname, '..', 'private', 'support-images');
const TOKEN_WINDOW_MS = 6 * 60 * 60 * 1000;
const MAX_EDGE = 1600;
const MAX_BYTES = 8 * 1024 * 1024;
const FILE_RE = /^sup-[0-9]+-[0-9a-f]{24}\.jpg$/;

const secret = () => process.env.JWT_SECRET || 'dev-secret';
const sign = (file, exp) =>
    crypto.createHmac('sha256', secret()).update(`support-image.${file}.${exp}`).digest('hex').slice(0, 32);

/** الرابط الموقَّع (نسبي) — ثابت داخل نافذة 6 ساعات */
function urlFor(file, now = Date.now()) {
    if (!file || !FILE_RE.test(file)) return null;
    const exp = Math.ceil(now / TOKEN_WINDOW_MS) * TOKEN_WINDOW_MS + TOKEN_WINDOW_MS;
    return `/api/support-image/${file}?e=${exp}&t=${sign(file, exp)}`;
}

function verify(file, { e, t } = {}) {
    const exp = Number(e);
    if (!FILE_RE.test(String(file || '')) || typeof t !== 'string' || !Number.isFinite(exp) || exp < Date.now()) return false;
    const expected = sign(file, exp);
    return t.length === expected.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(expected));
}

const filePath = (file) => (FILE_RE.test(String(file || '')) ? path.join(DIR, file) : null);

function removeFile(file) {
    const p = filePath(file);
    if (p) { try { fs.unlinkSync(p); } catch (_) { /* غير موجود */ } }
}

const upload = multer({
    storage: multer.diskStorage({
        destination: (req, f, cb) => cb(null, os.tmpdir()),
        filename: (req, f, cb) => cb(null, `sup-up-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`)
    }),
    limits: { fileSize: MAX_BYTES, files: 1 },
    fileFilter: (req, f, cb) => {
        if (/^image\/(jpeg|jpg|png|heic|heif|webp|gif)$/.test(f.mimetype)) return cb(null, true);
        cb(new Error('فقط الصور مسموحة'));
    }
});

/** وسيط: صورة اختيارية في الحقل image (multipart) — JSON يمرّ كما هو */
function receiveImage(req, res, next) {
    upload.single('image')(req, res, (err) => {
        if (!err) return next();
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ success: false, code: 'SUPPORT_IMAGE_TOO_LARGE', message: 'حجم الصورة كبير جداً' });
        }
        return res.status(400).json({ success: false, code: 'SUPPORT_IMAGE_INVALID', message: err.message || 'ملف الصورة غير صالح' });
    });
}

/**
 * يعيد ترميز الملف المرفوع ويحذف الأصل.
 * @returns {Promise<{ file, width, height } | null>} null = ليس صورة صالحة
 */
async function store(uploadedPath) {
    if (!uploadedPath) return null;
    const sharp = require('sharp');
    fs.mkdirSync(DIR, { recursive: true });
    const file = `sup-${Date.now()}-${crypto.randomBytes(12).toString('hex')}.jpg`;
    const out = path.join(DIR, file);
    try {
        const info = await sharp(uploadedPath)
            .rotate()
            .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 82, mozjpeg: true })
            .toFile(out);
        return { file, width: info.width, height: info.height };
    } catch (_) {
        try { fs.unlinkSync(out); } catch (__) {}
        return null;
    } finally {
        try { fs.unlinkSync(uploadedPath); } catch (_) {}
    }
}

/** GET /api/support-image/:file?e=&t= — بلا توكن، بالتوقيع وحده */
function serve(req, res) {
    const file = req.params.file;
    if (!verify(file, req.query)) return res.status(403).end();
    const p = filePath(file);
    if (!p || !fs.existsSync(p)) return res.status(404).end();
    res.set('Cache-Control', 'private, max-age=21600');
    res.type('jpg');
    fs.createReadStream(p).pipe(res);
}

module.exports = { urlFor, verify, store, serve, receiveImage, removeFile, DIR, FILE_RE };
