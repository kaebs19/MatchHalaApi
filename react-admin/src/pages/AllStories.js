// 📸 «كل القصص» — صفحة الإشراف الموحّدة (٢٨ نوفمبر ٢٠٢٦):
// طابور المحجوبة (3 بلاغات) والمُبلَّغ عنها، النشطة، ما يظهر في «المميّزة» على الملفات، وأرشيف أصحابها.
// الحذف يشمل المنتهية (تخرج من المميّزة وتُمحى نسخة الأرشيف)، والإظهار يشمل المنتهية المحجوبة.
// الصور مموّهة حتى «اعرض» في طابورَي المحجوبة والمُبلَّغ عنها (حماية للمشرف).

import React, { useState, useEffect, useCallback } from 'react';
import { getAllStoriesAdmin, getStoriesAdminStats, bulkStoriesAdmin, deleteStoryAdmin, releaseStoryAdmin } from '../services/api';
import { archivedSrc, TEXT_BACKGROUNDS } from '../components/UserStoriesTab';
import { useToast } from '../components/Toast';
import LoadingSpinner from '../components/LoadingSpinner';
import Pagination from '../components/Pagination';
import { formatDateTime } from '../utils/formatters';
import { getImageUrl, getDefaultAvatar } from '../config';
import StoryStatsPanel from './StoryStatsPanel';
import './AllStories.css';

const TABS = [
    { key: 'held', label: '⏸ محجوبة', params: { held: '1' }, blur: true, statKey: 'held' },
    // العدد في الرأس للظاهرة وحدها، والقائمة تشمل المنتهية (دليل) — فلا عدد على التبويب
    { key: 'reported', label: '🚩 مُبلَّغ عنها', params: { reported: '1' }, blur: true },
    { key: 'active', label: '🟢 نشطة', params: { status: 'active' }, statKey: 'active' },
    { key: 'highlighted', label: '⭐ في المميّزة', params: { status: 'highlighted' }, statKey: 'highlighted' },
    { key: 'archived', label: '🗂️ في الأرشيف', params: { status: 'archived' } },
    { key: 'all', label: 'الكل', params: {} },
    // 📊 لوحة الإحصاءات بدل القائمة
    { key: 'stats', label: '📊 الإحصاءات', params: null }
];

const STATUS_LABEL = { active: 'نشطة', expired: 'منتهية', deleted: 'حذفها صاحبها', removed: 'حذفها المشرف' };

const srcOf = (s) => (s.imageUrl ? getImageUrl(s.imageUrl) : archivedSrc(s.ownerArchiveUrl || s.archivedUrl));
const isLive = (s) => s.status === 'active' || s.status === 'expired';

function Thumb({ story, blur, onOpen }) {
    const [shown, setShown] = useState(!blur);
    useEffect(() => { setShown(!blur); }, [blur, story._id]);
    if (story.kind === 'text') {
        const bg = TEXT_BACKGROUNDS[story.background % TEXT_BACKGROUNDS.length] || TEXT_BACKGROUNDS[0];
        return (
            <div className="as-thumb" style={{ background: `linear-gradient(135deg, ${bg[0]}, ${bg[1]})` }}>
                <span className="as-text">{story.text}</span>
            </div>
        );
    }
    const src = srcOf(story);
    if (!src) return <div className="as-thumb as-thumb--empty">الملف غير محفوظ</div>;
    return (
        <div className="as-thumb" onClick={() => (shown ? onOpen(src) : setShown(true))} title={shown ? 'تكبير' : 'اعرض'}>
            <img src={src} alt="" loading="lazy" className={shown ? '' : 'is-blurred'} />
            {!shown && <span className="as-reveal">👁 اعرض</span>}
        </div>
    );
}

