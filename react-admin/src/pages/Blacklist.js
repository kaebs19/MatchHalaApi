import React, { useEffect, useState, useCallback } from 'react';
import { getBlacklist, liftBlacklist } from '../services/api';
import { useToast } from '../components/Toast';
import LoadingSpinner from '../components/LoadingSpinner';
import { getImageUrl, getDefaultAvatar } from '../config';
import { formatDateTime } from '../utils/formatters';
import '../components/BlacklistControl.css';
import './Blacklist.css';

// ⛔ القائمة السوداء: الإيقاف بمدة + منع التسجيل بجهاز الحساب وهويته (utils/blacklist.js).
// الإضافة من صفحة المستخدم؛ هنا المتابعة والإزالة.
const TABS = [['active', 'سارية'], ['ended', 'منتهية/مرفوعة'], ['all', 'الكل']];
const fmtDate = (d) => new Date(d).toLocaleDateString('ar', { day: 'numeric', month: 'long', year: 'numeric' });
const ACTION_AR = { register: 'تسجيل بالبريد', login: 'دخول', google: 'جوجل', apple: 'أبل', facebook: 'فيسبوك' };

export default function Blacklist({ onViewUserDetail }) {
    const [status, setStatus] = useState('active');
    const [page, setPage] = useState(1);
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const { showToast } = useToast();

    const load = useCallback(async () => {
        setLoading(true);
        try { setData((await getBlacklist({ status, page })).data); }
        catch (e) { showToast(e.response?.data?.message || 'فشل التحميل', 'error'); }
        finally { setLoading(false); }
    }, [status, page, showToast]);
    useEffect(() => { load(); }, [load]);

    const lift = async (item) => {
        const name = item.user?.name || 'الحساب';
        if (!window.confirm(`إزالة ${name} من القائمة السوداء وفك تعليق حسابه؟`)) return;
        try { showToast((await liftBlacklist(item._id, true)).message, 'success'); load(); }
        catch (e) { showToast(e.response?.data?.message || 'فشلت الإزالة', 'error'); }
    };

    return (
        <div className="blacklist-page">
            <div className="blacklist-head">
                <h2>⛔ القائمة السوداء</h2>
                {data && <span className="blacklist-stats">{data.stats.active} سارية · منها {data.stats.permanent} دائمة</span>}
            </div>
            <p className="blacklist-hint">الإضافة من صفحة المستخدم ← «⛔ القائمة السوداء». المنع بالجهاز (Keychain/vendorId) وبالبريد وحساب أبل/جوجل/فيسبوك، ويُرفع تلقائياً بانتهاء المدة.</p>
            <div className="blacklist-tabs">
                {TABS.map(([k, label]) => (
                    <button key={k} className={status === k ? 'active' : ''} onClick={() => { setStatus(k); setPage(1); }}>{label}</button>
                ))}
            </div>
            {loading ? <LoadingSpinner /> : !data?.items.length ? (
                <div className="blacklist-empty">لا سجلات</div>
            ) : (
                <div className="blacklist-list">
                    {data.items.map((it) => (
                        <div key={it._id} className={`blacklist-row ${it.isActive ? '' : 'ended'}`}>
                            <img src={it.user?.profileImage ? getImageUrl(it.user.profileImage) : getDefaultAvatar(it.user?.name || '?')} alt="" />
                            <div className="blacklist-main">
                                <div className="blacklist-name">
                                    {it.user ? (
                                        <button className="link-btn" onClick={() => onViewUserDetail && onViewUserDetail(it.user._id)}>{it.user.name}</button>
                                    ) : <span>حساب محذوف</span>}
                                    <span className={`blacklist-badge ${it.until ? '' : 'perm'}`}>
                                        {it.until ? `حتى ${fmtDate(it.until)}` : 'دائم'}
                                    </span>
                                    {!it.hasDevice && <span className="blacklist-badge muted" title="لم يدخل من التطبيق بمعرّف جهاز بعد">بلا جهاز</span>}
                                </div>
                                <div className="blacklist-reason">{it.reason}</div>
                                <div className="blacklist-meta">
                                    أُضيف {formatDateTime(it.createdAt)}{it.admin ? ` · ${it.admin.name}` : ''}
                                    {it.liftedAt && ` · رُفع ${formatDateTime(it.liftedAt)}`}
                                    {it.attempts > 0 && ` · ${it.attempts} محاولة مرفوضة`}
                                    {it.lastAttempt && ` (آخرها ${ACTION_AR[it.lastAttempt.action] || it.lastAttempt.action}${it.lastAttempt.email ? ` ${it.lastAttempt.email}` : ''})`}
                                </div>
                            </div>
                            {it.isActive && <button className="blacklist-lift" onClick={() => lift(it)}>إزالة</button>}
                        </div>
                    ))}
                </div>
            )}
            {data && data.pages > 1 && (
                <div className="blacklist-pager">
                    <button disabled={page <= 1} onClick={() => setPage(page - 1)}>السابق</button>
                    <span>{page} / {data.pages}</span>
                    <button disabled={page >= data.pages} onClick={() => setPage(page + 1)}>التالي</button>
                </div>
            )}
        </div>
    );
}
