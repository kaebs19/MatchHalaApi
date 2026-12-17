// HalaChat Dashboard - Backend Server
// ملف السيرفر الرئيسي

const express = require('express');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression'); // gzip compression
const rateLimit = require('express-rate-limit');
const mongoSanitize = require('express-mongo-sanitize');
const hpp = require('hpp');
const jwt = require('jsonwebtoken');
require('dotenv').config();
const connectDB = require('./config/database');
const { errorHandler, notFound } = require('./middleware/errorHandler');
const User = require('./models/User');
const Conversation = require('./models/Conversation');
const Message = require('./models/Message');

// الاتصال بقاعدة البيانات
connectDB();

// Helper: تحويل المسار النسبي إلى URL كامل
const getFullUrl = (imgPath) => {
    if (!imgPath) return null;
    if (imgPath.startsWith('http')) return imgPath;
    const baseUrl = process.env.BASE_URL || 'https://matchhala.chathala.com';
    return `${baseUrl}${imgPath}`;
};

// إنشاء التطبيق
const app = express();

// Trust proxy for Nginx reverse proxy (fixes rate-limiter X-Forwarded-For issue)
app.set('trust proxy', 1);

const server = http.createServer(app);

// إعداد Socket.IO
const io = new Server(server, {
    pingInterval: 25000,
    pingTimeout: 20000,
    cors: {
        origin: [
            process.env.FRONTEND_URL || 'http://localhost:3000',
            'https://chathala.com',
            'https://www.chathala.com',
            'https://matchhala.khalafiati.io',
            'https://matchhala.chathala.com'
        ],
        credentials: true
    }
});

// ✅ Redis Adapter — يدعم PM2 cluster mode (أكثر من process)
const { createAdapter } = require("@socket.io/redis-adapter");
const { registerViewingHandlers } = require('./utils/conversationViewing');
const { createClient } = require("redis");
const pubClient = createClient({ url: process.env.REDIS_URL || "redis://127.0.0.1:6379" });
const subClient = pubClient.duplicate();
Promise.all([pubClient.connect(), subClient.connect()]).then(() => {
    io.adapter(createAdapter(pubClient, subClient));
    console.log("✅ Redis Adapter متصل — جاهز لـ Cluster Mode");
}).catch(err => {
    console.error("⚠️ Redis Adapter فشل:", err.message, "— يعمل بدون cluster");
});

// Socket.IO Authentication Middleware
io.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth.token;

        if (!token) {
            return next(new Error('Authentication error: No token provided'));
        }

        // التحقق من Token
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        // جلب بيانات المستخدم
        const user = await User.findById(decoded.id).select('-password');

        if (!user) {
            return next(new Error('Authentication error: User not found'));
        }

        if (!user.isActive) {
            return next(new Error('Authentication error: User is not active'));
        }

        // إضافة بيانات المستخدم إلى socket
        socket.userId = user._id.toString();
        socket.user = user;

        // Log only in development
        if (process.env.NODE_ENV !== 'production') {
            console.log(`✅ مستخدم معتمد: ${user.name}`);
        }
        next();
    } catch (error) {
        console.error('❌ خطأ في التحقق من Socket.IO:', error.message);
        next(new Error('Authentication error: Invalid token'));
    }
});

// تخزين اتصالات Socket.IO
global.io = io;
global.connectedUsers = new Map();

// مؤقّتات «فترة السماح» قبل وضع المستخدم غير متصل (userId → Timeout)
// تمنع وميض الحضور عند انقطاع/إعادة اتصال قصيرة (شبكة ضعيفة/خلفية)
const offlineTimers = new Map();
const OFFLINE_GRACE_MS = 15000;

// الإعدادات الأساسية
const PORT = process.env.PORT || 5000;

// ✅ Request Timeout — حماية من الطلبات المعلقة (30 ثانية)
app.use((req, res, next) => {
    req.setTimeout(30000, () => {
        if (!res.headersSent) {
            res.status(408).json({
                success: false,
                message: 'انتهت مهلة الطلب — حاول مرة أخرى'
            });
        }
    });
    next();
});

// Security Middlewares
// 1. Helmet - حماية HTTP headers
app.use(helmet());

// 2. Compression - ضغط gzip للردود
app.use(compression({
    level: 6, // مستوى الضغط (1-9)
    threshold: 1024, // ضغط الردود أكبر من 1KB فقط
    filter: (req, res) => {
        // لا تضغط إذا كان الطلب يحتوي على no-compression header
        if (req.headers['x-no-compression']) {
            return false;
        }
        return compression.filter(req, res);
    }
}));

// 3. CORS - السماح بالطلبات من Frontend + موقع ChatHala
const allowedOrigins = [
    process.env.FRONTEND_URL || 'http://localhost:3000',
    'https://chathala.com',
    'https://www.chathala.com',
    'https://matchhala.khalafiati.io',
    'https://matchhala.chathala.com',
    'http://localhost:3001',
];
app.use(cors({
    origin: function (origin, callback) {
        // السماح بالطلبات بدون origin (mobile apps, curl, etc.)
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        callback(null, false);
    },
    credentials: true
}));

// 4. Rate Limiting - منع الهجمات بالطلبات المتكررة
// 🖼️ وصور «مركز البلاغات» (utils/supportImages.js) — الرابط موقَّع، بلا توكن
const isSignedArchiveImage = (req) =>
    req.method === 'GET' && /\/mobile\/stories\/archive\/[0-9a-f]{24}\/image$|\/api\/support-image\/sup-[0-9]+-[0-9a-f]{24}\.jpg$/.test(String(req.originalUrl || '').split('?')[0]) && typeof req.query?.t === 'string';
