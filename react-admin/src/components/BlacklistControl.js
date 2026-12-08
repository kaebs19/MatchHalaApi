import React, { useEffect, useState, useCallback } from 'react';
import { getUserBlacklist, addToBlacklist, liftBlacklist } from '../services/api';
import { useToast } from './Toast';
import './BlacklistControl.css';

// ⛔ القائمة السوداء من صفحة المستخدم: إيقاف الحساب + منع التسجيل بجهازه وهويته (utils/blacklist.js)
const DURATIONS = [['7d', '7 أيام'], ['30d', '30 يوماً'], ['90d', '90 يوماً'], ['permanent', 'دائم']];
const fmt = (d) => new Date(d).toLocaleDateString('ar', { day: 'numeric', month: 'long', year: 'numeric' });

export default function BlacklistControl({ user, onChanged }) {
    const [entry, setEntry] = useState(undefined);
    const [open, setOpen] = useState(false);
    const [duration, setDuration] = useState('30d');
    const [reason, setReason] = useState('');
    const [busy, setBusy] = useState(false);
    const { showToast } = useToast();

    const load = useCallback(async () => {
        try { setEntry((await getUserBlacklist(user._id)).data || null); } catch { setEntry(null); }
    }, [user._id]);
    useEffect(() => { load(); }, [load]);

    const submit = async () => {
        if (!reason.trim()) { showToast('اكتب السبب', 'error'); return; }
        setBusy(true);
        try {
            const res = await addToBlacklist(user._id, duration, reason.trim());
            showToast(res.message, 'success');
            if (res.data && res.data.hasDevice === false) showToast('لا معرّف جهاز لهذا الحساب بعد — المنع بالهوية حتى يدخل من التطبيق', 'info');
            setOpen(false); setReason('');
            await load(); onChanged && onChanged();
        } catch (e) {
            showToast(e.response?.data?.message || 'فشلت الإضافة', 'error');
        } finally { setBusy(false); }
    };

    const lift = async () => {
        if (!window.confirm(`إزالة ${user.name} من القائمة السوداء وفك تعليق حسابه؟`)) return;
        setBusy(true);
        try {
            const res = await liftBlacklist(entry._id, true);
            showToast(res.message, 'success');
            await load(); onChanged && onChanged();
        } catch (e) {
            showToast(e.response?.data?.message || 'فشلت الإزالة', 'error');
        } finally { setBusy(false); }
    };

    if (entry === undefined) return null;
    if (entry) {
        return (
            <span className="bl-status" title={entry.reason || ''}>
                ⛔ في القائمة السوداء {entry.until ? `حتى ${fmt(entry.until)}` : 'نهائياً'}
                <button onClick={lift} disabled={busy}>إزالة</button>
            </span>
        );
    }
    return (
        <>
            <button className="admin-action-btn" style={{ background: '#c62828', color: '#fff', border: 'none' }}
                onClick={() => setOpen(true)} disabled={busy || user.role === 'admin'}>⛔ القائمة السوداء</button>
            {open && (
                <div className="modal-overlay" onClick={() => !busy && setOpen(false)}>
                    <div className="modal-content bl-modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header"><h3>⛔ إضافة {user.name} للقائمة السوداء</h3></div>
                        <div className="modal-body">
                            <ul>
                                <li>يُوقف الحساب للمدة نفسها ويُطرد من التطبيق فوراً.</li>
                                <li>يُمنع التسجيل من جديد من جهازه، وبنفس البريد أو حساب أبل/جوجل/فيسبوك حتى بعد حذف الحساب.</li>
                                <li>بانتهاء المدة يُرفع المنع ويعود الحساب تلقائياً.</li>
                            </ul>
                            <div className="bl-modal-durations">
                                {DURATIONS.map(([k, label]) => (
                                    <button key={k} className={duration === k ? 'active' : ''} onClick={() => setDuration(k)}>{label}</button>
                                ))}
                            </div>
                            <textarea placeholder="السبب (يصل المستخدم في الإشعار)" value={reason} maxLength={300}
                                onChange={(e) => setReason(e.target.value)} />
                            <div className="bl-modal-actions">
                                <button className="bl-cancel" onClick={() => setOpen(false)} disabled={busy}>إلغاء</button>
                                <button className="bl-confirm" onClick={submit} disabled={busy}>{busy ? '…' : 'إضافة'}</button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </>
    );
}
