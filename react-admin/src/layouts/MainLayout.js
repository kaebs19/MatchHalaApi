import React, { useState, useEffect, useRef, lazy, Suspense } from 'react';
import Sidebar from '../components/Sidebar';

// تحميل كسول — كل صفحة chunk مستقل، فلا يحمّل الأدمن ٢٤ صفحة ليرى واحدة.
const Dashboard = lazy(() => import('../pages/Dashboard'));
const UsersManagement = lazy(() => import('../pages/UsersManagement'));
const Conversations = lazy(() => import('../pages/Conversations'));
const Swipes = lazy(() => import('../pages/Swipes'));
const Matches = lazy(() => import('../pages/Matches'));
const UserDetail = lazy(() => import('../pages/UserDetail'));
const ReportsManagement = lazy(() => import('../pages/ReportsManagement'));
const ConversationMessages = lazy(() => import('../pages/ConversationMessages'));
const Stats = lazy(() => import('../pages/Stats'));
const Settings = lazy(() => import('../pages/Settings'));
const GamesManagement = lazy(() => import('../pages/GamesManagement'));
const Ludo = lazy(() => import('../pages/Ludo'));
const StickersManagement = lazy(() => import('../pages/StickersManagement'));
const RemovalRequests = lazy(() => import('../pages/RemovalRequests'));
const SupportInbox = lazy(() => import('../pages/SupportInbox'));
const BlockedImages = lazy(() => import('../pages/BlockedImages'));
const AllStories = lazy(() => import('../pages/AllStories'));
const Profile = lazy(() => import('../pages/Profile'));
const VerificationRequests = lazy(() => import('../pages/VerificationRequests'));
const SuperLikes = lazy(() => import('../pages/SuperLikes'));
const Analytics = lazy(() => import('../pages/Analytics'));
const BannedWords = lazy(() => import('../pages/BannedWords'));
const Appeals = lazy(() => import('../pages/Appeals'));
const Newcomers = lazy(() => import('../pages/Newcomers'));
const BannedDevices = lazy(() => import('../pages/BannedDevices'));
const PermanentBans = lazy(() => import('../pages/PermanentBans'));
const MaintenancePage = lazy(() => import('../pages/MaintenancePage'));
const SensitiveContent = lazy(() => import('../pages/SensitiveContent'));
const AuditLog = lazy(() => import('../pages/AuditLog'));
const Blacklist = lazy(() => import('../pages/Blacklist'));
const MoneyRequests = lazy(() => import('../pages/MoneyRequests'));

import { getReportsStats, getAppealsStats, searchUsers, getNewcomersStats, getRemovalRequestsStats, getSupportThreads, getBlockedImagesStats, getStoriesAdminStats } from '../services/api';
import { useToast } from '../components/Toast';
import socketService from '../services/socket';
import config, { getImageUrl, getDefaultAvatar } from '../config';
import { pageTitle, getPage } from '../config/pages';
import { useRoute, navigate, goBack, replace } from '../router';
import ThemeToggle from '../components/ThemeToggle';
import PageLoader from '../components/PageLoader';
import './MainLayout.css';