const limiter = rateLimit({
    windowMs: 5 * 60 * 1000, // 5 دقائق
    max: parseInt(process.env.RATE_LIMIT_MAX) || 2000,
    // ⚠️ الطلبات المصادَقة تُستثنى: يحميها userLimiter أدناه بمفتاح التوكن
    //    (60 طلب/دقيقة لكل مستخدم) وهو عادل ومناعته من CGNAT كاملة.
    //    هذا المحدِّد مفتاحه IP، وشبكات الجوال تُخرج آلاف المشتركين من
    //    عناوين قليلة، فكان مستخدمو مشغّل واحد يتقاسمون ميزانية واحدة
    //    ويُحجبون جماعياً بلا ذنب. يبقى الحدّ سارياً على الطلبات المجهولة.
    // 🗂️ صور أرشيف القصص بلا توكن (رابط موقَّع، utils/storyArchive) — شبكة الأرشيف تجلب العشرات معاً،
    //    فمفتاح IP كان سيحجب مستخدمي CGNAT. التوقيع يُفحص في المسار قبل أي قراءة.
    skip: (req) => Boolean(req.headers.authorization) || isSignedArchiveImage(req),
    message: {
        success: false,
        message: 'عدد كبير من المحاولات. يرجى المحاولة بعد 5 دقائق'
    },
    standardHeaders: true,
    legacyHeaders: false,
});
app.use('/api/', limiter);

// Rate limit أكثر صرامة لتسجيل الدخول
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 دقيقة
    max: 20, // 20 محاولة (للتطوير - قلّلها في الإنتاج)
    message: {
        success: false,
        message: 'عدد كبير من محاولات تسجيل الدخول. حاول بعد 15 دقيقة'
    },
    skipSuccessfulRequests: true, // لا تحسب المحاولات الناجحة
    standardHeaders: true,
    legacyHeaders: false,
});
app.use('/api/auth/login', authLimiter);

// 4.1 ✅ Rate Limit لكل مستخدم (بالتوكن) — حماية من الاستخدام المفرط
const userLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // دقيقة واحدة
    max: 60,                  // 60 طلب / دقيقة لكل مستخدم (طلب كل ثانية)
    keyGenerator: (req) => {
        // استخدام التوكن كمفتاح بدل IP
        if (req.headers.authorization) {
            return req.headers.authorization;
        }
        return req.ip; // fallback للـ IP إذا بدون توكن
    },
    message: {
        success: false,
        message: 'طلبات كثيرة. حاول بعد دقيقة',
        code: 'USER_RATE_LIMITED'
    },
    standardHeaders: true,
    legacyHeaders: false,
    skip: isSignedArchiveImage,
    validate: false,
});
app.use('/api/mobile', userLimiter);

// 4.2 ✅ حد إرسال الرسائل (أكثر صرامة)
const messageLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // دقيقة واحدة
    max: 30,                  // 30 رسالة / دقيقة (رسالة كل ثانيتين)
    keyGenerator: (req) => {
        if (req.headers.authorization) {
            return 'msg_' + req.headers.authorization;
        }
        return 'msg_' + req.ip;
    },
    message: {
        success: false,
        message: 'إرسال رسائل كثيرة. انتظر دقيقة',
        code: 'MESSAGE_RATE_LIMITED'
    },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
});
app.use('/api/mobile/messages/send', messageLimiter);
app.use('/api/v1/mobile/messages/send', messageLimiter);
app.use('/api/v2/mobile/messages/send', messageLimiter);
app.use('/api/v3/mobile/messages/send', messageLimiter);

// 4.3 ✅ حد Swipes (5 في الدقيقة للعادي)
const swipeLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // دقيقة
    max: 30,                  // 30 swipe / دقيقة
    keyGenerator: (req) => {
        if (req.headers.authorization) {
            return 'swipe_' + req.headers.authorization;
        }
        return 'swipe_' + req.ip;
    },
    message: {
        success: false,
        message: 'سوايبات كثيرة. انتظر دقيقة',
        code: 'SWIPE_RATE_LIMITED'
    },
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
});
app.use('/api/swipes', swipeLimiter);

// 5. Body parser
app.use(express.json({ limit: '10mb' })); // تحديد حجم الطلبات
app.use(express.urlencoded({ extended: true }));

// 6. Data Sanitization - حماية من NoSQL Injection
app.use(mongoSanitize());

// 7. Prevent Parameter Pollution
app.use(hpp());

// 8. Static Files - تقديم الملفات المرفوعة
// ⚠️ مجلد violations محمي — الوصول فقط عبر /api/users/:id/violation-evidence/* (admin-only)
app.use('/uploads/violations', (req, res) => {
    return res.status(403).json({
        success: false,
        message: 'هذا المحتوى محمي — الوصول مسموح للإدارة فقط عبر لوحة التحكم'
    });
});
// ⚠️ أرشيف الصور الشخصية السابقة محمي — الوصول عبر
//    /api/users/:id/photo-history-file/* (admin-only)
app.use('/uploads/photo-history', (req, res) => {
    return res.status(403).json({
        success: false,
        message: 'هذا المحتوى محمي — الوصول مسموح للإدارة فقط عبر لوحة التحكم'
    });
});
// ⚠️ أرشيف الصور المؤقتة المنتهية — يُنقل إليه الملف فور انتهاء المشاهدة.
//    الرابط يُبطَل للمستخدمين نهائياً، والأدمن يصل عبر
//    /api/mobile/admin/expired-photo/:messageId أو /api/messages/:id/expired-photo
//    (الثاني تستخدمه لوحة الأدمن لعرض الصورة داخل المحادثة).
app.use('/uploads/_expired', (req, res) => {
    return res.status(403).json({
        success: false,
        message: 'هذه الصورة انتهت صلاحيتها'
    });
});
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// ✅ صفحة حذف الحساب العامة (مطلوبة من Google Play Data Safety)
// رابط عام بلا تسجيل دخول — يشرح كيف يحذف المستخدم حسابه وبياناته
// تحت /api لأن nginx يمرّر /api فقط إلى Express (بقية المسارات تخدم SPA الأدمن)
app.get('/api/delete-account', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'delete-account.html'));
});

