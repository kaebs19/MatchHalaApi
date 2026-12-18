// HalaChat Dashboard - Database Configuration
// ملف الاتصال بقاعدة البيانات MongoDB

const mongoose = require('mongoose');
const path = require('path');

// ⚠️ (١٨ ديسمبر ٢٠٢٦) سكربتات الكرون (cleanupStaleOnline كل 5 دقائق عبر PM2، ومهام الساعة) كانت مع كل تشغيل
//    تفتح 10 اتصالات وتعيد إرسال كل أوامر إنشاء الفهارس (autoIndex، ~46 أمراً) — فتبطؤ القاعدة كلها ~20ث
//    بعد كل علامة 5 دقائق (قِيس: جلب بالمعرّف 45–196ms بدل <5ms). الآن: الفهارس تُبنى من عامل API واحد
//    (instance 0) عند الإقلاع، والسكربتات باتصال واحد. فهرس جديد في نموذج ← يُبنى عند النشر التالي كالسابق.
// PM2 يضع pm_exec_path لكل عملية (وهو أيضاً يضبط require.main.filename)؛ خارج PM2 يُقرأ require.main
const entryFile = process.env.pm_exec_path || (require.main && require.main.filename) || '';
const isApiServer = path.basename(entryFile) === 'server.js';
const isIndexBuilder = isApiServer && String(process.env.NODE_APP_INSTANCE ?? '0') === '0';

const connectDB = async () => {
    try {
        const conn = await mongoose.connect(process.env.MONGODB_URI, {
            // ✅ Connection Pool — عدد الاتصالات المتزامنة
            maxPoolSize: isApiServer ? 50 : 5,   // أقصى عدد اتصالات (الافتراضي 10 — قليل جداً!)
            minPoolSize: isApiServer ? 10 : 0,   // السكربتات القصيرة لا تحتاج اتصالات جاهزة
            autoIndex: isIndexBuilder,

            // ✅ Timeouts — حماية من التعليق
            serverSelectionTimeoutMS: 5000,   // 5 ثوانٍ للبحث عن السيرفر
            socketTimeoutMS: 45000,           // 45 ثانية timeout لكل عملية
            connectTimeoutMS: 10000,          // 10 ثوانٍ للاتصال الأول

            // ✅ إعادة المحاولة تلقائياً
            retryWrites: true,
            retryReads: true,

            // ✅ تنظيف الاتصالات الخاملة
            maxIdleTimeMS: 60000,     // إغلاق الاتصال الخامل بعد 60 ثانية
        });

        console.log(`✅ MongoDB متصل: ${conn.connection.host}`);
        console.log(`📁 قاعدة البيانات: ${conn.connection.name}`);
        console.log(`🔗 Pool: min=${isApiServer ? 10 : 0}, max=${isApiServer ? 50 : 5}, autoIndex=${isIndexBuilder}`);

        // ✅ مراقبة حالة الاتصال
        mongoose.connection.on('error', (err) => {
            console.error('❌ MongoDB connection error:', err.message);
        });

        mongoose.connection.on('disconnected', () => {
            console.warn('⚠️ MongoDB disconnected — سيعيد المحاولة تلقائياً');
        });

        mongoose.connection.on('reconnected', () => {
            console.log('✅ MongoDB reconnected');
        });

    } catch (error) {
        console.error(`❌ خطأ في الاتصال بقاعدة البيانات: ${error.message}`);
        process.exit(1); // إيقاف التطبيق إذا فشل الاتصال
    }
};

module.exports = connectDB;
