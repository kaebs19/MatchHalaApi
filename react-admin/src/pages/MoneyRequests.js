import React, { useEffect, useState, useCallback } from 'react';
import { getMoneyRequests, getUserMoneyRequests, reviewMoneyRequests } from '../services/api';
import { useToast } from '../components/Toast';
import LoadingSpinner from '../components/LoadingSpinner';
import { getImageUrl, getDefaultAvatar } from '../config';
import { formatDateTime } from '../utils/formatters';
import './Blacklist.css';
import './MoneyRequests.css';

// 💸 طلبات الأموال (utils/moneyRequest.js):
//   «محجوبة» = بيانات دفع (آيبان/محفظة) لم تصل · «تنبيه» = طلب محتمل وصل مع بطاقة تحذير للمستلم.
//   3 أشخاص خلال 7 أيام ← «🚩 يحتاج مراجعة» + إيقاف 24س للحساب الأحدث من 14 يوماً.
const CAT_AR = {
    iban: 'آيبان', crypto_wallet: 'محفظة رقمية', ask_money: 'طلب مبلغ', bank_account: 'رقم حساب',
    payment_app: 'وسيلة تحويل', gift_card: 'بطاقة هدايا', paid_offer: 'عرض بمقابل', phone: 'رقم'
};
const SOURCE_AR = { message: 'رسالة', request: 'طلب محادثة' };
const DAYS = [[1, 'يوم'], [7, '7 أيام'], [30, '30 يوماً']];

export default function MoneyRequests({ onViewUserDetail }) {
    const [days, setDays] = useState(7);
    const [status, setStatus] = useState('open');
    const [page, setPage] = useState(1);
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [open, setOpen] = useState({});   // userId → رسائله
    const { showToast } = useToast();

    const load = useCallback(async () => {
        setLoading(true);
        try { setData((await getMoneyRequests({ days, status, page })).data); }
        catch (e) { showToast(e.response?.data?.message || 'فشل التحميل', 'error'); }
        finally { setLoading(false); }
    }, [days, status, page, showToast]);
    useEffect(() => { load(); }, [load]);

    const toggle = async (id) => {
        if (open[id]) { setOpen(o => { const n = { ...o }; delete n[id]; return n; }); return; }
        try {
            const items = (await getUserMoneyRequests(id)).data.items;
            setOpen(o => ({ ...o, [id]: items }));
        } catch (e) { showToast('فشل التحميل', 'error'); }
    };

    const review = async (id, result) => {
        try { showToast((await reviewMoneyRequests(id, result)).message, 'success'); load(); }
        catch (e) { showToast(e.response?.data?.message || 'فشل الحفظ', 'error'); }
    };

    const paused = (u) => u?.restrictions?.messagingRestricted && u.restrictions.restrictionReason === 'money_request'
        && new Date(u.restrictions.messagingRestrictedUntil) > new Date();

    return (
        <div className="blacklist-page">
            <div className="blacklist-head">
                <h2>💸 طلبات الأموال</h2>
                {data && <span className="blacklist-stats">{data.stats.block || 0} محجوبة · {data.stats.warn || 0} تنبيه</span>}
            </div>
            <p className="blacklist-hint">
                «محجوبة»: آيبان أو محفظة رقمية لم تصل للطرف الآخر. «تنبيه»: طلب مبلغ/رقم حساب/وسيلة تحويل وصل مع بطاقة تحذير للمستلم.
                من طلب من 3 أشخاص خلال 7 أيام يُحال للمراجعة، والحساب الأحدث من 14 يوماً يُوقف بدء محادثاته الجديدة 24 ساعة.
            </p>
            <div className="blacklist-tabs">
                {[['open', 'لم تُراجَع'], ['all', 'الكل']].map(([k, label]) => (
                    <button key={k} className={status === k ? 'active' : ''} onClick={() => { setStatus(k); setPage(1); }}>{label}</button>
                ))}
                <span className="money-sep" />
                {DAYS.map(([d, label]) => (
                    <button key={d} className={days === d ? 'active' : ''} onClick={() => { setDays(d); setPage(1); }}>{label}</button>
                ))}
            </div>
            {loading ? <LoadingSpinner /> : !data?.items.length ? (
                <div className="blacklist-empty">لا طلبات في هذه الفترة</div>
            ) : (
                <div className="blacklist-list">
                    {data.items.map((it) => (
                        <div key={it._id} className="money-card">
                            <div className="blacklist-row money-row">
                                <img src={it.user?.profileImage ? getImageUrl(it.user.profileImage) : getDefaultAvatar(it.user?.name || '?')} alt="" />
                                <div className="blacklist-main">
                                    <div className="blacklist-name">
                                        {it.user ? (
                                            <button className="link-btn" onClick={() => onViewUserDetail && onViewUserDetail(it._id)}>{it.user.name}</button>
                                        ) : <span>حساب محذوف</span>}
                                        <span className={`blacklist-badge ${it.recipients >= 3 ? 'perm' : ''}`}>{it.recipients} أشخاص</span>
                                        {it.blocked > 0 && <span className="blacklist-badge">{it.blocked} محجوبة</span>}
                                        {paused(it.user) && <span className="blacklist-badge perm">موقوف حتى {formatDateTime(it.user.restrictions.messagingRestrictedUntil)}</span>}
                                        {it.user?.suspension?.isSuspended && <span className="blacklist-badge muted">معلّق</span>}
                                    </div>
                                    <div className="money-cats">{(it.categories || []).map(c => <span key={c}>{CAT_AR[c] || c}</span>)}</div>
                                    {(it.samples || []).map((s, i) => (
                                        <div key={i} className={`money-sample ${s.level}`}>«{s.text}»</div>
                                    ))}
                                    <div className="blacklist-meta">
                                        {it.count} طلب · آخرها {formatDateTime(it.lastAt)}
                                        {it.user?.createdAt && ` · انضم ${formatDateTime(it.user.createdAt)}`}
                                    </div>
                                </div>
                                <div className="money-actions">
                                    <button onClick={() => toggle(String(it._id))}>{open[it._id] ? 'إخفاء' : 'كل الرسائل'}</button>
                                    {status === 'open' && <button onClick={() => review(String(it._id), 'ok')}>سليمة</button>}
                                    {status === 'open' && <button className="danger" onClick={() => review(String(it._id), 'scam')}>احتيال</button>}
                                </div>
                            </div>
                            {open[it._id] && (
                                <div className="money-thread">
                                    {open[it._id].map(m => (
                                        <div key={m._id} className={`money-sample ${m.level}`}>
                                            <span className="money-to">{SOURCE_AR[m.source] || m.source} ← {m.recipient?.name || '—'} · {formatDateTime(m.createdAt)}</span>
                                            «{m.text}»
                                        </div>
                                    ))}
                                </div>
                            )}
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
