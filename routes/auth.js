// HalaChat Dashboard - Auth Routes
// المسارات الخاصة بالتسجيل وتسجيل الدخول

const express = require('express');
const router = express.Router();

// ⚠️ كشف العُري لصورة الملف/المعرض: التطبيق الجديد يطلب التحذير بدل «قيد المراجعة»، ويعيد الرفع بـ nudityConfirmed=1 بعد «متأكد»
const nudityWarnOptions = (req) => ({
    warn: req.get('X-Supports-Nudity-Warning') === '1',
    confirmed: String(req.body?.nudityConfirmed || '') === '1'
});
const markPublishedAfterWarning = (id, image) => {
    if (!id) return;
    require('../models/BlockedImage').updateOne({ _id: id }, { $set: { publishedImage: image } })
        .catch(e => console.error('⚠️ تسجيل الصورة المنشورة بعد التحذير:', e.message));
};
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const FlaggedMessage = require('../models/FlaggedMessage');
const { generateToken, generateRefreshToken } = require('../utils/generateToken');
const { buildIpLocation } = require('../utils/geo');
const sendEmail = require('../utils/sendEmail');
const EMAIL_SITE_URL = process.env.EMAIL_SITE_URL || 'https://chathala.com';
const { renderCodeEmail } = require('../services/emailService');
const { protect } = require('../middleware/auth');
const { validate } = require('../middleware/validation');
const upload = require('../config/multer');
const { redactSecrets } = require('../utils/redact');
const { optimizeImage } = require('../middleware/imageOptimizer');
const { processImage } = require('../utils/imageProcessor');
const {
    registerValidation,
    loginValidation,
    updateProfileValidation,
    changePasswordValidation
} = require('../validators/user.validator');

// فلترة الأسماء المحظورة
const { checkBannedWords } = require('./bannedWords');
const { detectExternalPromotion, recordExternalPromoViolation, isBioLocked } = require('../utils/externalPromotionDetector');

// ✅ حظر الأجهزة
const BannedDevice = require('../models/BannedDevice');
const blacklist = require('../utils/blacklist');
const bannedDeviceCheck = require('../middleware/bannedDeviceCheck');
const { isStrictDeviceVersion } = require('../utils/strictDeviceMode');
const { checkSignals: checkFpNoise } = require('../utils/deviceFingerprintNoise');

