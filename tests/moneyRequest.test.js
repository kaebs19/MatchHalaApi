// node --test tests/moneyRequest.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { paymentDetails, detectMoneyRequest } = require('../utils/moneyRequest');
const { detectExternalPromotion } = require('../utils/externalPromotionDetector');

test('الآيبان السعودي يُكشف بمسافات وبدونها وبأرقام عربية', () => {
    assert.deepEqual(paymentDetails('حوّل على SA03 8000 0000 6080 1016 7519').categories, ['iban']);
    assert.deepEqual(paymentDetails('sa0380000000608010167519').categories, ['iban']);
    assert.deepEqual(paymentDetails('SA٠٣٨٠٠٠٠٠٠٠٦٠٨٠١٠١٦٧٥١٩').categories, ['iban']);
});

test('محافظ العملات الرقمية', () => {
    assert.deepEqual(paymentDetails('usdt: 0x52908400098527886E0F7030069857D2E4169EE7').categories, ['crypto_wallet']);
    assert.deepEqual(paymentDetails('TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE').categories, ['crypto_wallet']);
    assert.deepEqual(paymentDetails('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq').categories, ['crypto_wallet']);
});

test('الجمل العادية ليست بيانات دفع', () => {
    for (const s of [
        'Saturday 2026 was great', 'كيفك اليوم؟', 'SA team won 3-1',
        'IAmTheBestPlayerInTheWorldForSure', 'see you at 10 tomorrow', 'kw 22 street block 5'
    ]) assert.equal(paymentDetails(s).matched.length, 0, s);
});

test('الدرجة 1 تمرّ بكاشف الترويج: تُحجب وتُطمس', () => {
    const r = detectExternalPromotion('ابي تحول لي على SA03 8000 0000 6080 1016 7519 الحين');
    assert.equal(r.detected, true);
    assert.ok(r.categories.includes('iban'));
    assert.ok(!r.redacted.includes('6080'));
});

test('طلبات أموال محتملة (الدرجة 2)', () => {
    const cases = {
        'حوّل لي مبلغ بسيط': 'ask_money',
        'ممكن ترسل لي 500 ريال؟': 'ask_money',
        'ابغى فلوس ضروري': 'ask_money',
        'سلفني الف ريال وارجعها لك': 'ask_money',
        'اشحن لي بطاقة سوا': 'ask_money',
        'عطني رقم حسابك': 'bank_account',
        'عندك stc pay؟': 'payment_app',
        'ابي بطاقة ايتونز': 'ask_money',
        'send me 100 dollars please': 'ask_money',
        'do you have a gift card': 'gift_card',
        'اعرض بمقابل': 'paid_offer',
        'أعرض خدماتي بمقابل بسيط': 'paid_offer',
        'عندي صور مدفوعة': 'paid_offer',
        'المكالمة بمقابل مادي': 'paid_offer',
        'الدفع مقدم وبعدها ارسل': 'paid_offer',
        'حول اول بعدين نتكلم': 'paid_offer',
        'paid content only': 'paid_offer'
    };
    for (const [s, cat] of Object.entries(cases)) {
        const r = detectMoneyRequest(s);
        assert.equal(r.detected, true, s);
        assert.ok(r.categories.includes(cat), `${s} → ${r.categories}`);
    }
});

test('الكلام العادي عن المال أو الإرسال لا يُعدّ طلباً', () => {
    for (const s of [
        'أرسل لي صورتك', 'الفلوس ما تشتري السعادة', 'حولي ناس كثير', 'دفعت الفاتورة امس',
        'ابي اشوفك', 'اشتغل في بنك', 'كم راتبك؟', 'رسلي الموقع', 'محتاج انام', 'send me a pic',
        'بالمقابل انا احب البحر', 'اعرض عليك فكرة', 'في المقابل ما ردت', 'عرضت صوري امس', 'مقابل البيت مطعم حلو',
        'اول مرة احول عن المدرسة', 'التحويل للجامعة صعب', 'الفيديو مدفوع على نتفلكس', 'عرض خاص بسعر حلو',
        'اقدم لك نفسي', 'اسوي لك قهوة', 'كم السعر'
    ]) assert.equal(detectMoneyRequest(s).detected, false, s);
});