export default function AllStories({ onViewUserDetail, onCountChange }) {
    const { showToast } = useToast();
    const [tab, setTab] = useState('held');
    const [page, setPage] = useState(1);
    const [q, setQ] = useState('');
    const [query, setQuery] = useState('');
    const [data, setData] = useState(null);
    const [stats, setStats] = useState(null);
    const [loading, setLoading] = useState(true);
    const [selected, setSelected] = useState(new Set());
    const [lightbox, setLightbox] = useState(null);
    const [busy, setBusy] = useState(false);
    const current = TABS.find(t => t.key === tab);

    const load = useCallback(async () => {
        if (!current.params) { setLoading(false); return; }
        setLoading(true);
        try {
            const [list, st] = await Promise.all([
                getAllStoriesAdmin({ ...current.params, page, limit: 40, ...(query ? { q: query } : {}) }),
                getStoriesAdminStats()
            ]);
            if (list.success) setData(list.data);
            if (st.success) setStats(st.data);
        } catch (e) {
            showToast('تعذّر تحميل القصص', 'error');
        } finally {
            setLoading(false);
        }
        // eslint-disable-next-line
    }, [tab, page, query]);

    // تبديل التبويب يمسح القائمة السابقة — كانت تُعرض (أو «لا قصص هنا») حتى يصل الردّ
    useEffect(() => { setData(null); setSelected(new Set()); }, [tab, query]);
    useEffect(() => { load(); setSelected(new Set()); }, [load]);

    const toggle = (id) => setSelected(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });

    const afterChange = () => { load(); onCountChange && onCountChange(); };

    const removeOne = async (s) => {
        const where = s.inHighlights ? ` وتخرج من ${s.inHighlights} مجموعة مميّزة` : '';
        if (!window.confirm(`حذف هذه القصة؟ تختفي فوراً${where}، ويُبلَّغ صاحبها.`)) return;
        try {
            await deleteStoryAdmin(s._id);
            showToast('حُذفت القصة', 'success');
            afterChange();
        } catch (e) {
            showToast(e?.response?.data?.message || 'فشل الحذف', 'error');
        }
    };

    const releaseOne = async (s) => {
        try {
            await releaseStoryAdmin(s._id);
            showToast('أُظهرت القصة', 'success');
            afterChange();
        } catch (e) {
            showToast(e?.response?.data?.message || 'فشل الإظهار', 'error');
        }
    };

    const bulk = async (action) => {
        const ids = [...selected];
        if (!ids.length) return;
        if (action === 'remove' && !window.confirm(`حذف ${ids.length} قصة؟ يُبلَّغ أصحابها (إشعار واحد لكل صاحب).`)) return;
        setBusy(true);
        try {
            const r = await bulkStoriesAdmin(ids, action);
            showToast(r.message || 'تم', 'success');
            afterChange();
        } catch (e) {
            showToast(e?.response?.data?.message || 'فشل الإجراء', 'error');
        } finally {
            setBusy(false);
        }
    };

    const items = data?.stories || [];
    const liveIds = items.filter(isLive).map(s => s._id);
    const allSelected = liveIds.length > 0 && liveIds.every(id => selected.has(id));

    return (
        <div className="all-stories">
            <div className="as-head">
                <div>
                    <h2>📸 كل القصص</h2>
                    <p className="as-muted">
                        المحجوبة أُخفيت تلقائياً بعد 3 بلاغات حتى تراجعها. «في المميّزة» قصص يراها الناس على الملفات بعد انتهائها.
                        الحذف يشمل المنتهية ويُخرجها من المميّزة ويمحو نسخة الأرشيف.
                    </p>
                </div>
                {stats && (
                    <div className="as-stats">
                        <span><b>{stats.held}</b> محجوبة</span>
                        <span><b>{stats.reported}</b> مُبلَّغ عنها (ظاهرة)</span>
                        <span><b>{stats.active}</b> نشطة</span>
                        <span><b>{stats.highlighted}</b> في المميّزة</span>
                    </div>
                )}
            </div>

            <div className="as-toolbar">
                <div className="as-tabs">
                    {TABS.map(t => (
                        <button key={t.key} className={tab === t.key ? 'is-on' : ''} onClick={() => { setTab(t.key); setPage(1); }}>
                            {t.label}{t.statKey && stats ? ` ${stats[t.statKey]}` : ''}
                        </button>
                    ))}
                </div>
                {current.params && <form className="as-search" onSubmit={e => { e.preventDefault(); setQuery(q.trim()); setPage(1); }}>
                    <input value={q} onChange={e => setQ(e.target.value)} placeholder="ابحث في نصّ القصص…" />
                    {query && <button type="button" onClick={() => { setQ(''); setQuery(''); setPage(1); }}>✕</button>}
                </form>}
            </div>

            {!current.params && <StoryStatsPanel onViewUserDetail={onViewUserDetail} />}

            {current.params && liveIds.length > 0 && (
                <div className="as-bulk">
                    <label>
                        <input type="checkbox" checked={allSelected}
                               onChange={() => setSelected(allSelected ? new Set() : new Set(liveIds))} />
                        تحديد الصفحة
                    </label>
                    <span className="as-muted">{selected.size} محدّدة</span>
                    <button disabled={!selected.size || busy} className="as-danger" onClick={() => bulk('remove')}>🗑️ حذف المحدّد</button>
                    {(tab === 'held' || tab === 'reported') && (
                        <button disabled={!selected.size || busy} onClick={() => bulk('release')}>👁 إظهار المحدّد</button>
                    )}
                </div>
            )}

            {!current.params ? null : loading && !data ? <LoadingSpinner /> : (
                <>
                    {items.length === 0 && !loading && <p className="as-muted as-empty">لا قصص هنا 🎉</p>}
                    <div className={`as-grid ${loading ? 'is-loading' : ''}`}>
                        {items.map(s => (
                            <div key={s._id} className={`as-card ${selected.has(s._id) ? 'is-selected' : ''} ${isLive(s) ? '' : 'is-ended'}`}>
                                <div className="as-thumb-wrap">
                                    <Thumb story={s} blur={!!current.blur} onOpen={setLightbox} />
                                    {isLive(s) && (
                                        <input type="checkbox" className="as-check" checked={selected.has(s._id)} onChange={() => toggle(s._id)} />
                                    )}
                                    <div className="as-badges">
                                        {s.heldAt && <span className="held">⏸ محجوبة</span>}
                                        {s.reportCount > 0 && <span className="reported">🚩 {s.reportCount}</span>}
                                        {s.inHighlights > 0 && <span className="hl">⭐ {s.inHighlights}</span>}
                                        {s.audience === 'friends' && <span>👥</span>}
                                    </div>
                                </div>
                                <div className="as-user" onClick={() => s.user && onViewUserDetail && onViewUserDetail(s.user._id)}>
                                    <img src={getImageUrl(s.user?.profileImage) || getDefaultAvatar()} alt="" onError={e => { e.target.src = getDefaultAvatar(); }} />
                                    <b>{s.user?.name || 'حساب محذوف'}</b>
                                </div>
                                <div className="as-meta">
                                    <span>{STATUS_LABEL[s.status] || s.status}</span>
                                    <span>👁 {s.viewCount}</span>
                                </div>
                                <div className="as-date">{formatDateTime(s.createdAt)}</div>
                                {s.kind !== 'text' && s.text && <div className="as-caption" title={s.text}>✍️ {s.text}</div>}
                                {isLive(s) && (
                                    <div className="as-actions">
                                        {s.heldAt && <button onClick={() => releaseOne(s)}>👁 إظهار</button>}
                                        <button className="as-danger" onClick={() => removeOne(s)}>🗑️ حذف</button>
                                    </div>
                                )}
                            </div>
                        ))}
                    </div>
                    {data?.pages > 1 && <Pagination currentPage={page} totalPages={data.pages} onPageChange={setPage} />}
                </>
            )}

            {lightbox && (
                <div className="as-lightbox" onClick={() => setLightbox(null)}>
                    <img src={lightbox} alt="" />
                </div>
            )}
        </div>
    );
}