// ════════════════════════════════════════════════════════════════
// @route   POST /api/auth/check-device-ban
// @desc    فحص إن كان الجهاز محظور — public، بدون auth token
// @access  Public
// يحل مشكلة: iOS لا يستطيع استخدام /auth/me لأنه يحتاج token
// ════════════════════════════════════════════════════════════════
router.post('/check-device-ban', async (req, res) => {
    try {
        const { deviceFingerprint, deviceToken, vendorId } = req.body;
        if (!deviceFingerprint && !deviceToken && !vendorId) {
            return res.status(400).json({ success: false, message: 'بيانات الجهاز مطلوبة' });
        }

        // ✅ كشف القيم الضوضائية قبل المطابقة
        const noise = await checkFpNoise({
            deviceFingerprint,
            keychainToken: deviceToken
        });

        const candidates = await BannedDevice.find({
            isActive: true,
            $or: [
                ...(deviceFingerprint ? [{ deviceFingerprint }] : []),
                ...(deviceToken ? [{ keychainToken: deviceToken }] : []),
                ...(vendorId ? [{ vendorId }] : [])
            ]
        })
        .select('_id reason reasonDetails bannedBy createdAt deviceFingerprint keychainToken vendorId originalUserId until blacklist')
        .populate('originalUserId', 'name email halaId profileImage createdAt suspension bannedWords');

        // ✅ نطلب إشارة واحدة فريدة (غير ضوضائية) على الأقل
        let bannedDevice = null;
        for (const d of candidates) {
            let nonNoisyCount = 0;
            if (deviceFingerprint && d.deviceFingerprint === deviceFingerprint
                && !noise.deviceFingerprint.noisy) nonNoisyCount++;
            if (deviceToken && d.keychainToken === deviceToken
                && !noise.keychainToken.noisy) nonNoisyCount++;
            if (vendorId && d.vendorId === vendorId) nonNoisyCount++;
            if (nonNoisyCount >= 1) {
                bannedDevice = d;
                break;
            }
        }

        if (!bannedDevice && candidates.length > 0) {
            console.log('[check-device-ban] noisy-only match skipped:', {
                fp: (deviceFingerprint || '').slice(0, 12),
                noisyFp: noise.deviceFingerprint.noisy,
                noisyKey: noise.keychainToken.noisy
            });
        }

        // ✅ بيانات الحساب الأصلي المسبب للحظر (مقنّعة لحماية الخصوصية)
        let originalAccount = null;
        if (bannedDevice?.originalUserId) {
            const u = bannedDevice.originalUserId;
            // قناع الإيميل: ka****@gm***.com
            const maskedEmail = u.email ? (() => {
                const [local, domain] = u.email.split('@');
                if (!local || !domain) return null;
                const localMasked = local.length <= 2
                    ? local[0] + '*'
                    : local.slice(0, 2) + '*'.repeat(Math.min(local.length - 2, 4));
                const domainParts = domain.split('.');
                const domainMasked = domainParts[0].length <= 2
                    ? domainParts[0][0] + '*'
                    : domainParts[0].slice(0, 2) + '*'.repeat(Math.min(domainParts[0].length - 2, 3));
                return `${localMasked}@${domainMasked}.${domainParts.slice(1).join('.')}`;
            })() : null;

            // اسم مقنّع جزئياً (أول حرفين فقط)
            const maskedName = u.name ? (() => {
                if (u.name.length <= 2) return u.name[0] + '*';
                return u.name.slice(0, 2) + '*'.repeat(Math.min(u.name.length - 2, 4));
            })() : null;

            originalAccount = {
                maskedName,
                maskedEmail,
                halaId: u.halaId || null,
                accountCreatedAt: u.createdAt || null,
                wasSuspended: !!u.suspension?.isSuspended,
                wasBanned: !!u.bannedWords?.isBanned
            };
        }

        res.json({
            success: true,
            data: {
                banned: !!bannedDevice,
                bannedDeviceId: bannedDevice?._id.toString() || null,
                reason: bannedDevice?.reasonDetails || bannedDevice?.reason || null,
                bannedAt: bannedDevice?.createdAt || null,
                bannedBy: bannedDevice?.bannedBy || null,    // 'admin' | 'auto' | 'spam_system'
                until: bannedDevice?.until ? new Date(bannedDevice.until).toISOString() : null,   // القائمة السوداء بمدة؛ null = دائم
                blacklist: !!bannedDevice?.blacklist,   // ⛔ منع تسجيل (القائمة السوداء) لا حظر جهاز عادي — نصّ الشاشة يختلف
                originalAccount,
                canAppeal: !!bannedDevice
            }
        });
    } catch (error) {
        console.error('خطأ في فحص حظر الجهاز:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// ✅ إثراء الملف الشخصي (برج، رتبة، عيد ميلاد، VIP)
const { getZodiacSign, computeUserRank, isBirthdayToday, hasVipBadge, getVipBadgeSource } = require('../utils/profileEnrichment');

// Google Auth — iOS + Web clients
const { OAuth2Client } = require('google-auth-library');
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const googleWebClient = new OAuth2Client(process.env.GOOGLE_WEB_CLIENT_ID);
// Facebook Graph API — يُستخدم في /facebook للتحقق من access token
const FB_GRAPH = 'https://graph.facebook.com/v21.0';

// Apple Auth
const appleSignin = require('apple-signin-auth');

// Helper: استخراج IP من الطلب
const getClientIP = (req) => {
    return req.headers['x-forwarded-for']?.split(',')[0]?.trim()
        || req.headers['x-real-ip']
        || req.connection?.remoteAddress
        || req.ip
        || null;
};

// Helper: حفظ سجل تسجيل الدخول
const saveLoginRecord = async (user, req) => {
    const ip = getClientIP(req);
    const { deviceModel, platform, appVersion, city, country } = req.body;

    // موقع مستنتج من IP — يغطّي من لم يمنح إذن الموقع، ويظهر للأدمن في لوحة التحكم
    const ipLocation = buildIpLocation(ip);

    const loginEntry = {
        ip,
        country: country || ipLocation?.country || user.country,
        city: city || ipLocation?.city || user.city,
        deviceModel: deviceModel || user.deviceInfo?.deviceModel,
        platform: platform || user.deviceInfo?.platform,
        appVersion: appVersion || user.deviceInfo?.appVersion,
        loginAt: new Date()
    };

    // تحديث بيانات المستخدم + إضافة سجل الدخول (الاحتفاظ بآخر 20)
    const updateData = {
        lastLogin: new Date(),
        lastIP: ip,
        ...(ipLocation ? { ipLocation } : {}),
        $push: {
            loginHistory: {
                $each: [loginEntry],
                $slice: -20 // الاحتفاظ بآخر 20 سجل فقط
            }
        }
    };

    if (city) updateData.city = city;
    if (country) updateData.country = country;
    if (deviceModel) updateData['deviceInfo.deviceModel'] = deviceModel;
    if (platform) updateData['deviceInfo.platform'] = platform;

    // ✅ حفظ بصمة الجهاز (Anti-Abuse)
    const deviceFingerprint = req.body.deviceFingerprint || req.headers['x-device-fingerprint'];
    const deviceToken = req.body.deviceToken || req.headers['x-device-token'];
    const vendorId = req.body.vendorId || req.headers['x-vendor-id'];
    // Fingerprint debug removed — production
    if (deviceFingerprint) updateData.deviceFingerprint = deviceFingerprint;
    if (deviceToken) updateData.keychainToken = deviceToken;
    if (vendorId) updateData.vendorId = vendorId;
    if (appVersion) updateData['deviceInfo.appVersion'] = appVersion;

    await User.findByIdAndUpdate(user._id, updateData);

    // 🔁 دخول حساب حديث (≤ 90 يوماً) — هل هو بديل لحساب مقيَّد حُذف؟ (يشمل أبل/جوجل الجديد وبصمة وصلت متأخرة)
    if (!user.createdAt || Date.now() - new Date(user.createdAt).getTime() < 90 * 24 * 60 * 60 * 1000) {
        await require('../utils/restrictionCarryover').applyToUser(user._id, { deviceFingerprint, deviceToken, vendorId });
    }

    // ✅ ربط pending bans على هذا المستخدم بالـ fingerprint الجديد
    // (حالة: حُظر الجهاز قبل ما يكون له fingerprint، الآن وصلت بصمة)
    if ((deviceFingerprint || deviceToken || vendorId)) {
        try {
            const setFields = { pendingFingerprint: false };
            if (deviceFingerprint) setFields.deviceFingerprint = deviceFingerprint;
            if (deviceToken) setFields.keychainToken = deviceToken;
            if (vendorId) setFields.vendorId = vendorId;
            await BannedDevice.updateMany(
                { originalUserId: user._id, pendingFingerprint: true, blacklist: { $ne: true } },
                { $set: setFields }
            );
            // القائمة السوداء: Keychain/vendorId فقط (البصمة تتصادم)
            const { deviceFingerprint: _fp, ...noFp } = setFields;
            if (deviceToken || vendorId) {
                await BannedDevice.updateMany(
                    { originalUserId: user._id, pendingFingerprint: true, blacklist: true },
                    { $set: noFp }
                );
            }
        } catch (e) { /* fail-silent */ }
    }
};

// 🙈 حساب أخفاه صاحبه (بديل الحذف) يعود كما كان بتسجيل الدخول — لا إن كان معلّقاً أو محظوراً
// (التعليق/الحظر يضبطان isActive=false أيضاً، وفحصهما يسبق هذا في كل مسارات الدخول).
async function reactivateSelfHidden(user) {
    if (!user || user.isActive !== false || !(user.selfHidden && user.selfHidden.active)) return false;
    if ((user.suspension && user.suspension.isSuspended) || (user.bannedWords && user.bannedWords.isBanned)) return false;
    const now = new Date();
    await User.updateOne({ _id: user._id }, {
        $set: { isActive: true, 'selfHidden.active': false, 'selfHidden.reactivatedAt': now }
    });
    user.isActive = true;
    user.selfHidden.active = false;
    user.selfHidden.reactivatedAt = now;
    return true;
}

// 🙈 النسخ الجديدة (header X-Supports-Hidden-Account: 1) ترى شاشة «حسابك مخفي» بدل الاستعادة التلقائية:
//    403 ACCOUNT_HIDDEN + رمز إعادة تنشيط (15 دقيقة) لـ POST /auth/reactivate. القديمة والويب ← تعود تلقائياً.
async function respondIfSelfHidden(req, res, user) {
    if (!user || user.isActive !== false || !(user.selfHidden && user.selfHidden.active)) return false;
    if ((user.suspension && user.suspension.isSuspended) || (user.bannedWords && user.bannedWords.isBanned)) return false;
    const supports = req.get('x-supports-hidden-account') === '1' || req.body?.supportsHiddenAccount === true;
    if (!supports) return false;
    const jwt = require('jsonwebtoken');
    const reactivationToken = jwt.sign({ id: user._id, type: 'reactivate' }, process.env.JWT_SECRET, { expiresIn: '15m' });
    res.status(403).json({
        success: false,
        code: 'ACCOUNT_HIDDEN',
        message: 'حسابك مخفي',
        data: {
            reactivationToken,
            hiddenAt: user.selfHidden.at || null,
            user: {
                id: user._id,
                name: user.name,
                email: user.email,
                halaId: String(user._id),   // Hala ID في التطبيق = معرّف الحساب (لا حقل halaId في النموذج)
                profileImage: getFullUrl(user.profileImage)
            }
        }
    });
    return true;
}

// ⚠️ كان هنا مُسجِّلٌ يحظر جهازَ الموقوف تلقائياً حين يحاول الدخولَ إلى
//    حسابه الموقوف. هذا ما جعل «بعض» الموقوفين لا يستطيعون إنشاء حساب جديد
//    و«بعضهم» يستطيع — حسب من جرّب حسابه القديم أولاً. التعليق يعلّق الحساب
//    فقط؛ حظر الجهاز قرار صريح للأدمن (POST /users/:id/ban-device).
//    أُزيل ٥ سبتمبر ٢٠٢٦.

// @route   POST /api/auth/register
// @desc    تسجيل مستخدم جديد
// @access  Public
// 🕵️ مصدر الطلب: التطبيقات الأصلية لا ترسل Origin ولا UA متصفح
function signupSourceOf(req) {
    const ua = String(req.headers['user-agent'] || '');
    const platform = String(req.headers['x-app-platform'] || '').toLowerCase();
    if (req.headers.origin || /^Mozilla\//.test(ua)) return 'web';
    if (platform === 'ios' || /^DatingHala\//.test(ua)) return 'ios';
    if (platform === 'android' || /okhttp/i.test(ua)) return 'android';
    return 'unknown';
}

function buildSignupMeta(req) {
    return {
        ip: req.headers['cf-connecting-ip'] || getClientIP(req),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
        source: signupSourceOf(req),
        at: new Date()
    };
}

// 🔁 حساب جديد من المتصفح بعنوان IP جهاز محظور ← «الحسابات الجديدة» (utils/webSignupLink.js)
async function flagWebSignup(user, req, isNewUser) {
    if (!isNewUser || signupSourceOf(req) !== 'web') return;
    const ip = req.headers['cf-connecting-ip'] || getClientIP(req);
    await require('../utils/webSignupLink').flagIfBannedDeviceIp(user, ip);
}

router.post('/register', registerValidation, validate, async (req, res) => {
    try {
        const { name, email, password } = req.body;

        // 🚫 لا تسجيل بالبريد من المتصفح (١٢ نوفمبر ٢٠٢٦): المتصفح بلا معرّف جهاز يُحظر، فاستُغلّ
        //    لإنشاء حسابات إباحية متتالية من chathala.com. الويب: جوجل/أبل فقط؛ البريد من التطبيق (البصمة إلزامية).
        if (signupSourceOf(req) === 'web') {
            return res.status(403).json({
                success: false,
                message: 'إنشاء حساب بالبريد متاح من تطبيق هلا فقط. على الموقع سجّل بحساب Google أو Apple.',
                code: 'WEB_EMAIL_SIGNUP_DISABLED'
            });
        }

        // التحقق من البيانات
        if (!name || !email || !password) {
            return res.status(400).json({
                success: false,
                message: 'جميع الحقول مطلوبة'
            });
        }

        // فحص الاسم ضد الكلمات المحظورة
        const nameCheck = await checkBannedWords(name);
        if (nameCheck.hasBannedWords) {
            return res.status(400).json({
                success: false,
                message: 'الاسم يحتوي على كلمات غير مسموح بها',
                code: 'BANNED_NAME'
            });
        }

        // ✅ فحص الاسم ضد ترويج خارجي (في التسجيل — قبل وجود user document)
        const regNamePromo = detectExternalPromotion(name);
        if (regNamePromo.detected) {
            return res.status(400).json({
                success: false,
                message: 'لا يُسمح بأسماء تحوي معلومات تواصل خارجي',
                code: 'NAME_EXTERNAL_PROMO',
                categories: regNamePromo.categories
            });
        }

        // ✅ فحص الاسم ضد قائمة الأسماء المحظورة في الإعدادات
        const Settings = require('../models/Settings');
        const appSettings = await Settings.getSettings();
        const nameLower = name.trim().toLowerCase();
        const isBannedName = appSettings.bannedNames?.some(bn =>
            nameLower === bn.name || nameLower.includes(bn.name)
        );
        if (isBannedName) {
            return res.status(400).json({
                success: false,
                message: 'هذا الاسم غير مسموح به',
                code: 'BANNED_NAME'
            });
        }

        // ✅ فحص حظر الجهاز (Device Ban Check)
        const { deviceFingerprint, deviceToken, deviceInfo, vendorId } = req.body;

        // ✅ Strict Mode للنسخ ≥ 5.4 — إلزام بصمة الجهاز
        if (isStrictDeviceVersion(req) && !deviceFingerprint && !deviceToken && !vendorId) {
            return res.status(400).json({
                success: false,
                message: 'بيانات الجهاز مطلوبة لإنشاء الحساب',
                code: 'MISSING_DEVICE_INFO'
            });
        }

        if (deviceFingerprint || deviceToken || vendorId) {
            const bannedDevice = await BannedDevice.findOne({
                isActive: true,
                $or: [
                    ...(deviceFingerprint ? [{ deviceFingerprint }] : []),
                    ...(deviceToken ? [{ keychainToken: deviceToken }] : []),
                    ...(vendorId ? [{ vendorId }] : [])
                ]
            });

            if (bannedDevice) {
                // تسجيل محاولة التسجيل المرفوضة (action: register)
                bannedDevice.rejectedAttempts.push({
                    email, name, ip: getClientIP(req), action: 'register'
                });
                await bannedDevice.save();

                return res.status(403).json(blacklist.bannedResponse(bannedDevice, 'لا يمكن إنشاء حساب من هذا الجهاز'));
            }
        }

        // ⛔ القائمة السوداء بالهوية — نفس البريد من جهاز آخر أو بعد حذف الحساب
        {
            const bl = await blacklist.findByIdentity({ email });
            if (bl) {
                await blacklist.logAttempt(bl, { email, name, ip: getClientIP(req), action: 'register' });
                return res.status(403).json(blacklist.bannedResponse(bl, 'لا يمكن إنشاء حساب بهذا البريد'));
            }
        }

        // التحقق من أن البريد غير مستخدم
        const userExists = await User.findOne({ email });
        if (userExists) {
            return res.status(400).json({
                success: false,
                message: 'البريد الإلكتروني مستخدم بالفعل'
            });
        }

        // إنشاء المستخدم
        const user = await User.create({
            name,
            email,
            password,
            signupMeta: buildSignupMeta(req)
        });

        // ✅ حفظ بصمة الجهاز في سجل المستخدم
        if (deviceFingerprint || deviceToken || vendorId) {
            user.deviceFingerprint = deviceFingerprint;
            user.keychainToken = deviceToken;
            user.vendorId = vendorId;
            if (deviceInfo) user.deviceDetails = deviceInfo;
            await user.save();
        }

        // 🔁 حساب جديد لصاحب حساب مقيَّد محذوف ← تقييداته المتبقية
        await require('../utils/restrictionCarryover').applyToUser(user._id, { deviceFingerprint, deviceToken, vendorId });

        // إرجاع البيانات مع Token
        res.status(201).json({
            success: true,
            message: 'تم التسجيل بنجاح',
            data: {
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    profileImage: getFullUrl(user.profileImage) || null
                },
                token: generateToken(user._id),
                refreshToken: generateRefreshToken(user._id)
            }
        });

    } catch (error) {
        console.error('خطأ في التسجيل:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   POST /api/auth/login
// @desc    تسجيل الدخول
// @access  Public
router.post('/login', loginValidation, validate, async (req, res) => {
    try {
        const { email, password } = req.body;

        // التحقق من البيانات
        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: 'البريد الإلكتروني وكلمة المرور مطلوبة'
            });
        }

        // ✅ Strict Mode للنسخ ≥ 5.4 — إلزام بصمة الجهاز قبل أي شيء
        if (isStrictDeviceVersion(req) && !req.body.deviceFingerprint && !req.body.deviceToken && !req.body.vendorId) {
            return res.status(400).json({
                success: false,
                message: 'بيانات الجهاز مطلوبة لتسجيل الدخول',
                code: 'MISSING_DEVICE_INFO'
            });
        }

        // البحث عن المستخدم (مع كلمة المرور)
        const user = await User.findOne({ email }).select('+password');

        if (!user) {
            return res.status(401).json({
                success: false,
                message: 'البريد الإلكتروني أو كلمة المرور خاطئة'
            });
        }

        // التحقق من كلمة المرور
        const isPasswordMatch = await user.comparePassword(password);

        if (!isPasswordMatch) {
            return res.status(401).json({
                success: false,
                message: 'البريد الإلكتروني أو كلمة المرور خاطئة'
            });
        }

        // ✅ فحص حظر الجهاز عند تسجيل الدخول
        const { deviceFingerprint, deviceToken, vendorId } = req.body;

        if (deviceFingerprint || deviceToken || vendorId) {
            const bannedDevice = await BannedDevice.findOne({
                isActive: true,
                $or: [
                    ...(deviceFingerprint ? [{ deviceFingerprint }] : []),
                    ...(deviceToken ? [{ keychainToken: deviceToken }] : []),
                    ...(vendorId ? [{ vendorId }] : [])
                ]
            });

            if (bannedDevice) {
                bannedDevice.rejectedAttempts.push({
                    email, ip: getClientIP(req), action: 'login'
                });
                await bannedDevice.save();

                return res.status(403).json(blacklist.bannedResponse(bannedDevice, 'هذا الجهاز محظور من استخدام التطبيق'));
            }

            // تحديث بصمة الجهاز
            user.deviceFingerprint = deviceFingerprint;
            user.keychainToken = deviceToken;
            if (vendorId) user.vendorId = vendorId;
        }

        // ✅ فحص الحظر والتعليق قبل isActive (لأنهم يغيّرون isActive=false)
        if (user.bannedWords?.isBanned) {
            // ✅ فك الحظر تلقائياً بعد 24 ساعة
            const bannedAt = user.bannedWords.bannedAt;
            const hoursSinceBan = bannedAt ? (Date.now() - new Date(bannedAt).getTime()) / (1000 * 60 * 60) : 0;

            if (bannedAt && hoursSinceBan >= 24) {
                await User.findByIdAndUpdate(user._id, {
                    'bannedWords.isBanned': false,
                    'bannedWords.bannedAt': null,
                    'bannedWords.banReason': null,
                    'bannedWords.violations': 0,
                    'bannedWords.lastViolationDate': null,
                    isActive: true
                });
                // فُكّ الحظر — يتابع تسجيل الدخول
            } else {
                return res.status(403).json({
                    success: false,
                    message: 'تم حظر حسابك بسبب مخالفات متكررة للكلمات المحظورة. تواصل مع الإدارة',
                    code: 'ACCOUNT_BANNED',
                    data: { reason: user.bannedWords.banReason, bannedAt: user.bannedWords.bannedAt }
                });
            }
        }

        // فحص التعليق
        if (user.suspension?.isSuspended) {
            const now = new Date();
            if (user.suspension.suspendedUntil && now >= user.suspension.suspendedUntil) {
                // انتهت مدة التعليق — إلغاء تلقائي
                await User.findByIdAndUpdate(user._id, {
                    'suspension.isSuspended': false,
                    'suspension.suspendedUntil': null,
                    'suspension.reason': null,
                    isActive: true
                });
            } else {
                const untilFormatted = user.suspension.suspendedUntil
                    ? user.suspension.suspendedUntil.toLocaleDateString('ar-SA', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                    : 'غير محدد';
                // ✅ تعليق دائم (suspendedUntil = null) → احظر الجهاز تلقائيًا
                if (!user.suspension.suspendedUntil) {
                }
                return res.status(403).json({
                    success: false,
                    message: user.suspension.suspendedUntil ? `تم تعليق حسابك حتى ${untilFormatted}` : 'تم تعليق حسابك بشكل دائم',
                    code: 'ACCOUNT_SUSPENDED',
                    token: require('jsonwebtoken').sign({ id: user._id }, process.env.JWT_SECRET, { expiresIn: '1h' }),
                    user: {
                        _id: user._id,
                        name: user.name,
                        email: user.email,
                        profileImage: user.profileImage
                    },
                    data: {
                        reason: user.suspension.reason,
                        suspendedUntil: user.suspension.suspendedUntil,
                        level: user.suspension.level || 0
                    }
                });
            }
        }

        // 🙈 أخفاه صاحبه؟ النسخ الجديدة ← شاشة «حسابك مخفي»، غيرها يعود بالدخول
        if (await respondIfSelfHidden(req, res, user)) return;
        await reactivateSelfHidden(user);

        // التحقق من أن الحساب مفعل
        if (!user.isActive) {
            return res.status(401).json({
                success: false,
                message: 'الحساب غير مفعل، تواصل مع الإدارة'
            });
        }

        // تحديث آخر تسجيل دخول + حفظ السجل
        await saveLoginRecord(user, req);

        // إرجاع البيانات مع Token
        res.status(200).json({
            success: true,
            message: 'تم تسجيل الدخول بنجاح',
            data: {
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    profileImage: getFullUrl(user.profileImage),
                    lastLogin: user.lastLogin
                },
                token: generateToken(user._id),
                refreshToken: generateRefreshToken(user._id)
            }
        });

    } catch (error) {
        console.error('خطأ في تسجيل الدخول:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// Helper: تحويل المسار النسبي إلى URL كامل
const getFullUrl = (imgPath) => {
    if (!imgPath) return null;
    if (imgPath.startsWith('http')) return imgPath;
    const baseUrl = process.env.BASE_URL || 'https://matchhala.chathala.com';
    return `${baseUrl}${imgPath}`;
};

// @route   GET /api/auth/me
// @desc    الحصول على بيانات المستخدم الحالي
// @access  Private
// ══════════════════════════════════════════
// ✍️ حدّ تغيير الاسم — 5 مرات كل 30 يوماً (نافذة متحرّكة)
// ══════════════════════════════════════════
const NAME_CHANGE_WINDOW_DAYS = 30;
const NAME_CHANGE_MAX = 5;

/** تواريخ تغييرات الاسم داخل النافذة (مع ترحيل lastNameChange القديم) */
function nameChangesInWindow(user) {
    const cutoff = new Date(Date.now() - NAME_CHANGE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    let history = (user.nameChangeHistory || []).map(d => new Date(d)).filter(d => d > cutoff);
    if (history.length === 0 && user.lastNameChange) {
        const last = new Date(user.lastNameChange);
        if (last > cutoff) history = [last];
    }
    return history;
}

/** ما يحتاجه التطبيق ليُبلغ المستخدم: المستخدَم، المتبقي، ومتى تتوفر محاولة جديدة */
function nameChangeStatus(user) {
    const history = nameChangesInWindow(user);
    const used = Math.min(history.length, NAME_CHANGE_MAX);
    const remaining = Math.max(0, NAME_CHANGE_MAX - used);
    let nextAvailableAt = null;
    if (remaining === 0 && history.length > 0) {
        const oldest = Math.min(...history.map(d => d.getTime()));
        nextAvailableAt = new Date(oldest + NAME_CHANGE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    }
    return { max: NAME_CHANGE_MAX, used, remaining, windowDays: NAME_CHANGE_WINDOW_DAYS, nextAvailableAt };
}

router.get('/me', protect, async (req, res) => {
    try {
        // ✅ حفظ بصمة الجهاز من headers (لو ما وصلت من login)
        const fpFromHeader = req.headers['x-device-fingerprint'];
        const dtFromHeader = req.headers['x-device-token'];
        if (fpFromHeader || dtFromHeader) {
            const updateFields = {};
            if (fpFromHeader && !req.user.deviceFingerprint) updateFields.deviceFingerprint = fpFromHeader;
            if (dtFromHeader && !req.user.keychainToken) updateFields.keychainToken = dtFromHeader;
            if (Object.keys(updateFields).length > 0) {
                await User.findByIdAndUpdate(req.user._id, updateFields);
                // Fingerprint saved silently
            }
        }

        const userObj = req.user.toObject ? req.user.toObject() : { ...req.user };

        // ✅ تحويل profileImage إلى URL كامل
        if (userObj.profileImage) {
            userObj.profileImage = getFullUrl(userObj.profileImage);
        }

        // ✅ تحويل photos إلى مصفوفة strings (URLs كاملة)
        // الباكند يخزنها كـ objects {original, medium, thumbnail, order}
        // iOS يتوقعها كـ [String] — نرسل الـ medium أو original
        // ⚠️ photoOrders بالترتيب نفسه: حذف صورة المعرض بـ order الخادم (فيه فجوات، وorder:0 عند بعضهم) —
        //    كان التطبيق يستنتجه من الفهرس فيعود «الصورة غير موجودة» أو يحذف صورة أخرى
        if (userObj.photos && Array.isArray(userObj.photos)) {
            const pairs = userObj.photos.map(photo => {
                if (typeof photo === 'string') return { url: getFullUrl(photo), order: null };
                // photo object: استخدم medium أو original
                const imgPath = photo.medium || photo.original || photo.thumbnail;
                return { url: getFullUrl(imgPath), order: Number.isInteger(photo.order) ? photo.order : null };
            }).filter(p => p.url);
            userObj.photos = pairs.map(p => p.url);
            userObj.photoOrders = pairs.map(p => p.order);
        }

        // ✅ حقول محسوبة: برج + رتبة + عيد ميلاد + VIP + تاريخ الانضمام
        userObj.joinDate = userObj.createdAt;
        userObj.zodiacSign = getZodiacSign(userObj.birthDate);
        userObj.userRank = computeUserRank(userObj);
        userObj.isBirthdayToday = isBirthdayToday(userObj.birthDate);
        userObj.hasVipBadge = hasVipBadge(userObj);
        userObj.vipBadgeSource = getVipBadgeSource(userObj);

        // ✅ isPremium محسوب لحظياً (لا نعتمد على الحقل المخزن — قد يكون stale)
        // الـ cron الساعي يصلحها لكن قد لا يكون شغّل بعد
        const now = new Date();
        const expiresAt = userObj.premiumExpiresAt ? new Date(userObj.premiumExpiresAt) : null;
        const isPremiumValid = !!(userObj.isPremium && expiresAt && expiresAt > now);
        userObj.isPremium = isPremiumValid;
        // حقل صريح للوضوح (في حال احتاج iOS)
        userObj.premiumActive = isPremiumValid;

        res.status(200).json({
            success: true,
            data: {
                user: userObj,
                nameChange: nameChangeStatus(req.user)   // ✍️ المتبقي من تغييرات الاسم
            }
        });
    } catch (error) {
        console.error('خطأ في جلب البيانات:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});

// @route   PUT /api/auth/update-profile
// @desc    تحديث الملف الشخصي
// @access  Private
router.put('/update-profile', protect, updateProfileValidation, validate, async (req, res) => {
    try {
        const { name, email, profileImage, birthDate, gender, country, bio, defaultAvatar, interests } = req.body;

        const user = await User.findById(req.user.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // ✅ فحص قيود الأدمن على تغيير الاسم
        if (name && name !== user.name && user.restrictions?.nameBlocked) {
            if (!user.restrictions.nameBlockedUntil || user.restrictions.nameBlockedUntil > new Date()) {
                const until = user.restrictions.nameBlockedUntil
                    ? new Date(user.restrictions.nameBlockedUntil).toLocaleDateString('ar-SA')
                    : 'غير محدد';
                return res.status(403).json({
                    success: false,
                    message: `تم منعك من تغيير الاسم حتى: ${until}. السبب: ${user.restrictions.nameBlockedReason || 'مخالفة'}`,
                    code: 'NAME_BLOCKED'
                });
            } else {
                // انتهت فترة المنع — رفع القيد
                user.restrictions.nameBlocked = false;
                user.restrictions.nameBlockedUntil = null;
                user.restrictions.nameBlockedReason = null;
            }
        }

        // ✅ فحص حدّ تغيير الاسم (NAME_CHANGE_MAX مرات كل NAME_CHANGE_WINDOW_DAYS يوماً)
        if (name && name !== user.name) {
            const windowMs = NAME_CHANGE_WINDOW_DAYS * 24 * 60 * 60 * 1000;
            const history = nameChangesInWindow(user);

            if (history.length >= NAME_CHANGE_MAX) {
                // أقدم تعديل في النافذة + 30 يوم = متى تتوفر محاولة جديدة
                const oldest = new Date(Math.min(...history.map(d => d.getTime())));
                const nextAvailable = new Date(oldest.getTime() + windowMs);
                const remainingDays = Math.max(1, Math.ceil((nextAvailable - Date.now()) / (24 * 60 * 60 * 1000)));
                return res.status(429).json({
                    success: false,
                    message: `يمكنك تغيير الاسم ${NAME_CHANGE_MAX} مرات كل ${NAME_CHANGE_WINDOW_DAYS} يوم. استنفدت المحاولات — تتوفر محاولة جديدة بعد ${remainingDays} يوم`,
                    messageEn: `You can change your name ${NAME_CHANGE_MAX} times every ${NAME_CHANGE_WINDOW_DAYS} days. Limit reached — new attempt available in ${remainingDays} days`,
                    code: 'NAME_COOLDOWN',
                    remainingDays,
                    used: history.length,
                    max: NAME_CHANGE_MAX,
                    nameChange: nameChangeStatus(user)
                });
            }

            // مرّر الـ history المنظّف للأمام لاستخدامه عند الحفظ
            req._nameChangeHistory = history;
        }

        // فحص الاسم ضد الكلمات المحظورة
        if (name && name !== user.name) {
            // 🔤 قواعد الاسم (utils/nameRules): الزخرفة والإيموجي مسموحة بحدود — الرسالة تصل المستخدم كما هي
            const { nameProblem, normalizeForChecks } = require('../utils/nameRules');
            const problem = nameProblem(name);
            if (problem) {
                return res.status(400).json({ success: false, message: problem, code: 'INVALID_NAME' });
            }
            // ⚠️ الزخرفة (𝓢𝓷𝓪𝓹، ｓｎａｐ، ن‌ـــورة) قد تتهرّب من الفلاتر — الفحوص على الاسم وعلى نسخته المطبَّعة
            const nameNorm = normalizeForChecks(name);
            const nameCheck = await checkBannedWords(name);
            const nameNormCheck = nameNorm && nameNorm !== name ? await checkBannedWords(nameNorm) : { hasBannedWords: false };
            if (nameNormCheck.hasBannedWords) nameCheck.hasBannedWords = true;
            if (nameCheck.hasBannedWords) {
                return res.status(400).json({
                    success: false,
                    message: 'الاسم يحتوي على كلمات غير مسموح بها',
                    code: 'BANNED_NAME'
                });
            }

            // ✅ فحص الاسم ضد ترويج خارجي (Snap: bob, زنجي 050..., إلخ)
            // الاسم يُرفض كلياً (لا redact) لأنه field قصير وكل كلمة فيه ذات معنى
            let namePromo = detectExternalPromotion(name);
            if (!namePromo.detected && nameNorm && nameNorm !== name) namePromo = detectExternalPromotion(nameNorm);
            if (namePromo.detected) {
                await recordExternalPromoViolation(user, {
                    source: 'name',
                    categories: namePromo.categories,
                    patterns: namePromo.patterns,
                    originalText: name
                });
                return res.status(400).json({
                    success: false,
                    message: 'لا يُسمح بأسماء تحوي معلومات تواصل خارجي',
                    code: 'NAME_EXTERNAL_PROMO',
                    categories: namePromo.categories
                });
            }

            // ✅ فحص الاسم ضد قائمة الأسماء المحظورة في الإعدادات
            const Settings = require('../models/Settings');
            const appSettings = await Settings.getSettings();
            const nameLower = name.trim().toLowerCase();
            const isBannedName = appSettings.bannedNames?.some(bn =>
                nameLower === bn.name || nameLower.includes(bn.name) || (nameNorm && nameNorm.includes(bn.name))
            );
            if (isBannedName) {
                return res.status(400).json({
                    success: false,
                    message: 'هذا الاسم غير مسموح به',
                    code: 'BANNED_NAME'
                });
            }
        }

        // ⚠️ البريد الإلكتروني لا يُغيَّر من هنا — تغييره حصراً عبر
        // /change-email/request + /change-email/confirm (رمز تحقق للبريد الجديد).
        // الإصدارات القديمة من التطبيق ترسل email مع كل حفظ — نتجاهله بصمت.

        // تحديث الحقول الأساسية
        if (name && name !== user.name) {
            const oldName = user.name;
            user.name = name;
            const now = new Date();
            user.lastNameChange = now;
            // ✅ سجّل التعديل في الـ rate-limit history (تواريخ فقط)
            const cleanHistory = req._nameChangeHistory || [];
            user.nameChangeHistory = [...cleanHistory, now].slice(-NAME_CHANGE_MAX);

            // ✅ سجّل في الـ audit log التفصيلي (للأدمن)
            if (!user.nameHistory) user.nameHistory = [];
            user.nameHistory.push({
                from: oldName || '',
                to: name,
                changedAt: now,
                source: 'user',
                changedBy: null,
                reason: null
            });
            // الاحتفاظ بآخر 50 entry فقط (تجنب النمو غير المحدود)
            if (user.nameHistory.length > 50) {
                user.nameHistory = user.nameHistory.slice(-50);
            }
        }

        // تحديث حقول الملف الشخصي الجديدة
        if (profileImage !== undefined) user.profileImage = profileImage;
        if (birthDate !== undefined) user.birthDate = birthDate;
        if (gender !== undefined) user.gender = gender;
        if (country !== undefined) user.country = country;

        // ✅ فحص الكلمات المحظورة + الترويج الخارجي (Snap/Insta) على النبذة
        let bioRedactedNotice = null;
        if (bio !== undefined && bio !== user.bio) {
            // ✅ فحص قيد الأدمن: bioBlocked (حظر نبذة من الأدمن لمدة محددة)
            if (user.restrictions?.bioBlocked) {
                const until = user.restrictions.bioBlockedUntil;
                if (!until || new Date(until) > new Date()) {
                    return res.status(403).json({
                        success: false,
                        message: until
                            ? `تم تقييد تعديل نبذتك من الإدارة حتى ${new Date(until).toLocaleDateString('ar-SA')}`
                            : 'تم تقييد تعديل نبذتك من الإدارة',
                        code: 'BIO_BLOCKED_ADMIN',
                        data: {
                            until: until ? new Date(until).toISOString() : null,
                            reason: user.restrictions.bioBlockedReason || null
                        }
                    });
                }
            }
            // ✅ Phase 2: لو bio مقفول بسبب مخالفات متكررة → ارفض التعديل
            if (isBioLocked(user)) {
                const lockedUntil = user.externalPromo.bioLockedUntil;
                const hoursLeft = Math.ceil((lockedUntil.getTime() - Date.now()) / (60 * 60 * 1000));
                return res.status(403).json({
                    success: false,
                    message: `تم تقييد تعديل النبذة لمدة ${hoursLeft} ساعة بسبب محاولات متكررة لمشاركة حسابات خارجية`,
                    code: 'BIO_LOCKED_PROMO',
                    lockedUntil
                });
            }

            let trimmedBio = (bio || '').trim();
            if (trimmedBio.length > 0) {
                // 1. فحص كلمات محظورة (يرفض الحفظ)
                const bioCheck = await checkBannedWords(trimmedBio);
                if (bioCheck.hasBannedWords) {
                    return res.status(400).json({
                        success: false,
                        message: 'النبذة تحتوي على كلمات غير مسموح بها',
                        code: 'BANNED_BIO',
                        words: bioCheck.matchedWords || []
                    });
                }

                // 2. فحص ترويج خارجي (Snap/Insta/...) — auto-redact + record violation
                const promo = detectExternalPromotion(trimmedBio);
                const originalBio = trimmedBio;
                if (promo.detected) {
                    trimmedBio = promo.redacted;
                    const violationResult = await recordExternalPromoViolation(user, {
                        source: 'bio',
                        categories: promo.categories,
                        patterns: promo.patterns,
                        originalText: originalBio
                    });
                    bioRedactedNotice = {
                        message: violationResult.message
                            || 'تم حذف معلومات تواصل خارجي من نبذتك',
                        categories: promo.categories,
                        violations: violationResult.violations,
                        threshold: violationResult.threshold,
                        lockApplied: violationResult.lockApplied,
                        suspended: violationResult.suspended
                    };
                }
            }
            user.bio = trimmedBio;
        }

        if (interests !== undefined) user.interests = interests;

        // دعم الصور الافتراضية (avatar_1 إلى avatar_13)
        if (defaultAvatar) {
            // ✅ فحص قيود الأدمن على تغيير الصورة
            if (user.restrictions?.photoBlocked) {
                if (!user.restrictions.photoBlockedUntil || user.restrictions.photoBlockedUntil > new Date()) {
                    const until = user.restrictions.photoBlockedUntil
                        ? new Date(user.restrictions.photoBlockedUntil).toLocaleDateString('ar-SA')
                        : 'غير محدد';
                    return res.status(403).json({
                        success: false,
                        message: `تم منعك من تغيير الصورة حتى: ${until}. السبب: ${user.restrictions.photoBlockedReason || 'مخالفة'}`,
                        code: 'PHOTO_BLOCKED'
                    });
                } else {
                    user.restrictions.photoBlocked = false;
                    user.restrictions.photoBlockedUntil = null;
                    user.restrictions.photoBlockedReason = null;
                    await user.save();
                }
            }

            // ✅ الصور الافتراضية — بدون cooldown (مسموح دائماً)
            const validAvatars = Array.from({ length: 29 }, (_, i) => `avatar_${i + 1}`);
            if (validAvatars.includes(defaultAvatar)) {
                user.profileImage = `/uploads/defaults/${defaultAvatar}.jpg`;
                // لا نحدّث lastPhotoChange — cooldown فقط لرفع صور جديدة
            }
        }

        await user.save();

        // تحويل الصور لـ URLs كاملة
        const userObj = user.toObject ? user.toObject() : { ...user._doc };
        if (userObj.profileImage) {
            userObj.profileImage = getFullUrl(userObj.profileImage);
        }
        if (userObj.photos && Array.isArray(userObj.photos)) {
            userObj.photos = userObj.photos.map(photo => {
                if (typeof photo === 'string') return getFullUrl(photo);
                const imgPath = photo.medium || photo.original || photo.thumbnail;
                return getFullUrl(imgPath);
            }).filter(Boolean);
        }

        res.status(200).json({
            success: true,
            message: 'تم تحديث البيانات بنجاح',
            data: {
                user: userObj,
                bioRedacted: bioRedactedNotice,  // ✅ {message, categories} لو تمّ حذف ترويج خارجي
                nameChange: nameChangeStatus(user),  // ✍️ المتبقي بعد هذا الحفظ
                nameChanged: !!req._nameChangeHistory   // هل تغيّر الاسم في هذا الطلب؟
            }
        });

    } catch (error) {
        console.error('خطأ في التحديث:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   PUT /api/auth/change-password
// @desc    تغيير كلمة المرور
// @access  Private
router.put('/change-password', protect, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;

        // التحقق من البيانات
        if (!currentPassword || !newPassword) {
            return res.status(400).json({
                success: false,
                message: 'كلمة المرور الحالية والجديدة مطلوبة'
            });
        }

        // التحقق من طول كلمة المرور الجديدة
        if (newPassword.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل'
            });
        }

        const user = await User.findById(req.user.id).select('+password');

        // التحقق من كلمة المرور الحالية
        const isMatch = await user.comparePassword(currentPassword);
        if (!isMatch) {
            return res.status(400).json({
                success: false,
                message: 'كلمة المرور الحالية غير صحيحة'
            });
        }

        // تحديث كلمة المرور
        user.password = newPassword;
        await user.save();

        res.status(200).json({
            success: true,
            message: 'تم تغيير كلمة المرور بنجاح'
        });

    } catch (error) {
        console.error('خطأ في تغيير كلمة المرور:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   POST /api/auth/forgot-password
// @desc    طلب إعادة تعيين كلمة المرور (إرسال رمز التحقق)
// @access  Public
router.post('/forgot-password', async (req, res) => {
    try {
        const { email } = req.body;

        // التحقق من البيانات
        if (!email) {
            return res.status(400).json({
                success: false,
                message: 'البريد الإلكتروني مطلوب'
            });
        }

        // البحث عن المستخدم
        const user = await User.findOne({ email });

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'لا يوجد مستخدم بهذا البريد الإلكتروني'
            });
        }

        // توليد رمز إعادة التعيين
        const resetToken = user.generateResetToken();
        await user.save();

        // إرسال البريد الإلكتروني
        // ✅ الزر رابط مباشر لصفحة التغيير على الموقع والرمز مُعبّأ (كان يفتح
        //    /download فيضيع المستخدم). على الآيفون الرابط نفسه Universal Link
        //    يفتح التطبيق على شاشة الرمز. الرمز صالح ١٠ دقائق وموجود في البريد أصلاً.
        const resetUrl = `${EMAIL_SITE_URL}/forgot-password?email=${encodeURIComponent(user.email)}&code=${encodeURIComponent(resetToken)}`;
        const { html, text } = renderCodeEmail({
            title: 'إعادة تعيين كلمة المرور',
            name: user.name,
            intro: 'لقد تلقينا طلباً لإعادة تعيين كلمة المرور الخاصة بحسابك.',
            code: resetToken,
            recipient: user.email,
            warning: 'إذا لم تطلب إعادة تعيين كلمة المرور، تجاهل هذه الرسالة ولا تشارك الرمز مع أحد.',
            ctaUrl: resetUrl,
            ctaText: 'تغيير كلمة المرور'
        });

        await sendEmail({
            email: user.email,
            subject: 'إعادة تعيين كلمة المرور',
            message: text,
            html
        });

        res.status(200).json({
            success: true,
            message: 'تم إرسال رمز إعادة تعيين كلمة المرور إلى بريدك الإلكتروني'
        });

    } catch (error) {
        console.error('خطأ في طلب إعادة تعيين كلمة المرور:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في إرسال البريد الإلكتروني',
            error: error.message
        });
    }
});

// @route   POST /api/auth/reset-password
// @desc    إعادة تعيين كلمة المرور باستخدام الرمز
// @access  Public
router.post('/reset-password', async (req, res) => {
    try {
        const { email, resetToken, newPassword } = req.body;

        // التحقق من البيانات
        if (!email || !resetToken || !newPassword) {
            return res.status(400).json({
                success: false,
                message: 'جميع الحقول مطلوبة'
            });
        }

        // التحقق من طول كلمة المرور
        if (newPassword.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل'
            });
        }

        // تشفير الرمز للمقارنة
        const hashedToken = crypto
            .createHash('sha256')
            .update(resetToken)
            .digest('hex');

        // البحث عن المستخدم بالبريد والرمز والتأكد من صلاحية الرمز
        const user = await User.findOne({
            email,
            resetPasswordToken: hashedToken,
            resetPasswordExpire: { $gt: Date.now() }
        }).select('+resetPasswordToken +resetPasswordExpire');

        if (!user) {
            return res.status(400).json({
                success: false,
                message: 'رمز التحقق غير صحيح أو منتهي الصلاحية'
            });
        }

        // تحديث كلمة المرور
        user.password = newPassword;
        user.resetPasswordToken = undefined;
        user.resetPasswordExpire = undefined;
        await user.save();

        res.status(200).json({
            success: true,
            message: 'تم إعادة تعيين كلمة المرور بنجاح'
        });

    } catch (error) {
        console.error('خطأ في إعادة تعيين كلمة المرور:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   POST /api/auth/change-email/request
// @desc    طلب تغيير البريد الإلكتروني (إرسال رمز تحقق للبريد الجديد)
// @access  Private
router.post('/change-email/request', protect, async (req, res) => {
    try {
        const { newEmail, password } = req.body;

        if (!newEmail || !password) {
            return res.status(400).json({
                success: false,
                message: 'البريد الإلكتروني الجديد وكلمة المرور مطلوبان'
            });
        }

        const email = String(newEmail).trim().toLowerCase();
        if (!/^\S+@\S+\.\S+$/.test(email)) {
            return res.status(400).json({
                success: false,
                message: 'البريد الإلكتروني غير صالح'
            });
        }

        const user = await User.findById(req.user.id)
            .select('+password +emailChangeExpire');

        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // حسابات Google/Apple/Facebook بريدها مربوط بمزوّد الدخول — لا يُغيَّر من هنا
        if (user.authProvider && user.authProvider !== 'app') {
            return res.status(403).json({
                success: false,
                message: 'حسابك مسجّل عبر مزوّد خارجي (Google/Apple)، لا يمكن تغيير بريده من التطبيق',
                code: 'SOCIAL_ACCOUNT_EMAIL'
            });
        }

        // التحقق من كلمة المرور (تأكيد هوية صاحب الحساب)
        if (!user.password || !(await user.comparePassword(password))) {
            return res.status(401).json({
                success: false,
                message: 'كلمة المرور غير صحيحة',
                code: 'WRONG_PASSWORD'
            });
        }

        if (email === user.email) {
            return res.status(400).json({
                success: false,
                message: 'هذا هو بريدك الحالي بالفعل'
            });
        }

        // تهدئة: طلب واحد كل 60 ثانية (الرمز صالح 10 دقائق)
        if (user.emailChangeExpire) {
            const requestedAt = new Date(user.emailChangeExpire).getTime() - 10 * 60 * 1000;
            if (Date.now() - requestedAt < 60 * 1000) {
                return res.status(429).json({
                    success: false,
                    message: 'انتظر دقيقة قبل طلب رمز جديد',
                    code: 'EMAIL_CHANGE_COOLDOWN'
                });
            }
        }

        // التأكد من عدم استخدام البريد الجديد
        const emailExists = await User.findOne({ email });
        if (emailExists) {
            return res.status(400).json({
                success: false,
                message: 'البريد الإلكتروني مستخدم بالفعل'
            });
        }

        // توليد رمز 6 أرقام (نفس نمط إعادة تعيين كلمة المرور)
        const code = Math.floor(100000 + Math.random() * 900000).toString();
        user.pendingEmail = email;
        user.emailChangeToken = crypto.createHash('sha256').update(code).digest('hex');
        user.emailChangeExpire = Date.now() + 10 * 60 * 1000;
        await user.save();

        const { html, text } = renderCodeEmail({
            title: 'تأكيد البريد الإلكتروني الجديد',
            name: user.name,
            intro: 'تلقينا طلباً لتغيير البريد الإلكتروني لحسابك إلى هذا العنوان.',
            code,
            recipient: email,
            warning: 'إذا لم تطلب تغيير البريد الإلكتروني، تجاهل هذه الرسالة ولا تشارك الرمز مع أحد.'
        });

        await sendEmail({
            email,
            subject: 'تأكيد البريد الإلكتروني الجديد',
            message: text,
            html
        });

        res.json({
            success: true,
            message: 'تم إرسال رمز التحقق إلى البريد الإلكتروني الجديد'
        });
    } catch (error) {
        console.error('خطأ في طلب تغيير البريد الإلكتروني:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في إرسال البريد الإلكتروني'
        });
    }
});

// @route   POST /api/auth/change-email/confirm
// @desc    تأكيد تغيير البريد الإلكتروني بالرمز المرسَل
// @access  Private
router.post('/change-email/confirm', protect, async (req, res) => {
    try {
        const { code } = req.body;

        if (!code) {
            return res.status(400).json({
                success: false,
                message: 'رمز التحقق مطلوب'
            });
        }

        const hashedToken = crypto.createHash('sha256').update(String(code).trim()).digest('hex');

        const user = await User.findOne({
            _id: req.user.id,
            emailChangeToken: hashedToken,
            emailChangeExpire: { $gt: Date.now() }
        }).select('+pendingEmail +emailChangeToken +emailChangeExpire');

        if (!user || !user.pendingEmail) {
            return res.status(400).json({
                success: false,
                message: 'رمز التحقق غير صحيح أو منتهي الصلاحية'
            });
        }

        // إعادة فحص التكرار (قد يكون أحد سجّل بالبريد نفسه خلال الدقائق العشر)
        const emailExists = await User.findOne({ email: user.pendingEmail });
        if (emailExists) {
            user.pendingEmail = undefined;
            user.emailChangeToken = undefined;
            user.emailChangeExpire = undefined;
            await user.save();
            return res.status(400).json({
                success: false,
                message: 'البريد الإلكتروني مستخدم بالفعل'
            });
        }

        user.email = user.pendingEmail;
        user.pendingEmail = undefined;
        user.emailChangeToken = undefined;
        user.emailChangeExpire = undefined;
        await user.save();

        res.json({
            success: true,
            message: 'تم تغيير البريد الإلكتروني بنجاح',
            data: { email: user.email }
        });
    } catch (error) {
        console.error('خطأ في تأكيد تغيير البريد الإلكتروني:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});

// @route   PUT /api/auth/upload-profile-image
// @desc    رفع صورة الملف الشخصي
// @access  Private
router.put('/upload-profile-image', protect, upload.single('profileImage'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: 'لم يتم رفع أي صورة'
            });
        }

        const user = await User.findById(req.user.id);

        if (!user) {
            fs.unlinkSync(req.file.path);
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // ✅ فحص قيود الأدمن على تغيير الصورة
        if (user.restrictions?.photoBlocked) {
            if (!user.restrictions.photoBlockedUntil || user.restrictions.photoBlockedUntil > new Date()) {
                fs.unlinkSync(req.file.path);
                const until = user.restrictions.photoBlockedUntil
                    ? new Date(user.restrictions.photoBlockedUntil).toLocaleDateString('ar-SA')
                    : 'غير محدد';
                return res.status(403).json({
                    success: false,
                    message: `تم منعك من تغيير الصورة حتى: ${until}. السبب: ${user.restrictions.photoBlockedReason || 'مخالفة'}`,
                    code: 'PHOTO_BLOCKED'
                });
            } else {
                user.restrictions.photoBlocked = false;
                user.restrictions.photoBlockedUntil = null;
                user.restrictions.photoBlockedReason = null;
                await user.save();
            }
        }

        // ✅ cooldown قصير لمنع spam (60 ثانية بين التغييرات)
        // (تم إلغاء الحد الطويل 24 ساعة — كان يزعج المستخدمين)
        if (user.lastPhotoChange) {
            const secondsSinceChange = (Date.now() - new Date(user.lastPhotoChange).getTime()) / 1000;
            const MIN_INTERVAL_SECONDS = 60;
            if (secondsSinceChange < MIN_INTERVAL_SECONDS) {
                fs.unlinkSync(req.file.path);
                const remainingSeconds = Math.ceil(MIN_INTERVAL_SECONDS - secondsSinceChange);
                return res.status(429).json({
                    success: false,
                    message: `انتظر ${remainingSeconds} ثانية قبل تغيير الصورة مجدداً`,
                    messageEn: `Please wait ${remainingSeconds} seconds before changing photo again`,
                    code: 'PHOTO_COOLDOWN',
                    remainingSeconds
                });
            }
        }

        // 🛡️ كشف العُري على خادمنا (utils/nudity) — المكشوف يُمنع ويُحفظ للمراجعة
        const nudity = await require('../utils/nudity').blockIfNude({
            filePath: req.file.path, userId: user._id, source: 'profile', ...nudityWarnOptions(req)
        });
        if (nudity && !nudity.published) return res.status(nudity.status).json(nudity.body);

        // معالجة الصورة بأحجام متعددة (thumb, medium, original)
        const processed = await processImage(req.file.path, { prefix: 'profile' });
        if (nudity?.published) markPublishedAfterWarning(nudity.blockedImageId, processed.original);

        // حذف النسخ القديمة (thumb/medium/original)
        if (user.photos && user.photos.length > 0) {
            const mainPhoto = user.photos.find(p => p.order === 0);
            if (mainPhoto) {
                for (const size of ['thumbnail', 'medium', 'original']) {
                    if (mainPhoto[size]) {
                        const oldPath = path.join(__dirname, '..', mainPhoto[size]);
                        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
                    }
                }
            }
        }
        // ✅ الصورة القديمة تُؤرشف لا تُحذف — كانت تُمحى فينكر المستخدم
        // صورته السابقة ولا يبقى دليل عند البلاغ عليها
        if (user.profileImage) {
            const { archivePhoto } = require('../utils/photoHistory');
            archivePhoto(user, user.profileImage, { reason: 'user_replaced' });
        }

        // ✅ تحديث profileImage فقط (بدون تكرار في photos[])
        user.profileImage = processed.original;

        // إزالة الصورة الرئيسية من photos[] لو موجودة (منع التكرار)
        if (user.photos && user.photos.length > 0) {
            user.photos = user.photos.filter(p => p.order !== 0);
        }

        // ✅ تسجيل وقت تغيير الصورة
        user.lastPhotoChange = new Date();

        await user.save();

        res.status(200).json({
            success: true,
            message: 'تم رفع الصورة بنجاح',
            data: {
                profileImage: processed.original,
                photos: {
                    thumbnail: processed.thumbnail,
                    medium: processed.medium,
                    original: processed.original
                },
                user
            }
        });

    } catch (error) {
        if (req.file && fs.existsSync(req.file.path)) {
            fs.unlinkSync(req.file.path);
        }

        console.error('خطأ في رفع الصورة:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'خطأ في السيرفر'
        });
    }
});

// ══════════════════════════════════════════════════════════
// @route   DELETE /api/auth/profile-image
// @desc    حذف الصورة الشخصية (المستخدم نفسه) — تُنقل لمجلد محمي بدل الحذف النهائي
// @access  Private
// ══════════════════════════════════════════════════════════
router.delete('/profile-image', protect, async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // فحص قيود الأدمن
        if (user.restrictions?.photoBlocked) {
            if (!user.restrictions.photoBlockedUntil || user.restrictions.photoBlockedUntil > new Date()) {
                const until = user.restrictions.photoBlockedUntil
                    ? new Date(user.restrictions.photoBlockedUntil).toLocaleDateString('ar-SA')
                    : 'غير محدد';
                return res.status(403).json({
                    success: false,
                    message: `تم منعك من تغيير الصورة حتى: ${until}. السبب: ${user.restrictions.photoBlockedReason || 'مخالفة'}`,
                    code: 'PHOTO_BLOCKED'
                });
            }
        }

        if (!user.profileImage) {
            return res.json({ success: true, message: 'لا توجد صورة لحذفها', data: { profileImage: null } });
        }

        const oldImage = user.profileImage;

        // ✅ تُؤرشف بدل الحذف — الحذف من المستخدم نفسه ليس مخالفة، لكنه
        // أشيع طريقة للتنصّل من صورة بُلِّغ عنها
        const { archivePhoto } = require('../utils/photoHistory');
        archivePhoto(user, oldImage, { reason: 'user_deleted' });

        user.profileImage = null;
        user.lastPhotoChange = new Date();
        await user.save();

        res.json({
            success: true,
            message: 'تم حذف الصورة الشخصية',
            data: {
                profileImage: null,
                user
            }
        });
    } catch (error) {
        console.error('خطأ في حذف الصورة الشخصية:', error);
        res.status(500).json({ success: false, message: error.message || 'خطأ في السيرفر' });
    }
});

// ══════════════════════════════════════════════════════════
// @route   POST /api/auth/upload-gallery-photo
// @desc    رفع صورة إضافية للمعرض (مشتركين فقط — حد 5 صور)
// @access  Private (Premium)
// ══════════════════════════════════════════════════════════
router.post('/upload-gallery-photo', protect, upload.single('galleryPhoto'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'لم يتم رفع أي صورة' });
        }

        const user = await User.findById(req.user.id);
        if (!user) {
            fs.unlinkSync(req.file.path);
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // ✅ فحص الاشتراك
        if (!user.isPremium) {
            fs.unlinkSync(req.file.path);
            return res.status(403).json({
                success: false,
                message: 'إضافة صور إضافية متاحة للمشتركين فقط',
                code: 'PREMIUM_REQUIRED'
            });
        }

        // ✅ فحص الحد الأقصى (5 صور إضافية + 1 رئيسية = 6)
        const MAX_GALLERY = 5;
        const currentGallery = (user.photos || []).filter(p => p.order > 0);
        if (currentGallery.length >= MAX_GALLERY) {
            fs.unlinkSync(req.file.path);
            return res.status(400).json({
                success: false,
                message: `الحد الأقصى ${MAX_GALLERY} صور إضافية`,
                code: 'MAX_PHOTOS'
            });
        }

        // ✅ فحص قيود الأدمن
        if (user.restrictions?.photoBlocked) {
            if (!user.restrictions.photoBlockedUntil || user.restrictions.photoBlockedUntil > new Date()) {
                fs.unlinkSync(req.file.path);
                return res.status(403).json({ success: false, message: 'تم منعك من رفع الصور', code: 'PHOTO_BLOCKED' });
            }
        }

        // 🛡️ كشف العُري على خادمنا (utils/nudity)
        const nudity = await require('../utils/nudity').blockIfNude({
            filePath: req.file.path, userId: user._id, source: 'gallery', ...nudityWarnOptions(req)
        });
        if (nudity && !nudity.published) return res.status(nudity.status).json(nudity.body);

        // معالجة الصورة
        const processed = await processImage(req.file.path, { prefix: 'gallery' });
        if (nudity?.published) markPublishedAfterWarning(nudity.blockedImageId, processed.original);

        // إضافة الصورة بالترتيب التالي
        const nextOrder = currentGallery.length > 0
            ? Math.max(...currentGallery.map(p => p.order)) + 1
            : 1;

        if (!user.photos) user.photos = [];
        user.photos.push({
            original: processed.original,
            medium: processed.medium,
            thumbnail: processed.thumbnail,
            order: nextOrder
        });

        await user.save();

        res.status(201).json({
            success: true,
            message: 'تم إضافة الصورة للمعرض',
            data: {
                photo: { original: processed.original, medium: processed.medium, thumbnail: processed.thumbnail, order: nextOrder },
                totalPhotos: user.photos.length,
                user
            }
        });

    } catch (error) {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        console.error('خطأ في رفع صورة المعرض:', error);
        res.status(500).json({ success: false, message: error.message || 'خطأ في السيرفر' });
    }
});

// @route   PUT /api/auth/gallery-photos/order  { photos: [روابط المعرض كما في /auth/me بالترتيب الجديد] }
// @desc    🖼️ ترتيب صور المعرض بالسحب (٩ ديسمبر ٢٠٢٦). يعيد ترقيم order إلى 1…n ويرتّب المصفوفة نفسها
//          (الملف يعرضها بترتيب المصفوفة والاكتشاف بـ order). الروابط لا الأرقام: order فيه تكرار وفجوات قديمة.
//          ⚠️ يجب أن تطابق القائمة صور المعرض كلها — وإلا 409 (تغيّر المعرض من جهاز آخر) ولا شيء يُحفظ.
//          ما order فيه ليس عدداً > 0 لا يعرضه التطبيق في المعرض (يعدّه الرئيسية) — يبقى أولاً كما هو.
router.put('/gallery-photos/order', protect, async (req, res) => {
    try {
        const wanted = Array.isArray(req.body?.photos) ? req.body.photos.map(String) : null;
        if (!wanted || !wanted.length || wanted.length > 20) {
            return res.status(400).json({ success: false, code: 'PHOTO_ORDER_INVALID', message: 'قائمة الصور غير صالحة' });
        }
        const user = await User.findById(req.user.id).select('photos');
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });

        const pathOf = (u) => { try { return decodeURIComponent(new URL(u, 'http://x').pathname); } catch { return u; } };
        const all = user.photos || [];
        const isGallery = (ph) => Number.isInteger(ph.order) && ph.order > 0;
        const fixed = all.filter(ph => !isGallery(ph));
        const photos = all.filter(isGallery);
        const used = new Set();
        const next = [];
        for (const url of wanted) {
            const p = pathOf(url);
            const idx = photos.findIndex((ph, i) => !used.has(i)
                && ['medium', 'original', 'thumbnail'].some(k => ph[k] && pathOf(ph[k]) === p));
            if (idx === -1) break;
            used.add(idx);
            next.push(photos[idx]);
        }
        if (next.length !== wanted.length || next.length !== photos.length) {
            return res.status(409).json({ success: false, code: 'PHOTO_ORDER_STALE', message: 'تغيّر المعرض — أعد المحاولة' });
        }
        next.forEach((ph, i) => { ph.order = i + 1; });
        user.photos = [...fixed, ...next];
        await user.save();
        res.json({ success: true, data: { photoOrders: next.map(ph => ph.order) } });
    } catch (error) {
        console.error('خطأ في ترتيب صور المعرض:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   DELETE /api/auth/gallery-photo/:order
// @desc    حذف صورة من المعرض
// @access  Private
router.delete('/gallery-photo/:order', protect, async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });

        const order = parseInt(req.params.order);
        if (order === 0) return res.status(400).json({ success: false, message: 'لا يمكن حذف الصورة الرئيسية من هنا' });

        const photoIndex = (user.photos || []).findIndex(p => p.order === order);
        if (photoIndex === -1) return res.status(404).json({ success: false, message: 'الصورة غير موجودة' });

        // حذف الملفات
        const photo = user.photos[photoIndex];
        for (const size of ['thumbnail', 'medium', 'original']) {
            if (photo[size]) {
                const filePath = path.join(__dirname, '..', photo[size]);
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
            }
        }

        user.photos.splice(photoIndex, 1);
        await user.save();

        res.json({
            success: true,
            message: 'تم حذف الصورة',
            data: { totalPhotos: user.photos.length }
        });

    } catch (error) {
        console.error('خطأ في حذف صورة المعرض:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   POST /api/auth/reset-account
// @desc    إعادة تعيين الحساب (مستويات متعددة)
// @access  Private
router.post('/reset-account', protect, async (req, res) => {
    try {
        const { level, password } = req.body;
        // level: "chats" | "profile" | "full"

        if (!['chats', 'profile', 'full'].includes(level)) {
            return res.status(400).json({
                success: false,
                message: 'مستوى إعادة التعيين غير صالح'
            });
        }

        const user = await User.findById(req.user.id).select('+password');
        if (!user) {
            return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        }

        // التحقق من كلمة المرور (لمستخدمي app)
        if (user.authProvider === 'app') {
            if (!password) {
                return res.status(400).json({
                    success: false,
                    message: 'كلمة المرور مطلوبة لتأكيد إعادة التعيين'
                });
            }
            const isMatch = await user.comparePassword(password);
            if (!isMatch) {
                // ✅ 400 بدل 401 لمنع iOS interceptor من retry auto token refresh
                return res.status(400).json({
                    success: false,
                    code: 'WRONG_PASSWORD',
                    message: 'كلمة المرور غير صحيحة'
                });
            }
        }

        const results = { level };

        // ── مسح المحادثات ──
        // ✅ إخفاء أحادي الجانب: تختفي عند المستخدم فقط، تبقى عند الطرف الآخر
        if (level === 'chats' || level === 'full') {
            const hideResult = await Conversation.updateMany(
                {
                    participants: req.user.id,
                    'hiddenFor.user': { $ne: req.user.id }
                },
                {
                    $push: { hiddenFor: { user: req.user.id, hiddenAt: new Date(), reason: 'user_reset' } }
                }
            );

            results.hiddenConversations = hideResult.modifiedCount;
        }

        // ── إعادة تعيين الملف الشخصي ──
        if (level === 'profile' || level === 'full') {
            // حذف صورة الملف الشخصي
            if (user.profileImage && !user.profileImage.includes('/defaults/')) {
                const imagePath = path.join(__dirname, '..', user.profileImage);
                if (fs.existsSync(imagePath)) fs.unlinkSync(imagePath);
            }
            // حذف صور الألبوم
            if (user.photos && user.photos.length > 0) {
                for (const photo of user.photos) {
                    for (const size of ['thumbnail', 'medium', 'original']) {
                        if (photo[size]) {
                            const photoPath = path.join(__dirname, '..', photo[size]);
                            if (fs.existsSync(photoPath)) fs.unlinkSync(photoPath);
                        }
                    }
                }
            }

            user.profileImage = null;
            user.photos = [];
            user.bio = null;
            user.gender = null;
            user.birthDate = null;
            user.country = null;
            user.lastPhotoChange = null;
            user.lastNameChange = null;
            user.nameChangeHistory = [];

            results.profileReset = true;
        }

        // ── إعادة تعيين كامل (إضافي) ──
        if (level === 'full') {
            // إلغاء التوثيق
            user.verification = {
                isVerified: false,
                selfieUrl: null,
                status: 'none',
                submittedAt: null,
                reviewedAt: null
            };

            // إعادة تعيين Premium (لا نلغي من Apple — فقط نمسح من السيرفر)
            user.isPremium = false;
            user.premiumPlan = null;
            user.premiumExpiresAt = null;
            user.subscriptionTransactionId = null;
            user.subscriptionOriginalTransactionId = null;

            // إعادة تعيين البيانات الأخرى
            user.stealthMode = false;
            user.blockedUsers = [];
            user.mutedConversations = [];
            user.superLikes = { daily: 0, lastReset: new Date() };
            user.bannedWords = { violations: 0, isBanned: false, bannedAt: null, banReason: null };

            results.fullReset = true;
        }

        await user.save();

        res.json({
            success: true,
            message: level === 'chats'
                ? 'تم مسح جميع المحادثات بنجاح'
                : level === 'profile'
                    ? 'تم إعادة تعيين الملف الشخصي بنجاح'
                    : 'تم إعادة تعيين الحساب بالكامل',
            data: results
        });

    } catch (error) {
        console.error('خطأ في إعادة تعيين الحساب:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   POST /api/auth/reactivate
// @desc    إعادة تنشيط حساب مخفي من شاشة «حسابك مخفي» — { reactivationToken } ← ردّ دخول عادي
// @access  Public (الرمز من ردّ ACCOUNT_HIDDEN بعد التحقق من الهوية)
router.post('/reactivate', async (req, res) => {
    try {
        const jwt = require('jsonwebtoken');
        let decoded;
        try {
            decoded = jwt.verify(String(req.body.reactivationToken || ''), process.env.JWT_SECRET);
        } catch (_) {
            return res.status(401).json({ success: false, code: 'REACTIVATION_EXPIRED', message: 'انتهت صلاحية الطلب، سجّل الدخول من جديد' });
        }
        if (decoded.type !== 'reactivate') {
            return res.status(401).json({ success: false, message: 'غير مصرح' });
        }
        const user = await User.findById(decoded.id);
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });

        await reactivateSelfHidden(user);
        if (!user.isActive) {
            return res.status(403).json({ success: false, message: 'لا يمكن تنشيط هذا الحساب، تواصل مع الدعم' });
        }
        await saveLoginRecord(user, req);

        res.json({
            success: true,
            message: 'عاد حسابك كما كان',
            data: {
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    profileImage: getFullUrl(user.profileImage),
                    lastLogin: user.lastLogin
                },
                token: generateToken(user._id),
                refreshToken: generateRefreshToken(user._id)
            }
        });
    } catch (error) {
        console.error('خطأ في إعادة التنشيط:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   POST /api/auth/hide-account
// @desc    إخفاء الحساب بالكامل (بديل الحذف): لا يظهر في أي مكان، لا إشعارات، والطرف الآخر يرى «حساب غير متاح».
//          يعود كما كان (المحادثات والتطابقات والاشتراك) بتسجيل الدخول. التقييدات السارية تبقى عليه.
// @access  Private
router.post('/hide-account', protect, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('name email profileImage isActive suspension bannedWords selfHidden');
        if (!user) return res.status(404).json({ success: false, message: 'المستخدم غير موجود' });
        if ((user.suspension && user.suspension.isSuspended) || (user.bannedWords && user.bannedWords.isBanned)) {
            return res.status(400).json({ success: false, code: 'ACCOUNT_RESTRICTED', message: 'لا يمكن إخفاء حساب موقوف' });
        }

        // updateOne يمرّ على hooks حالة الحساب ← سوكت partner:account-state لكل من يحادثه
        await User.updateOne({ _id: user._id }, {
            $set: {
                isActive: false,
                isOnline: false,
                'selfHidden.active': true,
                'selfHidden.at': new Date(),
                deviceToken: null,
                fcmToken: null
            }
        });

        // نفس بيانات ACCOUNT_HIDDEN ← التطبيق يعرض «حسابك مخفي» مباشرة بدل صفحة الدخول
        const jwt = require('jsonwebtoken');
        const hiddenAt = new Date();
        res.json({
            success: true,
            message: 'أُخفي حسابك. سجّل الدخول في أي وقت ليعود كما كان.',
            data: {
                reactivationToken: jwt.sign({ id: user._id, type: 'reactivate' }, process.env.JWT_SECRET, { expiresIn: '15m' }),
                hiddenAt,
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    halaId: String(user._id),
                    profileImage: getFullUrl(user.profileImage)
                }
            }
        });
    } catch (error) {
        console.error('خطأ في إخفاء الحساب:', error);
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   GET /api/auth/delete-account/carryover
// @desc    التقييدات السارية التي ستنتقل لأي حساب جديد إن حذف حسابه — لتنبيه شاشة الحذف
// @access  Private
router.get('/delete-account/carryover', protect, async (req, res) => {
    try {
        const u = await User.findById(req.user.id)
            .select('restrictions hidden suspension storyBan bannedWords warnings externalPromo')
            .lean();
        const items = require('../utils/restrictionCarryover').pendingCarryoverSummary(u);
        res.json({
            success: true,
            data: {
                willCarry: items.length > 0,
                items,
                message: items.length > 0
                    ? 'على حسابك تقييدات سارية مرتبطة بحسابك وجهازك. حذف الحساب أو إخفاؤه لا يلغيها: إن أنشأت حساباً جديداً من هذا الجهاز أو بنفس البريد أو حساب أبل/جوجل ستنتقل إليه حتى موعد انتهائها.'
                    : ''
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'خطأ في السيرفر' });
    }
});

// @route   DELETE /api/auth/delete-account
// @desc    حذف حساب المستخدم
// @access  Private
router.delete('/delete-account', protect, async (req, res) => {
    try {
        const { password } = req.body;

        const user = await User.findById(req.user.id).select('+password');

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        // التحقق من كلمة المرور (فقط لمستخدمي app)
        if (user.authProvider === 'app') {
            if (!password) {
                return res.status(400).json({
                    success: false,
                    message: 'كلمة المرور مطلوبة لتأكيد حذف الحساب'
                });
            }
            const isMatch = await user.comparePassword(password);
            if (!isMatch) {
                // ✅ 400 بدل 401 لمنع iOS interceptor من retry auto token refresh loop
                return res.status(400).json({
                    success: false,
                    code: 'WRONG_PASSWORD',
                    message: 'كلمة المرور غير صحيحة'
                });
            }
        }
        // 🔁 التقييدات السارية تنتقل لحسابه الجديد إن أعاد التسجيل (الحذف كان يمحو العقوبة)
        await require('../utils/restrictionCarryover').captureOnDelete(user._id);

        // ✅ إخفاء المحادثات عند المستخدم فقط — الطرف الآخر يحتفظ بسجله
        // (الرسائل والمحادثات تبقى للطرف الآخر، المستخدم نفسه يُحذف)
        await Conversation.updateMany(
            {
                participants: req.user.id,
                'hiddenFor.user': { $ne: req.user.id }
            },
            {
                $push: { hiddenFor: { user: req.user.id, hiddenAt: new Date(), reason: 'account_deleted' } }
            }
        );

        // 🧹 تنظيف شامل: تمريرات/إعجابات/زيارات/مطابقات/إشعارات/أصدقاء/قوائم/ملفات صور
        // (وفاءً بوعد صفحة "حذف الحساب والبيانات" القانونية)
        const cleanupDeletedUser = require('../utils/cleanupDeletedUser');
        await cleanupDeletedUser(user._id, user);

        // حذف المستخدم
        await user.deleteOne();

        res.status(200).json({
            success: true,
            message: 'تم حذف الحساب بنجاح'
        });

    } catch (error) {
        console.error('خطأ في حذف الحساب:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   POST /api/auth/google
// @desc    تسجيل/دخول عبر Google
// @access  Public
router.post('/google', bannedDeviceCheck, async (req, res) => {
    try {
        const { idToken, deviceInfo, googleUserInfo } = req.body;

        // ✅ التقاط معرّفات الجهاز (body مع fallback للترويسات) مثل login/register
        const deviceFingerprint = req.body.deviceFingerprint || req.headers['x-device-fingerprint'];
        const deviceToken = req.body.deviceToken || req.headers['x-device-token'];
        const vendorId = req.body.vendorId || req.headers['x-vendor-id'];

        if (!idToken && !googleUserInfo) {
            return res.status(400).json({
                success: false,
                message: 'Google ID Token مطلوب'
            });
        }

        // التحقق من Google ID Token (iOS أو Web)
        const platform = req.body.platform || 'ios';
        let payload;
        try {
            // جرب iOS client أولاً، ثم Web client
            const clients = platform === 'web'
                ? [{ client: googleWebClient, audience: process.env.GOOGLE_WEB_CLIENT_ID }]
                : [{ client: googleClient, audience: process.env.GOOGLE_CLIENT_ID }];

            for (const { client, audience } of clients) {
                try {
                    const ticket = await client.verifyIdToken({ idToken, audience });
                    payload = ticket.getPayload();
                    break;
                } catch { /* try next */ }
            }

            if (!payload) {
                // fallback: جرب الثاني
                const fallback = platform === 'web' ? googleClient : googleWebClient;
                const fallbackAudience = platform === 'web' ? process.env.GOOGLE_CLIENT_ID : process.env.GOOGLE_WEB_CLIENT_ID;
                const ticket = await fallback.verifyIdToken({ idToken, audience: fallbackAudience });
                payload = ticket.getPayload();
            }
        } catch (error) {
            console.error('خطأ في التحقق من Google Token:', redactSecrets(error));
            // ✅ Web flow (access_token لا ID token): ⚠️ لا نثق بـ googleUserInfo من العميل —
            //    كان يُقبل كما هو، فيكفي إرسال { sub, email } لأي بريد لدخول حسابه.
            //    الهوية تُؤخذ من Google نفسه (tokeninfo)، والتوكن يجب أن يكون صادراً لعميل الويب.
            let verified = null;
            if (googleUserInfo && idToken && process.env.GOOGLE_WEB_CLIENT_ID) {
                try {
                    const info = await googleWebClient.getTokenInfo(idToken);
                    if (info && info.aud === process.env.GOOGLE_WEB_CLIENT_ID && info.sub && info.email && info.email_verified !== false) {
                        verified = {
                            sub: info.sub,
                            email: info.email,
                            // الاسم والصورة ليسا في tokeninfo — عرض فقط، لا هوية
                            name: typeof googleUserInfo.name === 'string' ? googleUserInfo.name : undefined,
                            picture: typeof googleUserInfo.picture === 'string' ? googleUserInfo.picture : undefined
                        };
                    }
                } catch (infoErr) {
                    console.error('خطأ في التحقق من Google access token:', redactSecrets(infoErr));
                }
            }
            if (verified) {
                payload = verified;
            } else {
                return res.status(401).json({
                    success: false,
                    message: 'Google Token غير صالح'
                });
            }
        }

        const { sub: googleId, email, name, picture } = payload;

        // البحث عن المستخدم أو إنشاؤه
        let user = await User.findOne({
            $or: [
                { googleId },
                { email }
            ]
        });

        let isNewUser = false;

        if (user) {
            // تحديث معلومات Google إذا لم تكن موجودة
            if (!user.googleId) {
                user.googleId = googleId;
                user.authProvider = 'google';
            }
            // تحديث الصورة إذا لم تكن موجودة
            if (!user.profileImage && picture) {
                user.profileImage = picture;
            }
        } else {
            // فحص الاسم ضد الكلمات المحظورة
            let safeName = name;
            if (name) {
                const nameCheck = await checkBannedWords(name);
                if (nameCheck.hasBannedWords) safeName = nameCheck.censoredText;
            }

            // ⛔ القائمة السوداء بالهوية — حساب جديد بنفس حساب جوجل أو البريد
            {
                const bl = await blacklist.findByIdentity({ email, googleId });
                if (bl) {
                    await blacklist.logAttempt(bl, { email, ip: getClientIP(req), action: 'google' });
                    return res.status(403).json(blacklist.bannedResponse(bl, 'لا يمكن إنشاء حساب بهذه البيانات'));
                }
            }
            // إنشاء مستخدم جديد
            isNewUser = true;
            user = new User({
                name: safeName,
                email,
                googleId,
                authProvider: 'google',
                signupMeta: buildSignupMeta(req),
                profileImage: picture || null,
                isActive: true
            });
        }

        // فحص الحظر
        if (!isNewUser && user.bannedWords?.isBanned) {
            return res.status(403).json({
                success: false,
                message: 'تم حظر حسابك بسبب مخالفات متكررة. تواصل مع الإدارة',
                code: 'ACCOUNT_BANNED'
            });
        }

        // ✅ فحص التعليق + isActive (كان مفقودًا في /google!)
        if (!isNewUser && user.suspension?.isSuspended) {
            const now = new Date();
            const stillSuspended = !user.suspension.suspendedUntil || now < user.suspension.suspendedUntil;
            if (stillSuspended) {
                if (!user.suspension.suspendedUntil) {
                }
                return res.status(403).json({
                    success: false,
                    message: user.suspension.suspendedUntil ? 'تم تعليق حسابك مؤقتًا' : 'تم تعليق حسابك بشكل دائم',
                    code: 'ACCOUNT_SUSPENDED',
                    data: {
                        reason: user.suspension.reason,
                        suspendedUntil: user.suspension.suspendedUntil,
                        level: user.suspension.level || 0
                    }
                });
            }
        }
        if (!isNewUser) {   // 🙈 أخفاه صاحبه؟ النسخ الجديدة ← شاشة «حسابك مخفي»، غيرها يعود بالدخول
            if (await respondIfSelfHidden(req, res, user)) return;
            await reactivateSelfHidden(user);
        }
        if (!isNewUser && user.isActive === false) {
            return res.status(401).json({
                success: false,
                message: 'الحساب غير مفعل، تواصل مع الإدارة'
            });
        }

        // ✅ حفظ بصمة الجهاز بالحقول الصحيحة (مطابقة لـ login/register)
        if (deviceFingerprint) user.deviceFingerprint = deviceFingerprint;
        if (deviceToken) user.keychainToken = deviceToken;
        if (vendorId) user.vendorId = vendorId;
        if (deviceInfo) user.deviceDetails = deviceInfo;

        user.fcmToken = deviceToken;
        if (deviceInfo) user.deviceInfo = deviceInfo;

        await user.save();
        await saveLoginRecord(user, req);
        await flagWebSignup(user, req, isNewUser);

        res.status(200).json({
            success: true,
            message: isNewUser ? 'تم التسجيل بنجاح عبر Google' : 'تم تسجيل الدخول بنجاح عبر Google',
            data: {
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    profileImage: user.profileImage,
                    authProvider: user.authProvider,
                    lastLogin: user.lastLogin
                },
                token: generateToken(user._id),
                refreshToken: generateRefreshToken(user._id),
                isNewUser
            }
        });

    } catch (error) {
        console.error('خطأ في تسجيل الدخول عبر Google:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   POST /api/auth/facebook
// @desc    تسجيل/دخول عبر Facebook
// @access  Public
router.post('/facebook', bannedDeviceCheck, async (req, res) => {
    try {
        const { accessToken, deviceInfo } = req.body;

        // ✅ التقاط معرّفات الجهاز (body مع fallback للترويسات) مثل login/register
        const deviceFingerprint = req.body.deviceFingerprint || req.headers['x-device-fingerprint'];
        const deviceToken = req.body.deviceToken || req.headers['x-device-token'];
        const vendorId = req.body.vendorId || req.headers['x-vendor-id'];

        if (!accessToken) {
            return res.status(400).json({
                success: false,
                message: 'Facebook Access Token مطلوب'
            });
        }

        if (!process.env.FACEBOOK_APP_ID || !process.env.FACEBOOK_APP_SECRET) {
            console.error('FACEBOOK_APP_ID/FACEBOOK_APP_SECRET غير معرّفين في .env');
            return res.status(500).json({
                success: false,
                message: 'خطأ في السيرفر'
            });
        }

        // 1) التحقق من أن التوكن صادر لتطبيقنا نحن — بدون هذه الخطوة يمكن لأي
        //    شخص أن يدخل بتوكن من تطبيق فيسبوك آخر.
        let profile;
        try {
            const appToken = `${process.env.FACEBOOK_APP_ID}|${process.env.FACEBOOK_APP_SECRET}`;
            const debugRes = await fetch(
                `${FB_GRAPH}/debug_token?input_token=${encodeURIComponent(accessToken)}` +
                `&access_token=${encodeURIComponent(appToken)}`
            );
            const debug = await debugRes.json();
            const info = debug?.data;

            if (!info?.is_valid || String(info.app_id) !== String(process.env.FACEBOOK_APP_ID)) {
                return res.status(401).json({
                    success: false,
                    message: 'Facebook Token غير صالح'
                });
            }

            // 2) جلب بيانات المستخدم
            const meRes = await fetch(
                `${FB_GRAPH}/me?fields=id,name,email,picture.width(400).height(400)` +
                `&access_token=${encodeURIComponent(accessToken)}`
            );
            profile = await meRes.json();

            if (!profile?.id) {
                return res.status(401).json({
                    success: false,
                    message: 'Facebook Token غير صالح'
                });
            }
        } catch (error) {
            console.error('خطأ في التحقق من Facebook Token:', redactSecrets(error));
            return res.status(401).json({
                success: false,
                message: 'Facebook Token غير صالح'
            });
        }

        const facebookId = profile.id;
        const name = profile.name;
        const picture = profile.picture?.data?.url || null;
        // بعض حسابات فيسبوك (المسجّلة برقم هاتف) لا تُعيد بريداً حتى مع صلاحية email،
        // والبريد حقل مطلوب وفريد في النموذج — نولّد بديلاً ثابتاً مشتقاً من معرّف فيسبوك.
        const email = (profile.email || `fb-${facebookId}@facebook.chathala.com`).toLowerCase();

        // البحث عن المستخدم أو إنشاؤه
        let user = await User.findOne({
            $or: [
                { facebookId },
                { email }
            ]
        });

        let isNewUser = false;

        if (user) {
            // ربط حساب فيسبوك بحساب قائم بنفس البريد
            if (!user.facebookId) {
                user.facebookId = facebookId;
                if (user.authProvider === 'app' && !user.password) {
                    user.authProvider = 'facebook';
                }
            }
            if (!user.profileImage && picture) {
                user.profileImage = picture;
            }
        } else {
            // فحص الاسم ضد الكلمات المحظورة
            let safeName = name;
            if (name) {
                const nameCheck = await checkBannedWords(name);
                if (nameCheck.hasBannedWords) safeName = nameCheck.censoredText;
            }

            // ⛔ القائمة السوداء بالهوية — حساب جديد بنفس حساب فيسبوك أو البريد
            {
                const bl = await blacklist.findByIdentity({ email, facebookId });
                if (bl) {
                    await blacklist.logAttempt(bl, { email, ip: getClientIP(req), action: 'facebook' });
                    return res.status(403).json(blacklist.bannedResponse(bl, 'لا يمكن إنشاء حساب بهذه البيانات'));
                }
            }
            isNewUser = true;
            user = new User({
                name: safeName,
                email,
                facebookId,
                authProvider: 'facebook',
                signupMeta: buildSignupMeta(req),
                profileImage: picture || null,
                isActive: true
            });
        }

        // فحص الحظر
        if (!isNewUser && user.bannedWords?.isBanned) {
            return res.status(403).json({
                success: false,
                message: 'تم حظر حسابك بسبب مخالفات متكررة. تواصل مع الإدارة',
                code: 'ACCOUNT_BANNED'
            });
        }

        // فحص التعليق + isActive
        if (!isNewUser && user.suspension?.isSuspended) {
            const now = new Date();
            const stillSuspended = !user.suspension.suspendedUntil || now < user.suspension.suspendedUntil;
            if (stillSuspended) {
                if (!user.suspension.suspendedUntil) {
                }
                return res.status(403).json({
                    success: false,
                    message: user.suspension.suspendedUntil ? 'تم تعليق حسابك مؤقتًا' : 'تم تعليق حسابك بشكل دائم',
                    code: 'ACCOUNT_SUSPENDED',
                    data: {
                        reason: user.suspension.reason,
                        suspendedUntil: user.suspension.suspendedUntil,
                        level: user.suspension.level || 0
                    }
                });
            }
        }
        if (!isNewUser) {   // 🙈 أخفاه صاحبه؟ النسخ الجديدة ← شاشة «حسابك مخفي»، غيرها يعود بالدخول
            if (await respondIfSelfHidden(req, res, user)) return;
            await reactivateSelfHidden(user);
        }
        if (!isNewUser && user.isActive === false) {
            return res.status(401).json({
                success: false,
                message: 'الحساب غير مفعل، تواصل مع الإدارة'
            });
        }

        // حفظ بصمة الجهاز بالحقول الصحيحة (مطابقة لـ login/register)
        if (deviceFingerprint) user.deviceFingerprint = deviceFingerprint;
        if (deviceToken) user.keychainToken = deviceToken;
        if (vendorId) user.vendorId = vendorId;
        if (deviceInfo) user.deviceDetails = deviceInfo;

        user.fcmToken = deviceToken;
        if (deviceInfo) user.deviceInfo = deviceInfo;

        await user.save();
        await saveLoginRecord(user, req);
        await flagWebSignup(user, req, isNewUser);

        res.status(200).json({
            success: true,
            message: isNewUser ? 'تم التسجيل بنجاح عبر Facebook' : 'تم تسجيل الدخول بنجاح عبر Facebook',
            data: {
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    profileImage: user.profileImage,
                    authProvider: user.authProvider,
                    lastLogin: user.lastLogin
                },
                token: generateToken(user._id),
                refreshToken: generateRefreshToken(user._id),
                isNewUser
            }
        });

    } catch (error) {
        console.error('خطأ في تسجيل الدخول عبر Facebook:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   POST /api/auth/apple
// @desc    تسجيل/دخول عبر Apple
// @access  Public
router.post('/apple', bannedDeviceCheck, async (req, res) => {
    try {
        const { identityToken, authorizationCode, fullName, email: appleEmail, deviceToken, deviceInfo } = req.body;

        if (!identityToken) {
            return res.status(400).json({
                success: false,
                message: 'Apple Identity Token مطلوب'
            });
        }

        // التحقق من Apple Identity Token (iOS أو Web)
        const platform = req.body.platform || 'ios';
        const appleAudience = platform === 'web'
            ? (process.env.APPLE_WEB_CLIENT_ID || 'com.app.hala.web')
            : (process.env.APPLE_CLIENT_ID || 'com.app.hala');

        let applePayload;
        try {
            applePayload = await appleSignin.verifyIdToken(identityToken, {
                audience: appleAudience,
                ignoreExpiration: false
            });
        } catch (error) {
            // fallback: جرب الـ audience الثاني
            try {
                const fallbackAudience = platform === 'web'
                    ? (process.env.APPLE_CLIENT_ID || 'com.app.hala')
                    : (process.env.APPLE_WEB_CLIENT_ID || 'com.app.hala.web');
                applePayload = await appleSignin.verifyIdToken(identityToken, {
                    audience: fallbackAudience,
                    ignoreExpiration: false
                });
            } catch (err2) {
                console.error('خطأ في التحقق من Apple Token:', redactSecrets(error));
                return res.status(401).json({
                    success: false,
                    message: 'Apple Token غير صالح'
                });
            }
        }

        const appleId = applePayload.sub;
        const email = appleEmail || applePayload.email;

        // البحث عن المستخدم
        let user = await User.findOne({
            $or: [
                { appleId },
                ...(email ? [{ email }] : [])
            ]
        });

        let isNewUser = false;

        if (user) {
            // تحديث معلومات Apple إذا لم تكن موجودة
            if (!user.appleId) {
                user.appleId = appleId;
                user.authProvider = 'apple';
            }
        } else {
            // ⛔ القائمة السوداء بالهوية — حساب جديد بنفس حساب أبل أو البريد
            {
                const bl = await blacklist.findByIdentity({ email, appleId });
                if (bl) {
                    await blacklist.logAttempt(bl, { email, ip: getClientIP(req), action: 'apple' });
                    return res.status(403).json(blacklist.bannedResponse(bl, 'لا يمكن إنشاء حساب بهذه البيانات'));
                }
            }
            // إنشاء مستخدم جديد
            isNewUser = true;

            // تحديد الاسم
            let name = 'مستخدم Apple';
            if (fullName) {
                const firstName = fullName.givenName || '';
                const lastName = fullName.familyName || '';
                name = `${firstName} ${lastName}`.trim();
                if (name.length < 2) name = 'مستخدم Apple';
            }

            // فحص الاسم ضد الكلمات المحظورة
            if (name !== 'مستخدم Apple') {
                const nameCheck = await checkBannedWords(name);
                if (nameCheck.hasBannedWords) name = nameCheck.censoredText;
            }

            user = new User({
                name,
                email: email || `apple_${appleId}@private.appleid.com`,
                appleId,
                authProvider: 'apple',
                signupMeta: buildSignupMeta(req),
                isActive: true
            });
        }

        // فحص الحظر
        if (!isNewUser && user.bannedWords?.isBanned) {
            return res.status(403).json({
                success: false,
                message: 'تم حظر حسابك بسبب مخالفات متكررة. تواصل مع الإدارة',
                code: 'ACCOUNT_BANNED'
            });
        }

        // ✅ فحص التعليق + isActive (كان مفقودًا في /apple!)
        if (!isNewUser && user.suspension?.isSuspended) {
            const now = new Date();
            const stillSuspended = !user.suspension.suspendedUntil || now < user.suspension.suspendedUntil;
            if (stillSuspended) {
                if (!user.suspension.suspendedUntil) {
                }
                return res.status(403).json({
                    success: false,
                    message: user.suspension.suspendedUntil ? 'تم تعليق حسابك مؤقتًا' : 'تم تعليق حسابك بشكل دائم',
                    code: 'ACCOUNT_SUSPENDED',
                    data: {
                        reason: user.suspension.reason,
                        suspendedUntil: user.suspension.suspendedUntil,
                        level: user.suspension.level || 0
                    }
                });
            }
        }
        if (!isNewUser) {   // 🙈 أخفاه صاحبه؟ النسخ الجديدة ← شاشة «حسابك مخفي»، غيرها يعود بالدخول
            if (await respondIfSelfHidden(req, res, user)) return;
            await reactivateSelfHidden(user);
        }
        if (!isNewUser && user.isActive === false) {
            return res.status(401).json({
                success: false,
                message: 'الحساب غير مفعل، تواصل مع الإدارة'
            });
        }

        // تحديث Device Token و معلومات الجهاز
        if (deviceToken) user.deviceToken = deviceToken;
        user.fcmToken = deviceToken;
        if (deviceInfo) user.deviceInfo = deviceInfo;

        await user.save();
        await saveLoginRecord(user, req);
        await flagWebSignup(user, req, isNewUser);

        // هل يحتاج إدخال اسم؟ (مستخدمي Apple اللي ما أدخلوا اسمهم)
        const needsName = !user.name || user.name === 'مستخدم Apple' || user.name.trim().length < 2;

        res.status(200).json({
            success: true,
            message: isNewUser ? 'تم التسجيل بنجاح عبر Apple' : 'تم تسجيل الدخول بنجاح عبر Apple',
            data: {
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    profileImage: user.profileImage ? getFullUrl(user.profileImage) : null,
                    authProvider: user.authProvider,
                    lastLogin: user.lastLogin
                },
                token: generateToken(user._id),
                refreshToken: generateRefreshToken(user._id),
                isNewUser,
                needsName
            }
        });

    } catch (error) {
        console.error('خطأ في تسجيل الدخول عبر Apple:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   PUT /api/auth/device-token
// @desc    تحديث Device Token للإشعارات
// @access  Private
router.put('/device-token', protect, async (req, res) => {
    try {
        const { deviceToken, deviceInfo, platform, osVersion, appVersion, deviceModel, language } = req.body;

        if (!deviceToken) {
            return res.status(400).json({
                success: false,
                message: 'Device Token مطلوب'
            });
        }

        const user = await User.findById(req.user.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'المستخدم غير موجود'
            });
        }

        user.deviceToken = deviceToken;
        user.fcmToken = deviceToken;

        // تحديث معلومات الجهاز (من body مباشرة أو من deviceInfo object)
        const info = deviceInfo || {};
        user.deviceInfo = {
            platform: platform || info.platform || user.deviceInfo?.platform,
            osVersion: osVersion || info.osVersion || user.deviceInfo?.osVersion,
            appVersion: appVersion || info.appVersion || user.deviceInfo?.appVersion,
            deviceModel: deviceModel || info.deviceModel || user.deviceInfo?.deviceModel,
            language: language || info.language || user.deviceInfo?.language
        };

        // حفظ IP
        user.lastIP = getClientIP(req);
        await user.save();

        res.status(200).json({
            success: true,
            message: 'تم تحديث Device Token بنجاح'
        });

    } catch (error) {
        console.error('خطأ في تحديث Device Token:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر',
            error: error.message
        });
    }
});

// @route   POST /api/auth/refresh-token
// @desc    تجديد Access Token باستخدام Refresh Token (بدون إعادة تسجيل الدخول)
// @access  Public
router.post('/refresh-token', async (req, res) => {
    try {
        const { refreshToken } = req.body;

        if (!refreshToken) {
            return res.status(400).json({
                success: false,
                message: 'Refresh Token مطلوب'
            });
        }

        // التحقق من Refresh Token
        const jwt = require('jsonwebtoken');
        let decoded;
        try {
            decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);
        } catch (err) {
            return res.status(401).json({
                success: false,
                message: 'Refresh Token منتهي أو غير صالح — يرجى إعادة تسجيل الدخول',
                code: 'REFRESH_TOKEN_EXPIRED'
            });
        }

        // التأكد أنه refresh token وليس access token
        if (decoded.type !== 'refresh') {
            return res.status(401).json({
                success: false,
                message: 'Token غير صالح للتجديد'
            });
        }

        // التأكد أن المستخدم لا يزال نشطاً
        const user = await User.findById(decoded.id).select('isActive name email role profileImage bannedWords suspension');

        if (!user || !user.isActive) {
            return res.status(401).json({
                success: false,
                message: 'الحساب غير نشط أو غير موجود'
            });
        }

        if (user.bannedWords?.isBanned) {
            return res.status(403).json({
                success: false,
                message: 'تم حظر حسابك',
                code: 'ACCOUNT_BANNED'
            });
        }

        // توليد tokens جديدة
        res.json({
            success: true,
            data: {
                token: generateToken(user._id),
                refreshToken: generateRefreshToken(user._id),
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    role: user.role
                }
            }
        });

    } catch (error) {
        console.error('خطأ في تجديد Token:', error);
        res.status(500).json({
            success: false,
            message: 'خطأ في السيرفر'
        });
    }
});

module.exports = router;
