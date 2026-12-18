// 🔗 «أضف قصتك» و🎵 ملصق الأغنية — قراءة ما يرسله التطبيق مع القصة (multipart، JSON نصّي)
//  • chain: { prompt, x, y, size } سلسلة جديدة، أو { chainId, x, y, size } مشاركة في سلسلة قائمة (العبارة منها).
//  • music: { trackId, x, y, size } — البيانات (الاسم، الفنان، الغلاف، المعاينة) من iTunes Lookup لا من العميل.
//    فشل البحث يُسقط الملصق ولا يرفض القصة (الملصق مرسوم في الصورة، والبطاقة الحيّة تغيب وحدها).

const mongoose = require('mongoose');
const StoryChain = require('../models/StoryChain');
const profileSong = require('./profileSong');

const CHAIN_PROMPT_MAX = 60;
const unitNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null);
const parseJSON = (raw) => { if (typeof raw !== 'string' || !raw) return null; try { return JSON.parse(raw); } catch { return undefined; } };
const invalid = (message) => ({ error: { status: 400, message, code: 'STORY_INVALID' } });

/** يُرجع { chain: { prompt, chainId?, x, y, size } } أو { error } أو {} — لا يُنشئ شيئاً قبل نجاح النشر */
async function parseChain(body = {}, textBlocked, blockedError) {
    const raw = parseJSON(body.chain);
    if (raw === undefined) return invalid('ملصق «أضف قصتك» غير صالح');
    if (!raw) return {};
    const x = unitNum(raw.x), y = unitNum(raw.y), size = unitNum(raw.size);
    if (x == null || y == null || size == null) return invalid('ملصق «أضف قصتك» غير صالح');
    if (raw.chainId) {
        if (!mongoose.isValidObjectId(raw.chainId)) return invalid('السلسلة غير موجودة');
        const chain = await StoryChain.findById(raw.chainId).select('prompt').lean();
        if (!chain) return { error: { status: 404, message: 'انتهت هذه السلسلة', code: 'STORY_CHAIN_GONE' } };
        return { chain: { chainId: chain._id, prompt: chain.prompt, x, y, size } };
    }
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
    if (!prompt || prompt.length > CHAIN_PROMPT_MAX) return invalid(`«أضف قصتك»: عبارة حتى ${CHAIN_PROMPT_MAX} حرفاً`);
    if (await textBlocked(prompt)) return { error: blockedError };
    return { chain: { prompt, x, y, size } };
}

/** بعد إنشاء القصة: سلسلة جديدة أو +1 للقائمة. يُرجع حقل Story.chain */
async function attachChain(parsed, story, userId) {
    if (!parsed) return null;
    if (parsed.chainId) {
        const chain = await StoryChain.findByIdAndUpdate(parsed.chainId, { $inc: { count: 1 }, $set: { lastAt: new Date() } }, { new: true }).lean();
        if (!chain) return null;
        return { id: chain._id, prompt: chain.prompt, x: parsed.x, y: parsed.y, size: parsed.size };
    }
    const chain = await StoryChain.create({ prompt: parsed.prompt, creator: userId, rootStory: story._id });
    return { id: chain._id, prompt: chain.prompt, x: parsed.x, y: parsed.y, size: parsed.size };
}

/** 🎵 يُرجع { music } أو {} (فشل البحث يُسقط الملصق) أو { error } لبيانات تالفة */
async function parseMusic(body = {}) {
    const raw = parseJSON(body.music);
    if (raw === undefined) return invalid('ملصق الأغنية غير صالح');
    if (!raw) return {};
    const x = unitNum(raw.x), y = unitNum(raw.y), size = unitNum(raw.size);
    if (x == null || y == null || size == null) return invalid('ملصق الأغنية غير صالح');
    const found = await profileSong.lookupTrack(raw.trackId);
    if (found.error) {
        if (found.error === 'TRACK_INVALID') return invalid('ملصق الأغنية غير صالح');
        console.warn('🎵 ملصق أغنية أُسقط:', found.error);
        return {};
    }
    const { trackId, title, artist, artwork, preview, url } = found.song;
    return { music: { trackId, title, artist, artwork, preview, url, x, y, size } };
}

module.exports = { parseChain, attachChain, parseMusic, CHAIN_PROMPT_MAX };
