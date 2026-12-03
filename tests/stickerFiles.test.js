// الملصق المتحرّك يبقى متحرّكاً بعد إعادة الترميز (كان sharp يأخذ الإطار الأول وحده)
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const sharp = require('sharp');
const { saveStickerFile, removeStickerFile } = require('../utils/stickerFiles');

const fileOf = (url) => path.join(__dirname, '..', 'uploads', 'stickers', path.basename(url));

async function animatedGif(frames, size) {
    const pages = await Promise.all(Array.from({ length: frames }, (_, i) =>
        sharp({ create: { width: size, height: size, channels: 4, background: { r: i * 60, g: 100, b: 200, alpha: 1 } } }).png().toBuffer()));
    return sharp(pages, { join: { animated: true } }).gif({ delay: Array(frames).fill(120), loop: 0 }).toBuffer();
}

test('GIF متحرّك ← WebP متحرّك بالإطارات نفسها وبحجم ≤512', async () => {
    const url = await saveStickerFile(await animatedGif(4, 800));
    try {
        const meta = await sharp(fileOf(url), { animated: true }).metadata();
        assert.equal(meta.format, 'webp');
        assert.equal(meta.pages, 4);
        assert.ok(meta.width <= 512 && meta.pageHeight <= 512);
        assert.ok(Array.isArray(meta.delay) && meta.delay.every(d => d > 0));
    } finally { removeStickerFile(url); }
});

test('الصورة الثابتة تبقى صفحة واحدة', async () => {
    const png = await sharp({ create: { width: 300, height: 300, channels: 4, background: '#ff0000' } }).png().toBuffer();
    const url = await saveStickerFile(png);
    try {
        const meta = await sharp(fileOf(url)).metadata();
        assert.equal(meta.format, 'webp');
        assert.ok(!meta.pages || meta.pages === 1);
    } finally { removeStickerFile(url); }
});