// Route تجريبي للتأكد من عمل السيرفر
app.get('/', (req, res) => {
    res.json({
        message: 'مرحباً بك في HalaChat Dashboard API',
        status: 'working',
        version: '2.0'
    });
});

// الكوميت المنشور — يُقرأ مرة واحدة عند الإقلاع من المستودع المجرّد.
// شجرة العمل ليست مستودع git، فبدون هذا لا سبيل لمعرفة ما يعمل فعلاً إلا عبر SSH،
// وكان «هل نُشر التعديل؟» سؤالاً بلا جواب سريع.
const mongoose = require('mongoose');

const DEPLOYED_COMMIT = (() => {
    try {
        return require('child_process')
            .execSync('git --git-dir=/var/www/matchhala-api.git rev-parse --short HEAD', {
                encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore']
            })
            .trim();
    } catch {
        return 'unknown'; // بيئة تطوير أو مستودع غائب — لا يُعطّل الإقلاع
    }
})();

// Route للتحقق من حالة API
app.get('/api/health', (req, res) => {
    res.json({
        status: 'success',
        message: 'السيرفر يعمل بنجاح ✅',
        database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
        version: require('./package.json').version,
        commit: DEPLOYED_COMMIT,
        startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString()
    });
});

// ✅ Version Check Middleware — فحص إصدار التطبيق قبل كل الـ routes
const { versionCheck } = require('./middleware/versionCheck');
const { apiVersion } = require('./middleware/apiVersion');

// 🙈 «آخر ظهور» الأقدم من ساعة لا يصل لغير المشرف (middleware/lastSeenPrivacy.js) — قبل كل المسارات
app.use('/api', require('./middleware/lastSeenPrivacy').lastSeenPrivacy);

// فحص الإصدار على كل طلبات التطبيق (مع وبدون version prefix)
app.use('/api/mobile', versionCheck);
app.use('/api/v1/mobile', versionCheck);
app.use('/api/v2/mobile', versionCheck);
app.use('/api/v3/mobile', versionCheck);

// Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/stats', require('./routes/stats'));
app.use('/api/conversations', require('./routes/conversations'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/notifications', require('./routes/notifications'));

// ✅ Versioned Mobile API
// /api/mobile     → v1 (backward compatible — النسخ القديمة)
// /api/v1/mobile  → v1
// /api/v2/mobile  → v2 (يرث v1 + تعديلات)
// /api/v3/mobile  → v3 (يرث v2 + تعديلات)
const mobileVersions = require('./routes/mobile/index');
app.use('/api/mobile', apiVersion, mobileVersions.v1);
app.use('/api/v1/mobile', apiVersion, mobileVersions.v1);
app.use('/api/v2/mobile', apiVersion, mobileVersions.v2);
app.use('/api/v3/mobile', apiVersion, mobileVersions.v3);

app.use('/api/privacy', require('./routes/privacy'));
app.use('/api/verifications', require('./routes/verifications'));
app.use('/api/swipes', require('./routes/swipes'));
app.use('/api/matches', require('./routes/matches'));
app.use('/api/banned-words', require('./routes/bannedWords'));
app.use('/api/admin/games', require('./routes/adminGames'));
// استدعاءات خارجية موقَّعة (بلا توكن مستخدم): استرداد أبل، وتأكيد مكافأة AdMob
app.use('/api/apple/notifications', require('./routes/rewardCallbacks').apple);
app.use('/api/admob', require('./routes/rewardCallbacks').admob);
app.use('/api/admin/stories', require('./routes/adminStories'));
// 💬 محادثات «فريق هلا» (ردود البلاغات — utils/supportThread.js)
app.use('/api/admin/support', require('./routes/adminSupport'));
app.get('/api/support-image/:file', require('./utils/supportImages').serve);
app.use('/api/admin/money-requests', require('./routes/adminMoneyRequests'));
app.use('/api/admin/stickers', require('./routes/adminStickers'));
app.use('/api/admin/removal-requests', require('./routes/adminRemovalRequests'));
app.use('/api/admin/blocked-images', require('./routes/adminBlockedImages'));
app.use('/api/admin/audit', require('./routes/adminAudit'));
app.use('/api/admin/admob', require('./routes/adminAdmob'));
// نموذج «طلب إزالة محتوى» العام في chathala.com/report-content (بلا تسجيل دخول)
app.use('/api/public/removal-requests', require('./routes/removalRequests'));
// نموذج «اتصل بنا» في chathala.com/contact — بريد لفريق الدعم
app.use('/api/public/contact', require('./routes/contact'));
app.use('/api/interests', require('./routes/interests'));
app.use('/api/appeals', require('./routes/appeals'));
app.use('/api/newcomers', require('./routes/newcomers'));

// ✅ صفحات قانونية عامة لمتطلبات Google Play (/child-safety و /delete-account)
// مسارات جذرية يوجّهها nginx إلى المنفذ 3000
app.use('/', require('./routes/legalPages'));

// 9. React Admin Panel - لوحة التحكم
app.use('/admin', express.static(path.join(__dirname, 'react-admin/build')));
app.get('/admin/*', (req, res) => {
    res.sendFile(path.join(__dirname, 'react-admin/build', 'index.html'));
});

// Error Handlers - يجب أن تكون في النهاية
app.use(notFound); // 404 Handler
app.use(errorHandler); // Error Handler

// ═══════════════════════════════════════════════════════════════
// Helper: إبلاغ شركاء المحادثات فقط (بدل broadcast للجميع)
// كاش في الذاكرة لتجنب query لكل connect/disconnect
// ═══════════════════════════════════════════════════════════════
const partnersCache = new Map(); // userId -> { partners: Set, expiry: timestamp }
const PARTNERS_CACHE_TTL = 5 * 60 * 1000; // 5 دقائق

async function getConversationPartners(userId) {
    const cached = partnersCache.get(userId);
    if (cached && cached.expiry > Date.now()) {
        return cached.partners;
    }

    // جلب من الداتابيس
    const conversations = await Conversation.find(
        { participants: userId, isActive: true },
        'participants'
    ).lean();

    const partnerIds = new Set();
    for (const conv of conversations) {
        for (const p of conv.participants) {
            const pid = p.toString();
            if (pid !== userId) partnerIds.add(pid);
        }
    }

    // 🚫 لا بثّ حالة (متصل/غير متصل) بين طرفَي حظر — المحادثة تبقى ظاهرة عند المحظور الآن
    //    (لا تُخفى)، فبدون هذا يرى حالة من حظره. الاتجاهان: من حظرتهم ومن حظروني.
    try {
        const [me, blockers] = await Promise.all([
            User.findById(userId).select('blockedUsers').lean(),
            User.distinct('_id', { blockedUsers: userId })
        ]);
        for (const b of (me?.blockedUsers || [])) partnerIds.delete(String(b));
        for (const b of blockers) partnerIds.delete(String(b));
    } catch (e) {
        console.error('getConversationPartners block filter:', e.message);
    }

    // حفظ في الكاش
    partnersCache.set(userId, { partners: partnerIds, expiry: Date.now() + PARTNERS_CACHE_TTL });

    return partnerIds;
}

// مسح كاش مستخدم عند تغيير محادثاته (محادثة جديدة/حذف/إلخ)
function invalidatePartnersCache(userId) {
    partnersCache.delete(userId);
}
// تصدير للاستخدام في mobile.js عند إنشاء/حذف محادثة
global.invalidatePartnersCache = invalidatePartnersCache;

// تنظيف الكاش المنتهي كل 10 دقائق
setInterval(() => {
    const now = Date.now();
    for (const [key, val] of partnersCache) {
        if (val.expiry < now) partnersCache.delete(key);
    }
}, 10 * 60 * 1000);

async function notifyConversationPartners(userId, event, data) {
    try {
        const partnerIds = await getConversationPartners(userId);

        // إرسال فقط للشركاء المتصلين
        for (const partnerId of partnerIds) {
            io.to(`user:${partnerId}`).emit(event, data);
        }
    } catch (error) {
        console.error('خطأ في notifyConversationPartners:', error.message);
    }
}

// ══════════════════════════════════════════
// 📬 تعليم الرسائل الواردة «مُسلَّمة» عند اتصال المستلم
// ══════════════════════════════════════════
// الرسالة تُعلَّم delivered عند قبول FCM للإشعار (pushNotificationService)، لكن
// ذلك لا يغطي: الإشعارات المعطّلة/المكتومة، ساعات الهدوء، فشل الـ token، أو
// المستلم الذي فتح التطبيق قبل وصول الـ push. عند اتصال المستلم بالسوكِت تكون
// الرسائل بين يدي جهازه فعلاً — نعلّمها كلها ونُبلغ المرسلين ليتحوّل ✓ إلى ✓✓.
const DELIVERY_SWEEP_LIMIT = 300;

async function markPendingMessagesDelivered(userId, conversationId = null) {
    try {
        let convIds;
        if (conversationId) {
            convIds = [conversationId];
        } else {
            const convs = await Conversation.find({ participants: userId })
                .select('_id')
                .lean();
            if (convs.length === 0) return;
            convIds = convs.map(c => c._id);
        }

        const pending = await Message.find({
            conversation: { $in: convIds },
            sender: { $ne: userId },
            status: 'sent',
            isDeleted: { $ne: true }
        })
            .select('_id conversation sender')
            .sort({ createdAt: -1 })
            .limit(DELIVERY_SWEEP_LIMIT)
            .lean();
        if (pending.length === 0) return;

        // ⚠️ status:'sent' في الشرط نفسه: بين الاختيار أعلاه والتحديث قد يقرأ المستلم الرسالة،
        //    وكان التحديث بالمعرّف وحده يعيد «مقروءة» إلى «مُسلَّمة» (545 رسالة في الإنتاج
        //    بـ readBy من المستلم وstatus=delivered — أُصلحت ١ أكتوبر ٢٠٢٦).
        await Message.updateMany(
            { _id: { $in: pending.map(m => m._id) }, status: 'sent' },
            { $set: { status: 'delivered' } }
        );

        for (const msg of pending) {
            const payload = {
                messageId: String(msg._id),
                conversationId: String(msg.conversation)
            };
            // بثّ واحد لغرفتين — لا يصل من فيهما مرتين
            io.to([`user:${msg.sender}`, `conversation-${msg.conversation}`]).emit('message-delivered', payload);
        }

        console.log(`📬 delivered-sweep: ${pending.length} رسالة → مُسلَّمة (user=${String(userId).slice(-6)}${conversationId ? ', conv=' + String(conversationId).slice(-6) : ''})`);
    } catch (error) {
        console.error('خطأ في markPendingMessagesDelivered:', error.message);
    }
}

// ══════════════════════════════════════════
// ⌨️ بثّ «يكتب…» لقائمة المحادثات
// ══════════════════════════════════════════
// غرفة conversation-<id> لا ينضم لها المستخدم إلا داخل شاشة المحادثة، فمؤشر
// الكتابة لم يكن يصل قائمة المحادثات إطلاقاً. نبثّه أيضاً لغرفة كل مشارك.
// المشاركون يُخزَّنون مؤقتاً (5 دقائق) — حدث الكتابة متكرر ولا يحتمل استعلاماً
// لكل ضغطة مفتاح.
const typingParticipantsCache = new Map();   // convId → { ids, expiresAt }
const TYPING_CACHE_TTL = 5 * 60 * 1000;

async function participantsForTyping(conversationId) {
    const cached = typingParticipantsCache.get(conversationId);
    if (cached && cached.expiresAt > Date.now()) return cached.ids;

    const conv = await Conversation.findById(conversationId).select('participants').lean();
    const ids = (conv?.participants || []).map(p => String(p));
    typingParticipantsCache.set(conversationId, {
        ids,
        expiresAt: Date.now() + TYPING_CACHE_TTL
    });
    return ids;
}

async function emitTypingToParticipants(socket, conversationId, payload) {
    try {
        if (!conversationId) return;
        const ids = await participantsForTyping(conversationId);
        // العضوية شرط — لا يبثّ أحد «يكتب» في محادثة ليست له
        if (!ids.includes(String(socket.userId))) return;

        // ⚠️ بثّ واحد لغرفة المحادثة + غرف الأطراف الأخرى: Socket.IO يوصله لكل جهاز مرة
        //    واحدة وإن كان في الغرفتين. كان بثّين منفصلين فيصل «يكتب…» مرتين لمن داخل المحادثة.
        //    socket.to يستثني هذا السوكِت وحده (أجهزة الكاتب الأخرى تراه كما كانت).
        const rooms = [`conversation-${conversationId}`];
        for (const id of ids) {
            if (id !== String(socket.userId)) rooms.push(`user:${id}`);
        }
        socket.to(rooms).emit('user-typing', payload);
    } catch (error) {
        console.error('خطأ في بثّ الكتابة:', error.message);
    }
}

// تنظيف دوري لكاش المشاركين
setInterval(() => {
    const now = Date.now();
    for (const [key, value] of typingParticipantsCache) {
        if (value.expiresAt <= now) typingParticipantsCache.delete(key);
    }
}, TYPING_CACHE_TTL);

// ══════════════════════════════════════════
// 👥 إشعار "صديقك متصل الآن" (friend:online)
// ══════════════════════════════════════════
// Rate-limit: مرة واحدة لكل زوج (صديق→صديق) كل 4 ساعات — يمنع الإزعاج عند تقلّب الاتصال
const FRIEND_ONLINE_COOLDOWN = 4 * 60 * 60 * 1000;
const friendOnlineNotified = new Map();   // key: `${userId}:${friendId}` → timestamp

// تنظيف السجلات القديمة كل ساعة
setInterval(() => {
    const now = Date.now();
    for (const [key, ts] of friendOnlineNotified) {
        if (now - ts > FRIEND_ONLINE_COOLDOWN) friendOnlineNotified.delete(key);
    }
}, 60 * 60 * 1000);

async function notifyFriendsUserOnline(userId) {
    try {
        const me = await User.findById(userId)
            .select('name profileImage stealthMode privacySettings.notifyFriendsOnline').lean();
        if (!me) return;
        // التخفي الكامل (Premium) أو إيقاف الإعداد → لا إشعار
        if (me.stealthMode === true) return;
        if (me.privacySettings?.notifyFriendsOnline === false) return;

        const Friendship = require('./models/Friendship');
        const friendships = await Friendship.find({
            status: 'accepted',
            $or: [{ requester: userId }, { recipient: userId }]
        }).select('requester recipient').lean();

        if (friendships.length === 0) return;

        const now = Date.now();
        for (const f of friendships) {
            const friendId = String(f.requester) === String(userId) ? String(f.recipient) : String(f.requester);
            const key = `${userId}:${friendId}`;
            const last = friendOnlineNotified.get(key) || 0;
            if (now - last < FRIEND_ONLINE_COOLDOWN) continue;
            friendOnlineNotified.set(key, now);
            // socket فقط (لا push) — يظهر toast لو الصديق داخل التطبيق الآن
            io.to(`user:${friendId}`).emit('friend:online', {
                userId: String(userId),
                name: me.name || ''
            });
        }
    } catch (error) {
        console.error('خطأ في notifyFriendsUserOnline:', error.message);
    }
}

// ══════════════════════════════════════════
// 🟢🟡 حالة الحضور: متصل (التطبيق أمامه) / بعيد (في الخلفية) — يُبثّ عند التغيّر فقط
// ══════════════════════════════════════════
// النسخ القديمة تستمع لـ user:online/user:offline وحدها — لا تتأثر.
const presenceState = require('./utils/presenceState');

async function publishPresence(socket, state) {
    try {
        const id = socket.userId;
        const current = (await presenceState.getStates([id])).get(String(id));
        if (current === state) return;
        await presenceState.setState(id, state);
        if (socket.data.hidesPresence) return;
        notifyConversationPartners(id, 'user:presence', { userId: String(id), state });
    } catch (e) {
        console.error('publishPresence:', e.message);
    }
}

// Socket.IO Connection Handler
io.on('connection', async (socket) => {
    if (process.env.NODE_ENV !== 'production') console.log(`👤 متصل: ${socket.user.name}`);

    // إضافة المستخدم إلى قائمة المتصلين
    connectedUsers.set(socket.userId, {
        socketId: socket.id,
        user: socket.user,
        connectedAt: new Date()
    });

    // ✅ ألغِ أي مؤقّت «إيقاف» معلّق — المستخدم عاد خلال فترة السماح
    const wasReconnecting = offlineTimers.has(socket.userId);
    if (wasReconnecting) {
        clearTimeout(offlineTimers.get(socket.userId));
        offlineTimers.delete(socket.userId);
    }

    // تحديث حالة المستخدم: متصل
    const presencePrivacy = await User.findByIdAndUpdate(socket.userId, {
        isOnline: true,
        lastLogin: new Date()
    }).select('stealthMode privacySettings.showLastSeen').lean();
    // 🕶️ من يخفي حضوره لا يُبثّ له «متصل/بعيد/غير متصل» (كان user:online يُبثّ للجميع رغم الإخفاء)
    socket.data.hidesPresence = presenceState.hidesPresence(presencePrivacy);

    // ✅ إبلاغ شركاء المحادثات فقط (بدل broadcast للجميع)
    // إن كان مجرّد إعادة اتصال خلال فترة السماح، فهو أصلاً «متصل» عندهم — لا داعي للإبلاغ
    if (!wasReconnecting && !socket.data.hidesPresence) {
        notifyConversationPartners(socket.userId, 'user:online', { userId: socket.userId });
        // 👥 إشعار الأصدقاء المتصلين "صديقك متصل الآن" (rate-limited، fire-and-forget)
        notifyFriendsUserOnline(socket.userId);
    }

    // انضم لغرفته الخاصة (للرسائل الخاصة)
    socket.join(`user:${socket.userId}`);
    // 🔔 «في الواجهة»: سوكت التطبيق المفتوح أمام المستخدم. الإشعارات تُحجب عمّن له سوكت هنا فقط
    //    (utils/socketPresence). التطبيق يغادرها عند الخلفية (app:state) — كان السوكت يبقى «متصلاً» حتى ~45ث
    //    بعد الخروج والتطبيق مجمَّد، فتضيع الرسائل وإشعارات اللودو. النسخ القديمة لا ترسل الحدث ← تبقى فيها كالسابق.
    // ⚠️ المتصفح (chathala.com) لا يُحسب «في الواجهة»: تبويب مفتوح على الكمبيوتر — ولو في الخلفية — كان يحجب
    //    كل إشعارات الجوال لصاحبه (شُخِّص ٢٠ نوفمبر: سوكت Mac في fg وسوكت iOS خارجها والإشعار محجوب).
    const ua = String(socket.handshake?.headers?.['user-agent'] || '');
    // ⚠️ بالـ UA وحده: مكتبة WebSocket في iOS (Starscream) ترسل Origin أيضاً — كان يُصنَّف التطبيق متصفحاً
    const isBrowser = ua.startsWith('Mozilla/');
    if (!isBrowser) socket.join(`fg:${socket.userId}`);
    // 🟢🟡 متصل/بعيد: الاتصال الجديد في الواجهة ← «متصل» (utils/presenceState)
    publishPresence(socket, 'online');
    socket.on('app:state', async (payload) => {
        if (isBrowser) return;
        const active = !(payload && payload.active === false);
        if (active) socket.join(`fg:${socket.userId}`); else socket.leave(`fg:${socket.userId}`);
        if (active) return publishPresence(socket, 'online');
        // «بعيد» فقط إن لم يبقَ له تطبيق في الواجهة على جهاز آخر
        try {
            const { isUserSocketConnected } = require('./utils/socketPresence');
            if (await isUserSocketConnected(socket.userId)) return;
        } catch (_) { /* نكمل: بعيد */ }
        publishPresence(socket, 'away');
    });

    // 📬 الرسائل التي وصلت وهو خارج التطبيق → «مُسلَّمة» الآن (بدون تعطيل الاتصال)
    setImmediate(() => markPendingMessagesDelivered(socket.userId));

    // ✅ الأدمن ينضم لـ admin-dashboard room — يستقبل تنبيهات (استئنافات/بلاغات/إلخ)
    if (socket.user.role === 'admin') {
        socket.join('admin-dashboard');
    }

    // إرسال حالة الاتصال للمستخدم
    socket.emit('authenticated', {
        userId: socket.userId,
        userName: socket.user.name,
        email: socket.user.email,
        role: socket.user.role
    });

    // ✅ طلب FCM token من التطبيق إذا كان مفقوداً أو قديماً (>14 يوم) أو فشل سابقاً
    // الهدف: استرجاع المستخدمين المعطّلين تلقائياً عند فتح التطبيق
    try {
        const userTokenInfo = await User.findById(socket.userId)
            .select('+deviceToken +fcmToken pushHealth')
            .lean();
        if (userTokenInfo) {
            const hasToken = !!(userTokenInfo.deviceToken || userTokenInfo.fcmToken);
            const lastSuccess = userTokenInfo.pushHealth?.lastSuccessAt;
            const consecFailures = userTokenInfo.pushHealth?.consecutiveFailures || 0;
            const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

            const needsRefresh =
                !hasToken ||                                              // لا token
                consecFailures >= 3 ||                                    // فشل متتالي
                !lastSuccess ||                                           // لم ينجح أبداً
                new Date(lastSuccess) < fourteenDaysAgo;                  // قديم > 14 يوم

            if (needsRefresh) {
                const reason = !hasToken ? 'missing' : (consecFailures >= 3 ? 'failures' : 'stale');
                socket.emit('request-fcm-token', {
                    reason,
                    consecutiveFailures: consecFailures
                });
                console.log(`🔄 Requested FCM token refresh from ${socket.user.name} (reason: ${reason})`);
            }
        }
    } catch (e) {
        // صامت — لا نعطّل الـ flow
    }

    // شكل الحمولة يختلف بين العملاء: التطبيق يرسل نصاً والموقع يرسل
    // { conversationId }. كان الثاني يسقط في Cast error — فلا ينضمّ
    // مستخدمو الويب للغرفة أصلاً (٢٠ ألف خطأ يومياً بلا وصول أحداث لحظية).
    const readConversationId = (payload) => (
        typeof payload === 'string' ? payload : payload?.conversationId || null
    );

    // عند الانضمام لمحادثة معينة
    socket.on('join-conversation', async (rawPayload) => {
        const conversationId = readConversationId(rawPayload);
        try {
            if (!conversationId) return;
            const conversation = await Conversation.findById(conversationId, 'participants').lean();
            if (!conversation) {
                // ✅ event مخصّص بدل error مزعج —
                // يخبر iOS بحذف هذه المحادثة من الكاش (انتهت أو حُذفت)
                return socket.emit('conversation:not-found', { conversationId });
            }

            const isMember = conversation.participants.some(
                p => p.toString() === socket.userId
            );
            const isAdmin = socket.user.role === 'admin';

            if (!isMember && !isAdmin) {
                return socket.emit('error', { message: 'ليس لديك صلاحية للدخول لهذه المحادثة' });
            }

            socket.join(`conversation-${conversationId}`);

            // 📬 دخل المحادثة → كل رسائلها الواردة وصلته قطعاً
            if (isMember) {
                setImmediate(() => markPendingMessagesDelivered(socket.userId, conversationId));
            }

            // إرسال عدد المتصلين
            const room = io.sockets.adapter.rooms.get(`conversation-${conversationId}`);
            const onlineCount = room ? room.size : 0;
            io.to(`conversation-${conversationId}`).emit('users-online', { count: onlineCount });
        } catch (error) {
            console.error('خطأ في join-conversation:', error.message);
            socket.emit('error', { message: 'حدث خطأ أثناء الانضمام للمحادثة' });
        }
    });

    // 👁 «داخل المحادثة الآن» — حدث مستقل عن الغرف (انظر utils/conversationViewing.js)
    registerViewingHandlers(io, socket);

    // 🎲 هلا لودو — المباريات والطابور والغرف (utils/ludo/، خلف مفتاح الألعاب)
    require('./utils/ludo/socketHandlers').registerLudoHandlers(io, socket);

    // عند مغادرة محادثة
    socket.on('leave-conversation', (rawPayload) => {
        const conversationId = readConversationId(rawPayload);
        if (!conversationId) return;
        socket.leave(`conversation-${conversationId}`);

        setTimeout(() => {
            const room = io.sockets.adapter.rooms.get(`conversation-${conversationId}`);
            const onlineCount = room ? room.size : 0;
            io.to(`conversation-${conversationId}`).emit('users-online', { count: onlineCount });
        }, 100);
    });

    // عند الكتابة
    // ✅ activity: typing | recording | selecting_image | selecting_file — كان
    //    التطبيق يرسلها والخادم يُسقطها، فتظهر كلها «يكتب…»
    socket.on('typing', async ({ conversationId, userName, activity }) => {
        const payload = { conversationId, userName, activity: activity || 'typing', isTyping: true };
        await emitTypingToParticipants(socket, conversationId, payload);
    });

    // عند التوقف عن الكتابة
    socket.on('stop-typing', async ({ conversationId }) => {
        const payload = { conversationId, userName: null, isTyping: false };
        await emitTypingToParticipants(socket, conversationId, payload);
    });

    // عند استلام الرسالة من الطرف الآخر (message-delivered)
    socket.on('message-delivered', async ({ messageId, conversationId }) => {
        try {
            if (!messageId) return;

            // ✅ نحتاج sender لنبلّغه مباشرةً على غرفته الخاصة
            const msg = await Message.findOneAndUpdate(
                { _id: messageId, status: 'sent' },
                { $set: { status: 'delivered' } }
            ).select('sender conversation').lean();

            if (!msg) return; // لم تتغيّر (مُسلَّمة/مقروءة أصلاً)

            const convId = conversationId || String(msg.conversation);
            const payload = { messageId, conversationId: convId };

            // غرفة المحادثة (لمن يفتح الشاشة) + غرفة المُرسِل الخاصة (ليصل السهم وهو في
            // القائمة) — بثّ واحد فلا يصل من في الغرفتين مرتين. except: هذا السوكِت (المستلم).
            io.to([`conversation-${convId}`, `user:${msg.sender}`]).except(socket.id).emit('message-delivered', payload);
        } catch (error) {
            console.error('خطأ في message-delivered:', error.message);
        }
    });

    // عند قراءة الرسائل (mark-read)
    socket.on('mark-read', async ({ conversationId }) => {
        try {
            if (!conversationId) return;

            // ⚠️ العضوية شرط (كما في PUT /conversations/:id/read): بدونه كان أي اتصال يعلّم رسائل
            //    أي محادثة «مقروءة» ويُسجَّل قارئاً فيها — ~0.2% من الرسائل المقروءة في الإنتاج
            //    قارئها ليس طرفاً، فيرى المرسل «مقروءة» لرسالة لم يقرأها مستقبلها.
            const conv = await Conversation.findById(conversationId).select('participants').lean();
            if (!conv || !conv.participants.some(p => String(p) === String(socket.userId))) return;

            const result = await Message.updateMany(
                {
                    conversation: conversationId,
                    sender: { $ne: socket.userId },
                    'readBy.user': { $ne: socket.userId }
                },
                {
                    $addToSet: { readBy: { user: socket.userId, readAt: new Date() } },
                    $set: { status: 'read' }
                }
            );

            if (result.modifiedCount > 0) {
                const payload = { conversationId, readBy: socket.userId, count: result.modifiedCount };
                // ✅ غرفة المحادثة + غرفة كل طرف آخر (ليتحدّث السهم في القائمة أيضاً) —
                //    بثّ واحد: كان بثّين فيصل من داخل المحادثة الحدث مرتين
                const rooms = [`conversation-${conversationId}`];
                (conv?.participants || []).forEach(p => {
                    if (String(p) !== String(socket.userId)) rooms.push(`user:${p}`);
                });
                socket.to(rooms).emit('messages-read', payload);
            }
        } catch (error) {
            console.error('خطأ في mark-read:', error.message);
        }
    });

    // عند قطع الاتصال
    socket.on('disconnect', async () => {
        if (process.env.NODE_ENV !== 'production') console.log(`👋 غادر: ${socket.user.name}`);

        // احذف من قائمة المتصلين فقط إذا كان هذا هو السوكِت الحالي للمستخدم
        // (يتفادى حذف اتصال جديد عند سباق إعادة الاتصال)
        const entry = connectedUsers.get(socket.userId);
        if (entry && entry.socketId === socket.id) {
            connectedUsers.delete(socket.userId);
        }

        // ✅ فترة سماح: لا نضع «غير متصل» فوراً — قد يعود خلال ثوانٍ (شبكة ضعيفة/خلفية)
        if (offlineTimers.has(socket.userId)) {
            clearTimeout(offlineTimers.get(socket.userId));
        }
        offlineTimers.set(socket.userId, setTimeout(async () => {
            offlineTimers.delete(socket.userId);
            try {
                // ✅ فحص عبر كل عمليات الـ cluster (Redis adapter): هل للمستخدم أي سوكِت متصل؟
                // أدقّ من connectedUsers المحلي الذي لا يرى الاتصالات على عمليات أخرى.
                const { isUserSocketConnected } = require('./utils/socketPresence');
                if (await isUserSocketConnected(socket.userId, { anySocket: true })) return; // ما زال متصلاً على عملية ما

                await User.findByIdAndUpdate(socket.userId, {
                    isOnline: false,
                    lastLogin: new Date()
                });
                await presenceState.setState(socket.userId, 'offline');
                if (!socket.data.hidesPresence) {
                    notifyConversationPartners(socket.userId, 'user:offline', { userId: socket.userId });
                    notifyConversationPartners(socket.userId, 'user:presence', {
                        userId: socket.userId, state: 'offline', lastSeen: new Date().toISOString()
                    });
                }
            } catch (e) {
                console.error('خطأ في فحص الحضور:', e.message);
            }
        }, OFFLINE_GRACE_MS));
    });
});

// تشغيل السيرفر
server.listen(PORT, () => {
    console.log(`✅ السيرفر يعمل على المنفذ ${PORT}`);
    console.log(`🔗 http://localhost:${PORT}`);
    console.log(`📝 البيئة: ${process.env.NODE_ENV || 'development'}`);
    console.log(`🔌 Socket.IO جاهز للاتصال`);

    // 🎲 إعدادات هلا لودو من لوحة التحكم — على كل نسخة (تُعاد كل دقيقة)
    try {
        require('./utils/ludo/config').start();
    } catch (e) {
        console.error('تعذّر تحميل إعدادات هلا لودو:', e.message);
    }

    // ✅ مراقب فك تقييد المراسلة — على instance 0 فقط لتجنّب التكرار في الـ cluster
    if (!process.env.NODE_APP_INSTANCE || process.env.NODE_APP_INSTANCE === '0') {
        // 🛡️ خدمة كشف العُري — عملية واحدة لكل الخادم (utils/nudity)
        try {
            require('./utils/nudity').startService();
        } catch (e) {
            console.error('تعذّر بدء خدمة كشف العُري:', e.message);
        }
        try {
            require('./services/messagingRestrictionWatcher').startMessagingRestrictionWatcher();
        } catch (e) {
            console.error('تعذّر بدء مراقب فك التقييد:', e.message);
        }
        try {
            require('./utils/gameReminders').startGameReminders();
        } catch (e) {
            console.error('تعذّر بدء مذكّر الألعاب:', e.message);
        }
        try {
            require('./utils/notificationDigest').startNotificationDigest();
        } catch (e) {
            console.error('تعذّر بدء الملخّص الدوري:', e.message);
        }
        try {
            require('./utils/disappearingMedia').startEphemeralSweeper();
        } catch (e) {
            console.error('تعذّر بدء كنس الفيديو المؤقت:', e.message);
        }
        try {
            require('./utils/storySweeper').startStorySweeper();
            require('./utils/blacklist').startBlacklistSweeper();
            require('./utils/newcomerReview').startNewcomerSweeper();
        } catch (e) {
            console.error('تعذّر بدء كنس القصص:', e.message);
        }
        try {
            // 🧹 حذف أرشيف الوسائط المؤقتة بعد 30 يوماً (إلا ما يخصّ بلاغاً مفتوحاً)
            require('./utils/expiredArchiveCleaner').startExpiredArchiveCleaner();
        } catch (e) {
            console.error('تعذّر بدء تنظيف أرشيف الوسائط:', e.message);
        }
        try {
            // 🎲 هلا لودو: مهلة الأدوار وأدوار البوت، وإكمال الطابور ببوتات
            require('./utils/ludo/service').startLudoTicker();
            require('./utils/ludo/lobby').startLudoLobbySweeper();
            require('./utils/ludo/economy').startSeasonSweeper();
            require('./routes/mobile/games').startLudoInviteSweeper();
            require('./routes/mobile/games').startLudoWeekNudge();
        } catch (e) {
            console.error('تعذّر بدء مؤقّت هلا لودو:', e.message);
        }
    }
});
