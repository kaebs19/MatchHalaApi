// 📊 إحصاءات القصص في اللوحة (تبويب في «كل القصص») — GET /api/admin/stories/insights?days=
// الأيام والساعات بتوقيت الرياض. الرسوم أعمدة CSS مثل «هلا لودو».

import React, { useState, useEffect } from 'react';
import { getStoriesInsightsAdmin } from '../services/api';
import { archivedSrc, TEXT_BACKGROUNDS } from '../components/UserStoriesTab';
import LoadingSpinner from '../components/LoadingSpinner';
import { getImageUrl, getDefaultAvatar } from '../config';
import './StoryStatsPanel.css';

const pct = (n, d) => (d ? Math.round((100 * n) / d) : 0);
const fmt = (n) => (n || 0).toLocaleString('en');

function Bars({ data, valueKey, label }) {
    const max = Math.max(1, ...data.map(d => d[valueKey]));
    return (
        <div className="ss-bars" dir="ltr">
            {data.map(d => (
                <div key={d.date} className="ss-bar" title={`${d.date}: ${fmt(d[valueKey])} ${label}`}>
                    <span style={{ height: `${Math.max(2, (100 * d[valueKey]) / max)}%` }} />
                </div>
            ))}
        </div>
    );
}

function Thumb({ story }) {
    if (story.kind === 'text') {
        const bg = TEXT_BACKGROUNDS[story.background % TEXT_BACKGROUNDS.length] || TEXT_BACKGROUNDS[0];
        return <div className="ss-thumb" style={{ background: `linear-gradient(135deg, ${bg[0]}, ${bg[1]})` }}><span>{story.text}</span></div>;
    }
    const src = story.imageUrl ? getImageUrl(story.imageUrl) : archivedSrc(story.ownerArchiveUrl || story.archivedUrl);
    return <div className="ss-thumb">{src ? <img src={src} alt="" loading="lazy" /> : <span>—</span>}</div>;
}

export default function StoryStatsPanel({ onViewUserDetail }) {
    const [days, setDays] = useState(30);
    const [data, setData] = useState(null);
    const [error, setError] = useState(false);

    useEffect(() => {
        let alive = true;
        setError(false);
        getStoriesInsightsAdmin(days)
            .then(r => { if (alive) setData(r.data); })
            .catch(() => { if (alive) setError(true); });
        return () => { alive = false; };
    }, [days]);

    if (error && !data) return <p className="ss-muted">تعذّر تحميل الإحصاءات</p>;
    if (!data) return <LoadingSpinner />;
    const t = data.totals;
    const maxHour = Math.max(1, ...data.byHour);

    return (
        <div className="story-stats">
            <div className="ss-period">
                {[7, 30, 90].map(d => (
                    <button key={d} className={days === d ? 'is-on' : ''} onClick={() => setDays(d)}>{d} يوماً</button>
                ))}
            </div>

            <div className="ss-kpis">
                <div className="ss-kpi ss-kpi--hero"><b>{fmt(t.stories)}</b><span>قصة منشورة</span><small>من {fmt(t.posters)} مستخدماً</small></div>
                <div className="ss-kpi"><b>{fmt(t.views)}</b><span>مشاهدة</span><small>متوسط {fmt(t.avgViews)} للقصة</small></div>
                <div className="ss-kpi"><b>{fmt(t.reactions)}</b><span>تفاعل</span></div>
                <div className="ss-kpi"><b>{fmt(t.replies)}</b><span>ردّ</span></div>
                <div className="ss-kpi"><b>{fmt(t.screenshots)}</b><span>لقطة شاشة</span></div>
                <div className="ss-kpi ss-kpi--warn"><b>{fmt(t.reported)}</b><span>مُبلَّغ عنها</span><small>{fmt(t.held)} محجوبة</small></div>
                <div className="ss-kpi ss-kpi--danger"><b>{fmt(t.removed)}</b><span>حذفها المشرف</span></div>
                <div className="ss-kpi ss-kpi--danger"><b>{fmt(t.blockedNudity)}</b><span>منعها كشف العُري</span></div>
            </div>

            <div className="ss-grid">
                <section className="ss-card">
                    <h4>القصص يومياً</h4>
                    <Bars data={data.daily} valueKey="stories" label="قصة" />
                    <div className="ss-axis" dir="ltr"><span>{data.daily[0]?.date}</span><span>{data.daily[data.daily.length - 1]?.date}</span></div>
                </section>
                <section className="ss-card">
                    <h4>المشاهدات يومياً</h4>
                    <Bars data={data.daily} valueKey="views" label="مشاهدة" />
                    <div className="ss-axis" dir="ltr"><span>{data.daily[0]?.date}</span><span>{data.daily[data.daily.length - 1]?.date}</span></div>
                </section>
                <section className="ss-card">
                    <h4>ساعات النشر (الرياض)</h4>
                    <div className="ss-bars ss-bars--hours" dir="ltr">
                        {data.byHour.map((n, h) => (
                            <div key={h} className="ss-bar" title={`${h}:00 — ${n} قصة`}>
                                <span style={{ height: `${Math.max(2, (100 * n) / maxHour)}%` }} />
                            </div>
                        ))}
                    </div>
                    <div className="ss-axis" dir="ltr"><span>0</span><span>6</span><span>12</span><span>18</span><span>23</span></div>
                </section>
                <section className="ss-card">
                    <h4>استعمال الميزات</h4>
                    {[
                        ['قصص نصّية', t.text], ['للأصدقاء فقط', t.friendsOnly], ['باستطلاع', t.withPoll],
                        ['بـ«اسألني»', t.withAsk], ['محفوظة في الأرشيف', t.archived], ['حذفها أصحابها', t.deletedByOwner]
                    ].map(([label, n]) => (
                        <div key={label} className="ss-share">
                            <span>{label}</span>
                            <div className="ss-share-bar"><span style={{ width: `${pct(n, t.stories)}%` }} /></div>
                            <b>{pct(n, t.stories)}%</b>
                        </div>
                    ))}
                    <p className="ss-muted">مجموعات مميّزة على الملفات: {fmt(t.highlights)}</p>
                </section>
            </div>

            <div className="ss-grid">
                <section className="ss-card">
                    <h4>الأكثر مشاهدة</h4>
                    <div className="ss-top">
                        {data.topStories.map(s => (
                            <div key={s._id} className="ss-top-item" onClick={() => s.user && onViewUserDetail && onViewUserDetail(s.user._id)}>
                                <Thumb story={s} />
                                <b>{s.user?.name || 'حساب محذوف'}</b>
                                <small>👁 {fmt(s.viewCount)}{s.reportCount > 0 ? ` · 🚩 ${s.reportCount}` : ''}</small>
                            </div>
                        ))}
                    </div>
                </section>
                <section className="ss-card">
                    <h4>الأكثر نشراً</h4>
                    {data.topPosters.map(p => (
                        <div key={p.userId} className="ss-poster" onClick={() => onViewUserDetail && onViewUserDetail(p.userId)}>
                            <img src={getImageUrl(p.profileImage) || getDefaultAvatar()} alt="" onError={e => { e.target.src = getDefaultAvatar(); }} />
                            <b>{p.name || 'حساب محذوف'}</b>
                            <span>{fmt(p.stories)} قصة · 👁 {fmt(p.views)}</span>
                        </div>
                    ))}
                </section>
            </div>
        </div>
    );
}
