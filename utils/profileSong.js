// 🎵 أغنية الملف (هلا+، ٩ ديسمبر ٢٠٢٦): أغنية من Apple Music بمعاينتها الرسمية (30ث) — لا تنزيل ولا إعادة رفع.
// التطبيق يرسل trackId وحده؛ البيانات (الاسم، الفنان، الغلاف، المعاينة، الرابط) من iTunes Lookup هنا —
// فلا نصّ حرّ ولا روابط يكتبها المستخدم. تُسقط عند القراءة لغير المشترك (تعود بالتجديد).

const LOOKUP = 'https://itunes.apple.com/lookup';

async function lookupTrack(trackId, country = 'sa') {
    if (!/^\d{1,15}$/.test(String(trackId || ''))) return { error: 'TRACK_INVALID' };
    let body;
    try {
        const res = await fetch(`${LOOKUP}?id=${trackId}&entity=song&country=${country}`, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) return { error: 'LOOKUP_FAILED' };
        body = await res.json();
    } catch (e) {
        return { error: 'LOOKUP_FAILED' };
    }
    const t = (body.results || []).find(r => r.kind === 'song' && String(r.trackId) === String(trackId));
    if (!t || !t.previewUrl) return { error: 'TRACK_NOT_FOUND' };
    return {
        song: {
            trackId: String(t.trackId),
            title: String(t.trackName || '').slice(0, 120),
            artist: String(t.artistName || '').slice(0, 120),
            artwork: String(t.artworkUrl100 || '').replace('100x100bb', '300x300bb'),
            preview: t.previewUrl,
            url: t.trackViewUrl,
            setAt: new Date()
        }
    };
}

function publicSong(stored, isPremium) {
    if (!stored || !stored.trackId || !isPremium) return null;
    const { trackId, title, artist, artwork, preview, url } = stored;
    return { trackId, title, artist, artwork, preview, url };
}

module.exports = { lookupTrack, publicSong };
