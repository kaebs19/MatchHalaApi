// 💬 «فريق هلا» — محادثة واحدة لكل مستخدم: استلام بلاغاته ونتائجها العامة وردود المشرف وردوده هو
// القائمة (غير المقروء للفريق أولاً) + المحادثة المفتوحة بحقل ردّ. الخادم: routes/adminSupport.js

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { getSupportThreads, getSupportThread, sendSupportReply } from '../services/api';
import socketService from '../services/socket';
import { useToast } from '../components/Toast';
import LoadingSpinner from '../components/LoadingSpinner';
import Pagination from '../components/Pagination';
import { formatDateTime } from '../utils/formatters';
import { getImageUrl, getDefaultAvatar } from '../config';
import './SupportInbox.css';

const KIND = {
    received: '📥 استلام بلاغ',
    resolved: '✅ اتُّخذ إجراء',
    reviewed: '☑️ رُوجع',
    no_violation: '➖ لا مخالفة',
    cancelled: '✖️ أُلغي',
    penalty: '⚖️ عقوبة',
    message_removed: '🗑️ حذف رسالة',
    conversation_locked: '🔒 قفل محادثة',
    moderation: '🛡️ إجراء إشرافي'
};

function avatarOf(user) {
    return user?.profileImage ? getImageUrl(user.profileImage) : getDefaultAvatar(user?.name || '?');
}

function SupportInbox({ onViewUserDetail, onCountChange }) {
    const { showToast } = useToast();
    const [filter, setFilter] = useState('all');
    const [page, setPage] = useState(1);
    const [list, setList] = useState(null);
    const [openId, setOpenId] = useState(null);
    const [thread, setThread] = useState(null);
    const [text, setText] = useState('');
    const [sending, setSending] = useState(false);
    const endRef = useRef(null);

    const loadList = useCallback(async () => {
        try {
            const res = await getSupportThreads({ filter: filter === 'unread' ? 'unread' : '', page });
            if (res.success) setList(res.data);
        } catch (_) {
            showToast('تعذّر تحميل المحادثات', 'error');
        }
    }, [filter, page, showToast]);

    const loadThread = useCallback(async (userId) => {
        try {
            const res = await getSupportThread(userId);
            if (res.success) setThread(res.data);
            onCountChange && onCountChange();
        } catch (_) {
            showToast('تعذّر فتح المحادثة', 'error');
        }
    }, [onCountChange, showToast]);

    useEffect(() => { loadList(); }, [loadList]);
    useEffect(() => { if (openId) { setThread(null); loadThread(openId).then(loadList); } }, [openId]);
    useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [thread]);

    // رسالة جديدة من مستخدم ← حدّث القائمة، والمحادثة إن كانت مفتوحة
    useEffect(() => {
        const s = socketService.socket;
        if (!s) return;
        const onMsg = ({ userId }) => {
            loadList();
            if (userId && userId === openId) loadThread(openId);
        };
        s.on('support:user-message', onMsg);
        return () => s.off('support:user-message', onMsg);
    }, [loadList, loadThread, openId]);

    const send = async (e) => {
        e.preventDefault();
        const t = text.trim();
        if (!t || !openId || sending) return;
        setSending(true);
        try {
            const res = await sendSupportReply(openId, t);
            if (res.success) {
                setText('');
                setThread(th => th ? { ...th, messages: [...th.messages, res.data.message], seenByUser: false } : th);
                loadList();
            }
        } catch (err) {
            showToast(err?.response?.data?.message || 'فشل الإرسال', 'error');
        } finally {
            setSending(false);
        }
    };

    return (
        <div className="support-inbox">
            <aside className="si-list">
                <div className="si-filters">
                    {[['all', 'الكل'], ['unread', `بانتظار ردّ${list?.unreadThreads ? ` (${list.unreadThreads})` : ''}`]].map(([k, l]) => (
                        <button key={k} className={filter === k ? 'active' : ''} onClick={() => { setFilter(k); setPage(1); }}>{l}</button>
                    ))}
                </div>
                {!list ? <LoadingSpinner /> : list.threads.length === 0 ? (
                    <p className="si-muted">لا محادثات بعد — تبدأ تلقائياً مع أول بلاغ يقدّمه مستخدم.</p>
                ) : list.threads.map(t => (
                    <button key={t.userId} className={`si-row ${openId === t.userId ? 'open' : ''}`} onClick={() => setOpenId(t.userId)}>
                        <img src={avatarOf(t.user)} alt="" />
                        <div className="si-row-body">
                            <div className="si-row-top">
                                <strong>{t.user?.name || 'حساب محذوف'}</strong>
                                <span className="si-muted">{formatDateTime(t.lastMessageAt)}</span>
                            </div>
                            <div className="si-row-preview">
                                {t.lastMessage?.from === 'user' ? '' : 'الفريق: '}
                                {t.lastMessage?.text}
                            </div>
                        </div>
                        {t.unreadForTeam > 0 && <span className="si-badge">{t.unreadForTeam}</span>}
                    </button>
                ))}
                {list && list.pages > 1 && <Pagination currentPage={page} totalPages={list.pages} onPageChange={setPage} itemsPerPage={30} totalItems={list.total} />}
            </aside>

            <section className="si-thread">
                {!openId ? <p className="si-muted si-center">اختر محادثة</p> : !thread ? <LoadingSpinner /> : (
                    <>
                        <header className="si-thread-head">
                            <img src={avatarOf(thread.user)} alt="" />
                            <div>
                                <strong>{thread.user?.name || 'حساب محذوف'}</strong>
                                <div className="si-muted">{thread.user?.email}</div>
                            </div>
                            {thread.user && onViewUserDetail && (
                                <button className="si-link" onClick={() => onViewUserDetail(thread.user.id)}>فتح الحساب ←</button>
                            )}
                        </header>
                        <div className="si-messages">
                            {thread.messages.map(m => (
                                <div key={m.id} className={`si-msg ${m.from === 'user' ? 'user' : 'team'} ${m.kind !== 'text' ? 'auto' : ''}`}>
                                    {m.kind !== 'text' && (
                                        <div className="si-msg-kind">
                                            {KIND[m.kind] || m.kind}
                                            {m.categoryLabel && ` · ${m.categoryLabel}`}
                                            {m.reportedName && ` · عن «${m.reportedName}»`}
                                            {m.penalty && (m.penalty.level ? ` · المستوى ${m.penalty.level}` : ' · إجراء مباشر')}
                                        </div>
                                    )}
                                    <div className="si-msg-text">{m.text}</div>
                                    <div className="si-msg-time">{formatDateTime(m.createdAt)}</div>
                                </div>
                            ))}
                            {thread.messages.length > 0 && thread.messages[thread.messages.length - 1].from === 'team' && (
                                <div className="si-muted si-seen">{thread.seenByUser ? 'قرأها المستخدم' : 'لم يقرأها بعد'}</div>
                            )}
                            <div ref={endRef} />
                        </div>
                        <form className="si-compose" onSubmit={send}>
                            <textarea
                                value={text}
                                maxLength={2000}
                                rows={2}
                                placeholder="ردّ في «مركز البلاغات» — يصله إشعار"
                                onChange={(e) => setText(e.target.value)}
                                onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(e); }}
                            />
                            <button type="submit" disabled={sending || !text.trim()}>{sending ? '…' : 'إرسال'}</button>
                        </form>
                    </>
                )}
            </section>
        </div>
    );
}

export default SupportInbox;
