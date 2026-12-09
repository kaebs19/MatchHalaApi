// node --test tests/replySpeed.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { replyGaps, speedFromConversations, bucketOf } = require('../utils/replySpeed');

const ME = 'me', OTHER = 'o';
const t0 = Date.parse('2026-12-01T10:00:00Z');
const msg = (sender, minutes, type = 'text') => ({ sender, type, createdAt: new Date(t0 + minutes * 60000) });

test('الفجوة من أول رسالة للطرف الآخر حتى ردّي', () => {
    const gaps = replyGaps([msg(OTHER, 0), msg(OTHER, 5), msg(ME, 10), msg(ME, 11), msg(OTHER, 20), msg(ME, 50)], ME);
    assert.deepEqual(gaps.map(g => g / 60000), [10, 30]);
});

test('رسائل النظام والألعاب لا تُحسب، ورسالتي الأولى بلا انتظار لا فجوة', () => {
    const gaps = replyGaps([msg(ME, 0), msg(OTHER, 1, 'system'), msg(OTHER, 2, 'game'), msg(ME, 3), msg(OTHER, 4), msg(ME, 6)], ME);
    assert.deepEqual(gaps.map(g => g / 60000), [2]);
});

test('أكثر من 3 أيام تُستبعد', () => {
    assert.deepEqual(replyGaps([msg(OTHER, 0), msg(ME, 4 * 24 * 60)], ME), []);
});

test('أقل من 5 ردود = لا شيء', () => {
    const conv = [msg(OTHER, 0), msg(ME, 2), msg(OTHER, 10), msg(ME, 12)];
    assert.equal(speedFromConversations([conv, conv], ME), null);
});

test('الوسيط والفئات', () => {
    const conv = [msg(OTHER, 0), msg(ME, 3), msg(OTHER, 10), msg(ME, 14), msg(OTHER, 20), msg(ME, 25)];
    assert.equal(speedFromConversations([conv, conv], ME), 'minutes');
    assert.equal(bucketOf(30 * 60000), 'hour');
    assert.equal(bucketOf(3 * 3600000), 'hours');
    assert.equal(bucketOf(20 * 3600000), 'day');
    assert.equal(bucketOf(30 * 3600000), null);
});
