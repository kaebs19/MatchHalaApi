// 💬 «فريق هلا» — محادثة واحدة لكل مستخدم: استلام بلاغاته ونتائجها العامة وردود المشرف وردوده هو
// القائمة (غير المقروء للفريق أولاً) + المحادثة المفتوحة بحقل ردّ. الخادم: routes/adminSupport.js
// 🖼️ (١٨ ديسمبر) صور من الطرفين: زرّ إرفاق أو لصق (⌘V)، معاينة قبل الإرسال، Enter يرسل وShift+Enter سطر جديد،
//    وردود جاهزة. الحسابات المحذوفة لا تظهر (الخادم).

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { getSupportThreads, getSupportThread, sendSupportReply } from '../services/api';
import socketService from '../services/socket';
import { useToast } from '../components/Toast';
import LoadingSpinner from '../components/LoadingSpinner';
import Pagination from '../components/Pagination';
import { formatDateTime } from '../utils/formatters';
import { getImageUrl, getDefaultAvatar } from '../config';
import './SupportInbox.css';

const QUICK_REPLIES = [
    'شكراً لتواصلك، نراجع الأمر ونعود إليك قريباً.',
    'أرسل لنا لقطة شاشة توضّح المشكلة من فضلك.',
    'راجعنا الحالة واتخذنا الإجراء المناسب. شكراً لحرصك.',
    'لم نجد مخالفة في هذه الحالة، ويمكنك حظر المستخدم من ملفه إن أردت.'
];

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
    const [image, setImage] = useState(null);       // { file, preview }
    const [viewer, setViewer] = useState(null);      // رابط الصورة المكبّرة
    const endRef = useRef(null);
    const fileRef = useRef(null);
    const inputRef = useRef(null);

    const attach = (file) => {
        if (!file || !/^image\//.test(file.type)) return;
        if (file.size > 8 * 1024 * 1024) { showToast('الصورة أكبر من 8MB', 'error'); return; }
        setImage(prev => { if (prev) URL.revokeObjectURL(prev.preview); return { file, preview: URL.createObjectURL(file) }; });
    };
    const clearImage = () => setImage(prev => { if (prev) URL.revokeObjectURL(prev.preview); return null; });

    // الحقل يكبر مع النصّ حتى 6 أسطر
    useEffect(() => {
        const el = inputRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    }, [text]);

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
    useEffect(() => { if (openId) { setThread(null); clearImage(); loadThread(openId).then(loadList); } }, [openId]);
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
        if ((!t && !image) || !openId || sending) return;
        setSending(true);
        try {
            const res = await sendSupportReply(openId, t, image?.file || null);
            if (res.success) {
                setText('');
                clearImage();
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
                                {t.lastMessage?.image ? `📷 ${t.lastMessage.caption || 'صورة'}` : t.lastMessage?.text}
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
                                <div key={m.id} className={`si-msg ${m.from === 'user' ? 'user' : 'team'} ${m.kind !== 'text' ? 'auto' : ''} ${m.image ? 'has-image' : ''}`}>
                                    {m.kind !== 'text' && (
                                        <div className="si-msg-kind">
                                            {KIND[m.kind] || m.kind}
                                            {m.categoryLabel && ` · ${m.categoryLabel}`}
                                            {m.reportedName && ` · عن «${m.reportedName}»`}
                                            {m.penalty && (m.penalty.level ? ` · المستوى ${m.penalty.level}` : ' · إجراء مباشر')}
                                        </div>
                                    )}
                                    {m.image && (
                                        <button type="button" className="si-msg-image" onClick={() => setViewer(getImageUrl(m.image.url))}>
                                            <img src={getImageUrl(m.image.url)} alt="صورة مرفقة" loading="lazy"
                                                style={m.image.width && m.image.height ? { aspectRatio: `${m.image.width} / ${m.image.height}` } : undefined} />
                                        </button>
                                    )}
                                    {(m.image ? m.caption : m.text) && <div className="si-msg-text">{m.image ? m.caption : m.text}</div>}
                                    <div className="si-msg-time">{formatDateTime(m.createdAt)}</div>
                                </div>
                            ))}
                            {thread.messages.length > 0 && thread.messages[thread.messages.length - 1].from === 'team' && (
                                <div className="si-muted si-seen">{thread.seenByUser ? 'قرأها المستخدم' : 'لم يقرأها بعد'}</div>
                            )}
                            <div ref={endRef} />
                        </div>
                        <form className="si-compose" onSubmit={send}
                            onDragOver={(e) => e.preventDefault()}
                            onDrop={(e) => { e.preventDefault(); attach(e.dataTransfer.files?.[0]); }}>
                            <div className="si-quick">
                                {QUICK_REPLIES.map(q => (
                                    <button type="button" key={q} onClick={() => { setText(q); inputRef.current?.focus(); }}>{q}</button>
                                ))}
                            </div>
                            {image && (
                                <div className="si-attach-preview">
                                    <img src={image.preview} alt="" />
                                    <span>{image.file.name || 'صورة'}</span>
                                    <button type="button" onClick={clearImage} aria-label="إزالة الصورة">✕</button>
                                </div>
                            )}
                            <div className="si-compose-row">
                                <button type="button" className="si-attach" title="إرفاق صورة (أو الصقها)" onClick={() => fileRef.current?.click()}>🖼️</button>
                                <input ref={fileRef} type="file" accept="image/*" hidden
                                    onChange={(e) => { attach(e.target.files?.[0]); e.target.value = ''; }} />
                                <textarea
                                    ref={inputRef}
                                    value={text}
                                    maxLength={2000}
                                    rows={1}
                                    placeholder="اكتب ردّك… يصل المستخدم إشعار"
                                    onChange={(e) => setText(e.target.value)}
                                    onPaste={(e) => {
                                        const f = [...(e.clipboardData?.files || [])].find(x => /^image\//.test(x.type));
                                        if (f) { e.preventDefault(); attach(f); }
                                    }}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) send(e);
                                    }}
                                />
                                <button type="submit" className="si-send" disabled={sending || (!text.trim() && !image)}>
                                    {sending ? '…' : 'إرسال'}
                                </button>
                            </div>
                            <div className="si-compose-hint">Enter للإرسال · Shift+Enter لسطر جديد · الصق صورة أو اسحبها هنا</div>
                        </form>
                    </>
                )}
            </section>
            {viewer && (
                <div className="si-viewer" onClick={() => setViewer(null)}>
                    <img src={viewer} alt="" />
                </div>
            )}
        </div>
    );
}

export default SupportInbox;
