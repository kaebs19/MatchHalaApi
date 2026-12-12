// 🙈 «آخر ظهور» لا يصل للمستخدمين (١٢ ديسمبر ٢٠٢٦، قرار المالك بعد شكاوى الخصوصية)
//
// كل ردّ JSON تحت /api: أي `"lastLogin"` أو `"lastSeen"` أقدم من ساعة يصير null قبل الإرسال.
// خلال الساعة يبقى كما هو — عليه تقوم نقطة «متصل/بعيد» في كل النسخ (القديمة تعدّ < ساعة متصلاً،
// والجديدة بعيداً)، فلا يُكشف منه إلا ما تكشفه النقطة أصلاً. الأقدم = لا نقطة ولا نصّ في كل النسخ.
//
// - مكان واحد بدل ~40 موضعاً في المسارات: يُركَّب قبل المسارات فيلفّ res.json الأصلي،
//   وكاش utils/cache.js يخزّن البيانات الخام ثم يمرّ بهذا عند كل إرسال (لكل طالب حسب دوره).
// - المشرف (role admin، اللوحة) يرى القيم كما هي — الإشراف يحتاجها.
// - الحقول الداخلية (الاكتشاف يرتّب بـ lastLogin في القاعدة) لا تتأثر: هذا على الإخراج وحده.
// - ⚠️ حقل جديد يحمل وقت ظهور مستخدم للآخرين: سمّه lastLogin/lastSeen أو أضفه لـ KEYS.

const KEYS = ['lastLogin', 'lastSeen'];
const WINDOW_MS = 60 * 60 * 1000;
const PATTERN = new RegExp(`"(${KEYS.join('|')})":"(\\d{4}-\\d\\d-\\d\\dT[^"]{5,40})"`, 'g');

function scrub(json, now = Date.now()) {
    if (!json.includes('"last')) return json;
    return json.replace(PATTERN, (whole, key, iso) => {
        const t = Date.parse(iso);
        if (Number.isNaN(t) || now - t <= WINDOW_MS) return whole;
        return `"${key}":null`;
    });
}

function lastSeenPrivacy(req, res, next) {
    const original = res.json.bind(res);
    res.json = function (body) {
        if (body == null || typeof body !== 'object' || req.user?.role === 'admin') return original(body);
        let text;
        try { text = JSON.stringify(body); } catch { return original(body); }
        if (!this.get('Content-Type')) this.set('Content-Type', 'application/json; charset=utf-8');
        return this.send(scrub(text));
    };
    next();
}

module.exports = { lastSeenPrivacy, scrub, WINDOW_MS };