function MainLayout({ onLogout, user: initialUser }) {
    // الرابط هو مصدر الحقيقة للصفحة الحالية — تحديث الصفحة وزر الرجوع
    // والروابط المباشرة كلها تعمل، وكانت كلها معطّلة مع useState وحده.
    const { page: currentPage, param: routeParam, query: routeQuery } = useRoute();
    const setCurrentPage = (p) => navigate(p);
    const selectedUserId = currentPage === 'user-detail' ? routeParam : null;
    const viewingConversationFromReport = currentPage === 'report-conversation' ? routeParam : null;
    const [pendingReportsCount, setPendingReportsCount] = useState(0);
    const [appealsStats, setAppealsStats] = useState({ pending: 0, underReview: 0, awaitingReply: 0, total: 0 });
    const [newcomersCount, setNewcomersCount] = useState(0);
    const [removalCount, setRemovalCount] = useState(0);
    const [supportCount, setSupportCount] = useState(0); // 💬 محادثات «فريق هلا» بانتظار ردّ
    const [blockedImagesCount, setBlockedImagesCount] = useState(0);
    const [heldStoriesCount, setHeldStoriesCount] = useState(0);
    const [user, setUser] = useState(initialUser);
    const [sidebarOpen, setSidebarOpen] = useState(false);
    // بحث الجوال: مطويّ خلف 🔍 حتى لا يشغل صفاً كاملاً من رأسٍ لاصق
    const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
    const searchInputRef = useRef(null);
    useEffect(() => {
        if (mobileSearchOpen) setTimeout(() => searchInputRef.current?.focus(), 50);
    }, [mobileSearchOpen]);

    // موضع التمرير يديره الراوتر: الأمام ← الأعلى، الرجوع ← الموضع السابق (router.js)
    useEffect(() => { setMobileSearchOpen(false); }, [currentPage]);

    // ارتفاع الرأس اللاصق ← متغيّر CSS: الأشرطة اللاصقة تحته (تبويبات المستخدم) تقف عند حافّته
    useEffect(() => {
        const header = document.querySelector('.top-header');
        if (!header || typeof ResizeObserver === 'undefined') return undefined;
        const sync = () => document.documentElement.style.setProperty('--admin-header-h', `${header.offsetHeight}px`);
        sync();
        const ro = new ResizeObserver(sync);
        ro.observe(header);
        return () => ro.disconnect();
    }, []);

    // Alt+→ (رجوع في الواجهة العربية) أو Alt+← كما في المتصفح — من صفحات التفاصيل
    useEffect(() => {
        const onKey = (e) => {
            if (!e.altKey || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
            const tag = (e.target && e.target.tagName) || '';
            if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
            const parent = getPage(currentPage).parent;
            if (!parent) return;
            e.preventDefault();
            goBack(parent);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [currentPage]);

    // سحبٌ من الحافّة اليمنى يفتح القائمة (RTL) — كما في التطبيقات
    useEffect(() => {
        let startX = null, startY = null;
        const onStart = (e) => {
            if (window.innerWidth > 768) return;
            const t = e.touches[0];
            // من آخر 24px عند الحافّة اليمنى فقط — لا يتعارض مع تمرير الجداول
            if (t.clientX >= window.innerWidth - 24) { startX = t.clientX; startY = t.clientY; }
        };
        const onMove = (e) => {
            if (startX === null) return;
            const t = e.touches[0];
            const dx = startX - t.clientX, dy = Math.abs(t.clientY - startY);
            if (dx > 40 && dy < 60) { setSidebarOpen(true); startX = null; }
            else if (dy > 60) startX = null;
        };
        const onEnd = () => { startX = null; };
        window.addEventListener('touchstart', onStart, { passive: true });
        window.addEventListener('touchmove', onMove, { passive: true });
        window.addEventListener('touchend', onEnd, { passive: true });
        return () => {
            window.removeEventListener('touchstart', onStart);
            window.removeEventListener('touchmove', onMove);
            window.removeEventListener('touchend', onEnd);
        };
    }, []);

    // القائمة المنزلقة: قفل تمرير الصفحة خلفها، وإغلاقها بـ Escape
    useEffect(() => {
        document.body.classList.toggle('drawer-open', sidebarOpen);
        if (!sidebarOpen) return undefined;
        const onKey = (e) => { if (e.key === 'Escape') setSidebarOpen(false); };
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('keydown', onKey);
            document.body.classList.remove('drawer-open');
        };
    }, [sidebarOpen]);
    const [showNotificationModal, setShowNotificationModal] = useState(false);
    const [notificationData, setNotificationData] = useState({
        title: '',
        body: '',
        type: 'general',
        recipients: 'all',
        link: '',
        image: ''
    });
    const [sending, setSending] = useState(false);
    const { showToast } = useToast();

    // Global search state
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState([]);
    const [showSearchDropdown, setShowSearchDropdown] = useState(false);
    const [searchLoading, setSearchLoading] = useState(false);
    const searchRef = React.useRef(null);
    const searchTimerRef = React.useRef(null);

    // Smart notification modal state
    const [notifyTarget, setNotifyTarget] = useState('all');
    const [notifyUserId, setNotifyUserId] = useState('');
    const [notifyUserLabel, setNotifyUserLabel] = useState('');
    const [notifySearchQuery, setNotifySearchQuery] = useState('');
    const [notifySearchResults, setNotifySearchResults] = useState([]);
    const [notifySearchLoading, setNotifySearchLoading] = useState(false);
    const notifySearchTimerRef = React.useRef(null);

    useEffect(() => {
        // Fetch reports stats every minute if admin
        if (user?.role === 'admin') {
            fetchReportsCount();
            fetchAppealsCount();
            fetchNewcomersCount();
            fetchRemovalCount();
            fetchSupportCount();
            fetchBlockedImagesCount();
            fetchHeldStoriesCount();
            // لا فائدة من استطلاع أربعة مسارات كل دقيقة والتبويب مخفي —
            // نوقفه عند الإخفاء ونحدّث مرة واحدة عند العودة.
            const refreshAll = () => {
                fetchReportsCount();
                fetchAppealsCount();
                    fetchNewcomersCount();
                fetchRemovalCount();
                fetchSupportCount();
                fetchBlockedImagesCount();
                fetchHeldStoriesCount();
            };
            let interval = setInterval(refreshAll, 60000);
            const onVisibility = () => {
                clearInterval(interval);
                if (!document.hidden) {
                    refreshAll();
                    interval = setInterval(refreshAll, 60000);
                }
            };
            document.addEventListener('visibilitychange', onVisibility);
            return () => {
                clearInterval(interval);
                document.removeEventListener('visibilitychange', onVisibility);
            };
        }
    }, [user]);

    // ✅ Real-time socket listeners for admin appeals notifications
    useEffect(() => {
        if (user?.role !== 'admin') return;

        const token = localStorage.getItem('token');
        if (token) socketService.connect(token);

        // طلب إذن الإشعارات (مرة واحدة فقط)
        if ('Notification' in window && Notification.permission === 'default') {
            Notification.requestPermission().catch(() => {});
        }

        // صوت تنبيه قصير (Web Audio API — بدون ملف صوت خارجي)
        // ⚠️ مشغّل واحد يُعاد استخدامه: كان كل تنبيه يُنشئ AudioContext جديداً ولا يغلقه فتتراكم
        //    (Safari على iPhone يحدّ عددها). يُغلق عند الخروج من اللوحة.
        let audioCtx = null;
        const playBeep = (freq = 880, duration = 150) => {
            try {
                if (!audioCtx || audioCtx.state === 'closed') {
                    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
                }
                const ctx = audioCtx;
                if (ctx.state === 'suspended') ctx.resume().catch(() => {});
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.connect(gain); gain.connect(ctx.destination);
                osc.frequency.value = freq;
                osc.type = 'sine';
                gain.gain.setValueAtTime(0.15, ctx.currentTime);
                gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration / 1000);
                osc.start(); osc.stop(ctx.currentTime + duration / 1000);
            } catch (e) { /* المتصفح ربما يحجب AudioContext قبل user interaction */ }
        };

        const sendBrowserNotif = (title, body) => {
            if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
                try {
                    const n = new Notification(title, { body, icon: `${process.env.PUBLIC_URL}/favicon.svg`, tag: 'appeal' });
                    n.onclick = () => { window.focus(); n.close(); };
                } catch (e) {}
            }
        };

        const handleNewAppeal = (data) => {
            setAppealsStats(prev => ({
                ...prev,
                pending: prev.pending + 1,
                total: prev.total + 1
            }));
            const title = `📩 استئناف جديد من ${data.userName || 'مستخدم'}`;
            showToast(title, 'info');
            playBeep(880, 200);                // نبضة عالية
            sendBrowserNotif(title, data.reason || 'افتح اللوحة لرؤية التفاصيل');
        };

        const handleAppealReply = (data) => {
            setAppealsStats(prev => ({
                ...prev,
                awaitingReply: prev.awaitingReply + 1
            }));
            const title = `💬 رد جديد من ${data.userName || 'مستخدم'}`;
            showToast(`${title}: ${data.preview}`, 'info');
            playBeep(660, 150);                // نبضة أقل (تمييز عن استئناف جديد)
            setTimeout(() => playBeep(880, 150), 180);   // double-beep للرد
            sendBrowserNotif(title, data.preview || 'رسالة جديدة');
        };

        socketService.onNewAppeal(handleNewAppeal);
        socketService.onAppealUserReply(handleAppealReply);
        // 💬 ردّ مستخدم في «فريق هلا» ← الشارة فوراً
        const handleSupportMessage = () => fetchSupportCount();
        socketService.socket?.on('support:user-message', handleSupportMessage);

        return () => {
            socketService.socket?.off('support:user-message', handleSupportMessage);
            socketService.offNewAppeal(handleNewAppeal);
            socketService.offAppealUserReply(handleAppealReply);
            if (audioCtx && audioCtx.state !== 'closed') audioCtx.close().catch(() => {});
        };
    }, [user, showToast]);

    // ✅ البحث عند Enter فقط — لا live search
    useEffect(() => {
        if (searchQuery.trim().length === 0) {
            setSearchResults([]);
            setShowSearchDropdown(false);
        }
    }, [searchQuery]);

    const executeSearch = async () => {
        const q = searchQuery.trim();
        if (q.length < 1) return;
        setSearchLoading(true);
        try {
            const res = await searchUsers(q);
            if (res.success) {
                setSearchResults(res.data?.users || res.data || []);
                setShowSearchDropdown(true);
            }
        } catch (err) {
            console.error('Search error:', err);
        } finally {
            setSearchLoading(false);
        }
    };

    // Click outside to close search dropdown
    useEffect(() => {
        const handleClickOutside = (e) => {
            if (searchRef.current && !searchRef.current.contains(e.target)) {
                setShowSearchDropdown(false);
            }
        };
        const handleEsc = (e) => {
            if (e.key === 'Escape') setShowSearchDropdown(false);
        };
        document.addEventListener('mousedown', handleClickOutside);
        document.addEventListener('keydown', handleEsc);
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('keydown', handleEsc);
        };
    }, []);

    // Notify modal user search debounce
    useEffect(() => {
        if (notifySearchQuery.trim().length < 2) {
            setNotifySearchResults([]);
            return;
        }
        if (notifySearchTimerRef.current) clearTimeout(notifySearchTimerRef.current);
        notifySearchTimerRef.current = setTimeout(async () => {
            setNotifySearchLoading(true);
            try {
                const res = await searchUsers(notifySearchQuery.trim());
                if (res.success) {
                    setNotifySearchResults(res.data?.users || res.data || []);
                }
            } catch (err) {
                console.error('Notify search error:', err);
            } finally {
                setNotifySearchLoading(false);
            }
        }, 300);
        return () => { if (notifySearchTimerRef.current) clearTimeout(notifySearchTimerRef.current); };
    }, [notifySearchQuery]);

    const handleSearchResultClick = (userId) => {
        setShowSearchDropdown(false);
        setSearchQuery('');
        handleViewUserDetail(userId);
    };

    const handleSmartNotification = async (e) => {
        e.preventDefault();
        if (!notificationData.title || !notificationData.body) {
            showToast('العنوان والمحتوى مطلوبان', 'error');
            return;
        }
        if (notifyTarget === 'specific' && !notifyUserId) {
            showToast('اختر مستخدم أولاً', 'error');
            return;
        }
        try {
            setSending(true);
            if (notifyTarget === 'all') {
                // Send to all users using existing endpoint
                const token = localStorage.getItem('token');
                const response = await fetch(config.API_URL + '/notifications/send', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
                    body: JSON.stringify({ ...notificationData, recipients: 'all' })
                });
                const data = await response.json();
                if (data.success) {
                    showToast('تم إرسال الإشعار لجميع المستخدمين', 'success');
                } else {
                    showToast(data.message || 'فشل الإرسال', 'error');
                }
            } else {
                // Send to specific user — نفس مسار البث ليدعم link + image
                const token = localStorage.getItem('token');
                const response = await fetch(config.API_URL + '/notifications/send', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
                    body: JSON.stringify({
                        ...notificationData,
                        recipients: 'specific',
                        targetUserIds: [notifyUserId]
                    })
                });
                const data = await response.json();
                if (data.success) {
                    showToast('تم إرسال الإشعار للمستخدم ' + notifyUserLabel, 'success');
                } else {
                    showToast(data.message || 'فشل الإرسال', 'error');
                }
            }
            setShowNotificationModal(false);
            setNotificationData({ title: '', body: '', type: 'general', recipients: 'all', link: '', image: '' });
            setNotifyTarget('all');
            setNotifyUserId('');
            setNotifyUserLabel('');
            setNotifySearchQuery('');
            setNotifySearchResults([]);
        } catch (error) {
            console.error('Notification error:', error);
            showToast('فشل إرسال الإشعار', 'error');
        } finally {
            setSending(false);
        }
    };

    const fetchReportsCount = async () => {
        try {
            const response = await getReportsStats();
            if (response.success) {
                setPendingReportsCount(response.data.pending || 0);
            }
        } catch (error) {
            console.error('خطأ في جلب عدد البلاغات:', error);
        }
    };

    const fetchAppealsCount = async () => {
        try {
            const response = await getAppealsStats();
            if (response.success) {
                setAppealsStats(response.data);
            }
        } catch (error) {
            console.error('خطأ في جلب عدد المراجعات:', error);
        }
    };

    // طلبات الإزالة الجديدة (لم يفتحها مشرف بعد)
    const fetchRemovalCount = async () => {
        try {
            const response = await getRemovalRequestsStats();
            if (response.success) setRemovalCount(response.data.new || 0);
        } catch (error) {
            console.error('خطأ في جلب عدد طلبات الإزالة:', error);
        }
    };

    // 💬 محادثات «فريق هلا» فيها رسالة من المستخدم لم يفتحها مشرف
    const fetchSupportCount = async () => {
        try {
            const response = await getSupportThreads({ filter: 'unread' });
            if (response.success) setSupportCount(response.data.unreadThreads || 0);
        } catch (error) {
            console.error('خطأ في جلب عدد محادثات فريق هلا:', error);
        }
    };

    // 📸 قصص محجوبة بالبلاغات تنتظر المراجعة
    const fetchHeldStoriesCount = async () => {
        try {
            const response = await getStoriesAdminStats();
            if (response.success) setHeldStoriesCount(response.data.held || 0);
        } catch (error) {
            console.error('خطأ في جلب عدد القصص المحجوبة:', error);
        }
    };

    // 🛡️ صور منعها كشف العُري ولم تُراجَع
    const fetchBlockedImagesCount = async () => {
        try {
            const response = await getBlockedImagesStats();
            if (response.success) setBlockedImagesCount(response.data.pending || 0);
        } catch (error) {
            console.error('خطأ في جلب عدد الصور الممنوعة:', error);
        }
    };

    const fetchNewcomersCount = async () => {
        try {
            const response = await getNewcomersStats();
            if (response.success) {
                setNewcomersCount(response.data.needsReview || 0);
            }
        } catch (error) {
            console.error('خطأ في جلب عدد الحسابات الجديدة:', error);
        }
    };

    const handleUserUpdate = (updatedUser) => {
        setUser(updatedUser);
        localStorage.setItem('user', JSON.stringify(updatedUser));
    };

    const handleViewUserDetail = (userId) => navigate('user-detail', userId);

    const handleBackFromUserDetail = () => goBack('users');

    const handleViewConversation = (conversationId) => navigate('report-conversation', conversationId);

    const handleBackFromReportConversation = () => goBack('reports');

    const renderPage = () => {
        switch (currentPage) {
            case 'dashboard':
                return <Dashboard user={user} onPageChange={setCurrentPage} />;
            case 'users':
                return <UsersManagement onViewDetail={handleViewUserDetail} initialTab="users" />;
            case 'premium-users':
                return <UsersManagement onViewDetail={handleViewUserDetail} initialTab="premium" />;
            case 'conversations':
                return <Conversations onViewUserDetail={handleViewUserDetail} />;
            case 'swipes':
                return <Swipes />;
            case 'matches':
                return <Matches />;
            case 'reports':
                return <ReportsManagement initialTab="reports" onViewUserDetail={handleViewUserDetail} onViewConversation={handleViewConversation} />;
            case 'report-conversation':
                return <ConversationMessages conversationId={viewingConversationFromReport} onBack={handleBackFromReportConversation} onViewUser={handleViewUserDetail} />;
            case 'stats':
                return <Stats />;
            case 'settings':
                return <Settings />;
            case 'profile':
                return <Profile user={user} onUserUpdate={handleUserUpdate} />;
            case 'verification-requests':
                return <VerificationRequests />;
            case 'analytics':
                return <Analytics onViewUserDetail={handleViewUserDetail} />;
            case 'super-likes':
                return <SuperLikes />;
            case 'appeals':
                return <Appeals onViewUserDetail={handleViewUserDetail} />;
            case 'newcomers':
                return <Newcomers onViewUserDetail={handleViewUserDetail} />;
            case 'banned-devices':
                return <BannedDevices onViewUserDetail={handleViewUserDetail} onPageChange={setCurrentPage} />;
            case 'permanent-bans':
                return <PermanentBans onViewUserDetail={handleViewUserDetail} />;
            case 'blacklist':
                return <Blacklist onViewUserDetail={handleViewUserDetail} />;
            case 'money-requests':
                return <MoneyRequests onViewUserDetail={handleViewUserDetail} />;
            case 'banned-words':
                return <BannedWords onViewUserDetail={handleViewUserDetail} onViewConversation={handleViewConversation} />;
            case 'sensitive-content':
                return <SensitiveContent onViewUserDetail={handleViewUserDetail} />;
            case 'games':
                return <GamesManagement />;
            case 'ludo':
                return <Ludo initialTab={routeQuery?.tab} onViewUserDetail={handleViewUserDetail}
                    onTabChange={(tab) => replace('ludo', null, tab && tab !== 'overview' ? { tab } : null, { silent: true })} />;
            case 'stickers':
                return <StickersManagement />;
            case 'all-stories':
                return <AllStories onViewUserDetail={handleViewUserDetail} onCountChange={fetchHeldStoriesCount} />;
            case 'blocked-images':
                return <BlockedImages onViewUserDetail={handleViewUserDetail} onCountChange={fetchBlockedImagesCount} />;
            case 'support':
                return <SupportInbox onViewUserDetail={handleViewUserDetail} onCountChange={fetchSupportCount} />;
            case 'removal-requests':
                return <RemovalRequests onViewUserDetail={handleViewUserDetail} onCountChange={fetchRemovalCount} />;
            case 'maintenance':
                return <MaintenancePage />;
            case 'user-detail':
                // key: مستخدم آخر = تركيب جديد — كانت تبويبات تُحمَّل «إن كانت فارغة» تعرض بيانات المستخدم السابق
                return <UserDetail key={selectedUserId} userId={selectedUserId} onBack={handleBackFromUserDetail} onNavigateToUser={handleViewUserDetail} onViewConversation={handleViewConversation}
                    initialTab={routeQuery?.tab}
                    onTabChange={(tab) => replace('user-detail', selectedUserId, tab && tab !== 'info' ? { tab } : null, { silent: true })} />;
            case 'audit-log':
                return <AuditLog initialTarget={routeQuery?.target} />;
            default:
                return <Dashboard user={user} onPageChange={setCurrentPage} />;
        }
    };

    return (
        <div className="main-layout">
            <Sidebar
                currentPage={currentPage}
                onPageChange={(p) => { setCurrentPage(p); setSidebarOpen(false); }}
                user={user}
                onProfileClick={() => { setCurrentPage('profile'); setSidebarOpen(false); }}
                isOpen={sidebarOpen}
                onClose={() => setSidebarOpen(false)}
                onLogout={onLogout}
                onSendNotification={user?.role === 'admin' ? () => { setSidebarOpen(false); setShowNotificationModal(true); } : null}
                badges={{
                    reports: pendingReportsCount,
                    appeals: appealsStats.total + appealsStats.awaitingReply,
                    newcomers: newcomersCount,
                    'removal-requests': removalCount,
                    support: supportCount,
                    'blocked-images': blockedImagesCount,
                    'all-stories': heldStoriesCount
                }}
            />

            {/* Overlay backdrop (mobile drawer) */}
            <div
                className={`sidebar-overlay ${sidebarOpen ? 'show' : ''}`}
                onClick={() => setSidebarOpen(false)}
            ></div>

            <div className="main-content">
                <header className="top-header">
                    <button
                        className="sidebar-toggle-btn"
                        onClick={() => setSidebarOpen(true)}
                        aria-label="القائمة"
                        title="القائمة"
                    >
                        ☰
                    </button>
                    <div className="header-title">
                        {getPage(currentPage).parent && (
                            <button
                                className="breadcrumb-parent"
                                onClick={() => setCurrentPage(getPage(currentPage).parent)}
                            >
                                {pageTitle(getPage(currentPage).parent)}
                            </button>
                        )}
                        <h1>{pageTitle(currentPage)}</h1>
                    </div>
                    <div className={`header-actions ${mobileSearchOpen ? 'search-open' : ''}`}>
                        {/* 🔍 على الجوال: يفتح حقل البحث بدل أن يشغل صفاً دائماً */}
                        <button
                            className="header-icon-btn mobile-only mobile-search-toggle"
                            onClick={() => setMobileSearchOpen(v => !v)}
                            aria-label="بحث"
                            title="بحث"
                        >
                            {mobileSearchOpen ? '✕' : '🔍'}
                        </button>

                        {/* Global Search Bar */}
                        <div className="global-search-container" ref={searchRef}>
                            <div className="search-input-wrapper">
                                <span className="search-icon-inner">🔍</span>
                                <input
                                    type="text"
                                    className="search-input"
                                    placeholder="بحث عن مستخدم..."
                                    value={searchQuery}
                                    ref={searchInputRef}
                                    onChange={(e) => setSearchQuery(e.target.value)}
                                    onFocus={() => { if (searchResults.length > 0) setShowSearchDropdown(true); }}
                                    onKeyDown={(e) => { if (e.key === 'Enter') executeSearch(); }}
                                />
                                {searchLoading && <span className="search-spinner"></span>}
                                {searchQuery && (
                                    <button className="search-clear-btn" onClick={() => { setSearchQuery(''); setSearchResults([]); setShowSearchDropdown(false); }}>✕</button>
                                )}
                            </div>
                            {showSearchDropdown && searchResults.length > 0 && (
                                <div className="search-results-dropdown">
                                    {searchResults.slice(0, 10).map((u) => (
                                        <div
                                            key={u._id}
                                            className="search-result-item"
                                            onClick={() => handleSearchResultClick(u._id)}
                                        >
                                            <img
                                                src={u.profileImage ? getImageUrl(u.profileImage) : getDefaultAvatar(u.name)}
                                                alt=""
                                                className="search-result-avatar"
                                                onError={(e) => { e.target.src = getDefaultAvatar(u.name); }}
                                            />
                                            <div className="search-result-info">
                                                <span className="search-result-name">{u.name}</span>
                                                <span className="search-result-email">{u.email || u.halaId || ''}</span>
                                            </div>
                                            {u.isVerified && <span className="search-verified-badge">✓</span>}
                                        </div>
                                    ))}
                                </div>
                            )}
                            {showSearchDropdown && searchQuery.trim().length >= 2 && searchResults.length === 0 && !searchLoading && (
                                <div className="search-results-dropdown">
                                    <div className="search-no-results">لا توجد نتائج</div>
                                </div>
                            )}
                        </div>
                        {/* زر إرسال إشعار */}
                        {user?.role === 'admin' && (
                            <button
                                className="header-icon-btn send-notification-btn desktop-only"
                                onClick={() => setShowNotificationModal(true)}
                                title="إرسال إشعار"
                            >
                                <span className="notification-icon">📢</span>
                            </button>
                        )}

                        {/* 🔔 الإشعارات حُذف (١٠ أكتوبر ٢٠٢٦): صفحته كانت تعرض إشعارات كل المستخدمين
                            (~2.5 مليون) بلا فلتر. البلاغات والمراجعات لها زرّاها أدناه — ظاهران على الجوال أيضاً. */}
                        {/* زر البلاغات المعلقة */}
                        {user?.role === 'admin' && pendingReportsCount > 0 && (
                            <button
                                className="header-icon-btn reports-notification-btn"
                                onClick={() => setCurrentPage('reports')}
                                title={`${pendingReportsCount} بلاغات في انتظار المراجعة`}
                            >
                                <span className="notification-icon">⚠️</span>
                                <span className="notification-badge warning">{pendingReportsCount}</span>
                            </button>
                        )}

                        {/* زر المراجعات (جديدة + ردود مستخدمين بلا قراءة) */}
                        {user?.role === 'admin' && (appealsStats.total > 0 || appealsStats.awaitingReply > 0) && (
                            <button
                                className="header-icon-btn appeals-notification-btn"
                                onClick={() => setCurrentPage('appeals')}
                                title={`${appealsStats.pending} جديدة · ${appealsStats.underReview} قيد المراجعة · ${appealsStats.awaitingReply} رد مستخدم بلا قراءة`}
                            >
                                <span className="notification-icon">📋</span>
                                <span className="notification-badge warning">
                                    {appealsStats.total + appealsStats.awaitingReply}
                                </span>
                            </button>
                        )}

                        <span className="desktop-only"><ThemeToggle /></span>

                        <button onClick={onLogout} className="logout-btn desktop-only">
                            تسجيل الخروج 🚪
                        </button>
                    </div>
                </header>

                <div className="page-content">
                    <Suspense fallback={<PageLoader />}>
                        {renderPage()}
                    </Suspense>
                </div>
            </div>

            {/* Smart Notification Modal */}
            {showNotificationModal && (
                <div className="modal-overlay" onClick={() => setShowNotificationModal(false)}>
                    <div className="notification-modal" onClick={(e) => e.stopPropagation()}>
                        <div className="modal-header">
                            <h3>📢 إرسال إشعار جديد</h3>
                            <button
                                className="close-modal-btn"
                                onClick={() => setShowNotificationModal(false)}
                            >
                                ✕
                            </button>
                        </div>

                        <form onSubmit={handleSmartNotification} className="notification-form">
                            <div className="form-group">
                                <label>الهدف</label>
                                <div className="notify-target-toggle">
                                    <button
                                        type="button"
                                        className={'notify-target-btn' + (notifyTarget === 'all' ? ' active' : '')}
                                        onClick={() => { setNotifyTarget('all'); setNotifyUserId(''); setNotifyUserLabel(''); }}
                                    >
                                        👥 جميع المستخدمين
                                    </button>
                                    <button
                                        type="button"
                                        className={'notify-target-btn' + (notifyTarget === 'specific' ? ' active' : '')}
                                        onClick={() => setNotifyTarget('specific')}
                                    >
                                        👤 مستخدم محدد
                                    </button>
                                </div>
                            </div>

                            {notifyTarget === 'specific' && (
                                <div className="form-group">
                                    <label>بحث عن المستخدم</label>
                                    {notifyUserId ? (
                                        <div className="notify-selected-user">
                                            <span>✅ {notifyUserLabel}</span>
                                            <button type="button" onClick={() => { setNotifyUserId(''); setNotifyUserLabel(''); setNotifySearchQuery(''); }}>✕</button>
                                        </div>
                                    ) : (
                                        <div className="notify-search-wrapper">
                                            <input
                                                type="text"
                                                placeholder="ابحث بالاسم أو الإيميل أو HalaID..."
                                                value={notifySearchQuery}
                                                onChange={(e) => setNotifySearchQuery(e.target.value)}
                                                className="search-input"
                                            />
                                            {notifySearchLoading && <span className="search-spinner"></span>}
                                            {notifySearchResults.length > 0 && (
                                                <div className="notify-search-results">
                                                    {notifySearchResults.slice(0, 6).map((u) => (
                                                        <div
                                                            key={u._id}
                                                            className="search-result-item"
                                                            onClick={() => {
                                                                setNotifyUserId(u._id);
                                                                setNotifyUserLabel(u.name + (u.email ? ' (' + u.email + ')' : ''));
                                                                setNotifySearchResults([]);
                                                                setNotifySearchQuery('');
                                                            }}
                                                        >
                                                            <img
                                                                src={u.profileImage ? getImageUrl(u.profileImage) : getDefaultAvatar(u.name)}
                                                                alt=""
                                                                className="search-result-avatar"
                                                                onError={(e) => { e.target.src = getDefaultAvatar(u.name); }}
                                                            />
                                                            <div className="search-result-info">
                                                                <span className="search-result-name">{u.name}</span>
                                                                <span className="search-result-email">{u.email || u.halaId || ''}</span>
                                                            </div>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}

                            <div className="form-group">
                                <label>العنوان *</label>
                                <input
                                    type="text"
                                    value={notificationData.title}
                                    onChange={(e) => setNotificationData({
                                        ...notificationData,
                                        title: e.target.value
                                    })}
                                    placeholder="عنوان الإشعار"
                                    maxLength={100}
                                    required
                                />
                            </div>

                            <div className="form-group">
                                <label>المحتوى *</label>
                                <textarea
                                    value={notificationData.body}
                                    onChange={(e) => setNotificationData({
                                        ...notificationData,
                                        body: e.target.value
                                    })}
                                    placeholder="محتوى الإشعار"
                                    maxLength={500}
                                    rows={4}
                                    required
                                />
                            </div>

                            <div className="form-group">
                                <label>نوع الإشعار</label>
                                <select
                                    value={notificationData.type}
                                    onChange={(e) => setNotificationData({
                                        ...notificationData,
                                        type: e.target.value
                                    })}
                                >
                                    <option value="general">عام</option>
                                    <option value="announcement">إعلان</option>
                                    <option value="system">نظام</option>
                                    <option value="message">رسالة</option>
                                    <option value="report">بلاغ</option>
                                </select>
                            </div>

                            <div className="form-group">
                                <label>رابط عند الضغط (اختياري)</label>
                                <select
                                    value=""
                                    onChange={(e) => {
                                        if (!e.target.value) return;
                                        setNotificationData({ ...notificationData, link: e.target.value });
                                    }}
                                >
                                    <option value="">— اختر حساب تواصل جاهز —</option>
                                    <option value="https://instagram.com/">إنستغرام</option>
                                    <option value="https://x.com/">X (تويتر)</option>
                                    <option value="https://snapchat.com/add/">سناب شات</option>
                                    <option value="https://tiktok.com/@">تيك توك</option>
                                    <option value="https://wa.me/">واتساب</option>
                                </select>
                                <input
                                    type="url"
                                    value={notificationData.link || ''}
                                    onChange={(e) => setNotificationData({
                                        ...notificationData,
                                        link: e.target.value
                                    })}
                                    placeholder="https://instagram.com/yourpage"
                                    style={{ marginTop: 8 }}
                                />
                                <small style={{ color: 'var(--text-muted)' }}>
                                    يُفتح في المتصفح عند الضغط على الإشعار. اتركه فارغاً لإشعار عادي.
                                </small>
                            </div>

                            <div className="form-group">
                                <label>صورة الإشعار (اختياري)</label>
                                <input
                                    type="url"
                                    value={notificationData.image || ''}
                                    onChange={(e) => setNotificationData({
                                        ...notificationData,
                                        image: e.target.value
                                    })}
                                    placeholder="https://matchhala.chathala.com/uploads/promo.jpg"
                                />
                                <small style={{ color: 'var(--text-muted)' }}>
                                    رابط صورة تظهر كبيرة داخل الإشعار (iOS + أندرويد). يُفضّل رابط HTTPS مباشر للصورة.
                                </small>
                                {notificationData.image ? (
                                    <img
                                        src={notificationData.image}
                                        alt="معاينة"
                                        style={{ marginTop: 8, maxWidth: '100%', maxHeight: 140, borderRadius: 8, objectFit: 'cover' }}
                                        onError={(e) => { e.target.style.display = 'none'; }}
                                        onLoad={(e) => { e.target.style.display = 'block'; }}
                                    />
                                ) : null}
                            </div>

                            <div className="modal-actions">
                                <button
                                    type="button"
                                    className="cancel-btn"
                                    onClick={() => setShowNotificationModal(false)}
                                    disabled={sending}
                                >
                                    إلغاء
                                </button>
                                <button
                                    type="submit"
                                    className="submit-btn"
                                    disabled={sending}
                                >
                                    {sending ? 'جاري الإرسال...' : (notifyTarget === 'all' ? '📢 إرسال للجميع' : '📤 إرسال للمستخدم')}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

export default MainLayout;
