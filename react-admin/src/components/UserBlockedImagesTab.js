// 🛡️ تبويب «الصور الممنوعة» في صفحة المستخدم — ما منعه كشف العُري من صوره، وأثره على حسابه:
// المؤكَّدة خلال 30 يوماً تمنع الرفع (3 ← 24س، 5 ← 72س، 7+ ← 7 أيام — utils/nudity/escalation.js)، والمنع القائم،
// والمراجعة نفسها كصفحة «الصور الممنوعة» («عُري فعلاً» يسجّل مخالفة ويصعّد الحساب مرة لكل صورة).

import React, { useState, useEffect, useCallback } from 'react';
import { getBlockedImages, getBlockedImagesUserSummary, reviewBlockedImage } from '../services/api';
import { BlurredImage } from '../pages/BlockedImages';
import { useToast } from './Toast';
import LoadingSpinner from './LoadingSpinner';
import { formatDateTime } from '../utils/formatters';
import '../pages/BlockedImages.css';

const SOURCES = { story: '📸 قصة', profile: '👤 صورة الملف', gallery: '🖼️ معرض الملف' };
const pct = (v) => `${Math.round((v || 0) * 100)}%`;
const until = (d) => (d === 'permanent' ? 'دائم' : formatDateTime(d));

export default function UserBlockedImagesTab({ userId, onChanged }) {
    const { showToast } = useToast();
    const [items, setItems] = useState(null);
    const [summary, setSummary] = useState(null);

    const load = useCallback(async () => {
        try {
            const [list, sum] = await Promise.all([getBlockedImages({ userId, page: 1 }), getBlockedImagesUserSummary(userId)]);
            setItems(list.data?.items || []);
            setSummary(sum.data);
        } catch (e) {
            showToast('تعذّر تحميل الصور الممنوعة', 'error');
            setItems([]);
        }
        // eslint-disable-next-line
    }, [userId]);

    useEffect(() => { load(); }, [load]);

    const review = async (item, next) => {
        try {
            const r = await reviewBlockedImage(item._id, next);
            if (r.data?.escalated) showToast('سُجّلت مخالفة وصُعّد الحساب', 'success');
            await load();
            onChanged && onChanged();
        } catch (e) {
            showToast('تعذّر الحفظ', 'error');
        }
    };

    if (!items) return <LoadingSpinner />;

    return (
        <div className="blocked-images">
            {summary && (
                <div className="bi-stats">
                    <span><b>{summary.total}</b> صورة ممنوعة</span>
                    <span><b>{summary.last7}</b> محاولة خلال 7 أيام</span>
                    <span><b>{summary.pending}</b> بانتظار المراجعة</span>
                    <span><b>{summary.confirmed}</b> مؤكَّدة</span>
                    <span><b>{summary.falsePositive}</b> خطأ في الكشف</span>
                </div>
            )}
            {summary && (summary.storyBanUntil || summary.photoBlockedUntil) && (
                <p className="bi-muted" style={{ color: '#e65100' }}>
                    🔒 ممنوع حالياً —
                    {summary.storyBanUntil ? ` القصص حتى ${until(summary.storyBanUntil)}` : ''}
                    {summary.photoBlockedUntil ? ` · تغيير الصور حتى ${until(summary.photoBlockedUntil)}` : ''}
                </p>
            )}
            <p className="bi-muted">
                الكشف وحده لا يعاقب (أغلبه صور عادية). «عُري فعلاً» يسجّل مخالفة ويصعّد الحساب مرة لكل صورة،
                والمؤكَّدة خلال 30 يوماً تمنع الرفع: 3 ← 24 ساعة، 5 ← 72 ساعة، 7 فأكثر ← 7 أيام.
            </p>
            {items.length === 0 ? <p className="bi-muted bi-empty">لم يمنع الكشف أي صورة لهذا المستخدم 🎉</p> : (
                <div className="bi-grid">
                    {items.map(item => (
                        <div key={item._id} className={`bi-card is-${item.status}`}>
                            <BlurredImage id={item._id} hasImage={item.hasImage} />
                            <div className="bi-body">
                                <small className="bi-muted">{SOURCES[item.source] || item.source} · {formatDateTime(item.createdAt)}</small>
                                {item.publishedAfterWarning && (
                                    <small style={{ color: '#e67e22', fontWeight: 600 }} title="رأى التحذير وضغط «متأكد» — «عُري فعلاً» يحذفها من ملفه">
                                        ⚠️ نُشرت بعد التحذير
                                    </small>
                                )}
                                <div className="bi-scores">
                                    <span title="إباحي">🔞 {pct(item.scores?.porn)}</span>
                                    <span title="رسوم إباحية">🎨 {pct(item.scores?.hentai)}</span>
                                    <span title="مثير">👙 {pct(item.scores?.sexy)}</span>
                                </div>
                                <div className="bi-actions">
                                    {item.status === 'pending' ? (
                                        <>
                                            <button className="bi-confirm" onClick={() => review(item, 'confirmed')}>عُري فعلاً</button>
                                            <button className="bi-false" onClick={() => review(item, 'false_positive')}>خطأ في الكشف</button>
                                        </>
                                    ) : (
                                        <>
                                            <span className="bi-status">{item.status === 'confirmed' ? '✅ عُري فعلاً' : '↩️ خطأ في الكشف'}</span>
                                            <button className="bi-link" onClick={() => review(item, 'pending')}>تراجع</button>
                                        </>
                                    )}
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
