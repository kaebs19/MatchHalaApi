import React, { useState, useEffect, useRef } from 'react';
import { getAllUsers, deleteUser, toggleUserActive, updateUser, suspendUser, unsuspendUser, banUser, sendUserNotification, setUserViolations } from '../services/api';
import { useToast } from '../components/Toast';
import EditUserModal from '../components/EditUserModal';
import Pagination from '../components/Pagination';
import { TableRowSkeleton } from '../components/Skeleton';
import { getImageUrl, getDefaultAvatar } from '../config';
import { formatDate } from '../utils/formatters';
import { bestLocation, sourceLabel, mapsUrl, formatCoords } from '../utils/location';
import ConfirmModal from '../components/ConfirmModal';
import { navigate } from '../router';
import { deviceSummary } from '../utils/device';
import './Users.css';

// 🔙 حالة القائمة تبقى عند العودة من صفحة مستخدم (كانت تعود للصفحة 1 بلا بحث ولا فلاتر).
//    sessionStorage: لكل تبويب متصفح، تُنسى بإغلاقه. أي فشل في التخزين ← القيم الافتراضية.
const LIST_STATE_KEY = 'admin.users.listState.v1';
const loadListState = () => {
    try { return JSON.parse(sessionStorage.getItem(LIST_STATE_KEY)) || {}; } catch { return {}; }
};

function Users({ onViewDetail }) {
    const [saved] = useState(loadListState);
    const [users, setUsers] = useState([]);
    const [filteredUsers, setFilteredUsers] = useState([]);
    const [paginatedUsers, setPaginatedUsers] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [searchTerm, setSearchTerm] = useState(saved.searchTerm ?? '');
    const [totalServerPages, setTotalServerPages] = useState(1);
    const [totalServerCount, setTotalServerCount] = useState(0);
    const [searchTimer, setSearchTimer] = useState(null);
    const [filterStatus, setFilterStatus] = useState(saved.filterStatus ?? 'all');
    const [filterRole, setFilterRole] = useState(saved.filterRole ?? 'all');
    const [filterAuthProvider, setFilterAuthProvider] = useState(saved.filterAuthProvider ?? 'all');
    const [filterBanned, setFilterBanned] = useState(saved.filterBanned ?? 'all');
    const [filterGender, setFilterGender] = useState(saved.filterGender ?? 'all');
    const [filterPremium, setFilterPremium] = useState(saved.filterPremium ?? 'all');
    const [filterOnline, setFilterOnline] = useState(saved.filterOnline ?? 'all');
    const [newToday, setNewToday] = useState(saved.newToday ?? false);
    const [filterSource, setFilterSource] = useState(saved.filterSource ?? 'all');   // مصدر التسجيل: web | ios | android
    const [filterDevice, setFilterDevice] = useState(saved.filterDevice ?? 'all');   // none = بلا أي معرّف جهاز
    const [debouncedSearch, setDebouncedSearch] = useState(saved.debouncedSearch ?? '');
    const [serverStats, setServerStats] = useState(null);
    const fetchSeq = useRef(0);
    const [showDeleteModal, setShowDeleteModal] = useState(false);
    const [userToDelete, setUserToDelete] = useState(null);
    const [showEditModal, setShowEditModal] = useState(false);
    const [userToEdit, setUserToEdit] = useState(null);
    const [currentPage, setCurrentPage] = useState(saved.currentPage ?? 1);
    const [itemsPerPage, setItemsPerPage] = useState(saved.itemsPerPage ?? 20);
    const [sortField, setSortField] = useState(saved.sortField ?? 'createdAt');
    const [sortOrder, setSortOrder] = useState(saved.sortOrder ?? 'desc');
    const [showFilters, setShowFilters] = useState(saved.showFilters ?? false);
    // ✅ Quick Actions State
    const [quickActionUser, setQuickActionUser] = useState(null);
    const [showQuickActions, setShowQuickActions] = useState(false);
    const [showPhotoPreview, setShowPhotoPreview] = useState(null);
    const [showQuickNotify, setShowQuickNotify] = useState(false);
    const [quickNotifyForm, setQuickNotifyForm] = useState({ title: '', body: '' });
    const [quickActionLoading, setQuickActionLoading] = useState(false);
    const toast = useToast();

    useEffect(() => {
        try {
            sessionStorage.setItem(LIST_STATE_KEY, JSON.stringify({
                searchTerm, debouncedSearch, filterStatus, filterRole, filterAuthProvider, filterBanned, filterGender,
                filterPremium, filterOnline, newToday, filterSource, filterDevice, currentPage, itemsPerPage,
                sortField, sortOrder, showFilters
            }));
        } catch { /* التخزين ممنوع — لا شيء */ }
    }, [searchTerm, debouncedSearch, filterStatus, filterRole, filterAuthProvider, filterBanned, filterGender,
        filterPremium, filterOnline, newToday, filterSource, filterDevice, currentPage, itemsPerPage,
        sortField, sortOrder, showFilters]);

    // ⚠️ الفلاتر كلها في السيرفر — كانت تُطبَّق هنا على الصفحة المحمّلة وحدها (20 من ~70 ألفاً)
    useEffect(() => { fetchUsers(); }, [currentPage, itemsPerPage, sortField, sortOrder, debouncedSearch,
        filterStatus, filterRole, filterAuthProvider, filterBanned, filterGender, filterPremium, filterOnline, newToday,
        filterSource, filterDevice]);
    useEffect(() => { setFilteredUsers(users); setPaginatedUsers(users); }, [users]);

    const fetchUsers = async () => {
        const seq = ++fetchSeq.current;
        try {
            setLoading(true);
            const response = await getAllUsers(currentPage, itemsPerPage, debouncedSearch, sortField, sortOrder,
                filterStatus === 'all' ? '' : filterStatus,
                { role: filterRole, auth: filterAuthProvider, banned: filterBanned, gender: filterGender,
                  premium: filterPremium, online: filterOnline, newToday: newToday ? 'true' : '',
                  source: filterSource, device: filterDevice });
            // ردّ قديم وصل بعد أحدث منه (تبديل فلاتر سريع) — يُهمل
            if (seq !== fetchSeq.current) return;
            if (response.success) {
                setUsers(response.data.users);
                // ‹ › في صفحة المستخدم: تنقّل بين نتائج هذه الصفحة بفلاترها (UserDetail يقرأها)
                try {
                    sessionStorage.setItem('admin.users.navIds', JSON.stringify(
                        (response.data.users || []).map(u => ({ id: u._id, name: u.name }))
                    ));
                } catch { /* التخزين ممنوع */ }
                setTotalServerPages(response.data.totalPages || 1);
                setTotalServerCount(response.data.total || 0);
                if (response.data.stats) setServerStats(response.data.stats);
                setError('');
            }
        } catch (err) {
            if (seq === fetchSeq.current) setError(err.response?.data?.message || 'فشل تحميل المستخدمين');
        } finally {
            if (seq === fetchSeq.current) setLoading(false);
        }
    };

    // يغيّر فلتراً ويعود للصفحة الأولى
    const pick = (setter) => (value) => { setter(value); setCurrentPage(1); };

    const handleSort = (field) => {
        if (sortField === field) setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
        else { setSortField(field); setSortOrder('asc'); }
    };

    const getSortIcon = (field) => {
        if (sortField !== field) return '⇅';
        return sortOrder === 'asc' ? '↑' : '↓';
    };

    const handleToggleActive = async (userId) => {
        try {
            const user = users.find(u => u._id === userId);
            const response = await toggleUserActive(userId);
            if (response.success) {
                setUsers(users.map(u => u._id === userId ? { ...u, isActive: !u.isActive } : u));
                toast.success(`تم ${user.isActive ? 'إلغاء تفعيل' : 'تفعيل'} المستخدم`);
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'فشل التحديث');
        }
    };

    // ✅ تعليق سريع (auto — المستوى التالي)
    const handleQuickSuspend = async (userId) => {
        try {
            const user = users.find(u => u._id === userId);
            const nextLevel = Math.min((user?.suspension?.level || 0) + 1, 5);
            const levelNames = { 1: '24 ساعة', 2: '48 ساعة', 3: '3 أيام', 4: '7 أيام', 5: 'دائم' };
            const res = await suspendUser(userId, 'auto', 'تعليق سريع من قائمة المستخدمين');
            if (res.success) {
                toast.success(`تم تعليق ${user?.name} — المستوى ${nextLevel} (${levelNames[nextLevel]})`);
                fetchUsers();
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'فشل التعليق');
        }
    };

    // ✅ فك التعليق
    const handleQuickUnsuspend = async (userId) => {
        try {
            const user = users.find(u => u._id === userId);
            const res = await unsuspendUser(userId);
            if (res.success) {
                toast.success(`تم إلغاء تعليق ${user?.name}`);
                fetchUsers();
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'فشل إلغاء التعليق');
        }
    };

    // ✅ Quick Actions
    const openQuickActions = (user) => { setQuickActionUser(user); setShowQuickActions(true); };

    const handleQuickBan = async () => {
        if (!quickActionUser) return;
        setQuickActionLoading(true);
        try {
            const res = await banUser(quickActionUser._id);
            if (res.success) {
                toast.success(quickActionUser.bannedWords?.isBanned ? `تم فك حظر ${quickActionUser.name}` : `تم حظر ${quickActionUser.name}`);
                fetchUsers();
                setShowQuickActions(false);
            }
        } catch (err) { toast.error(err.response?.data?.message || 'فشل'); }
        finally { setQuickActionLoading(false); }
    };

    const handleQuickResetViolations = async () => {
        if (!quickActionUser) return;
        setQuickActionLoading(true);
        try {
            const res = await setUserViolations(quickActionUser._id, 0);
            if (res.success) {
                toast.success(`تم تصفير مخالفات ${quickActionUser.name}`);
                fetchUsers();
                setShowQuickActions(false);
            }
        } catch (err) { toast.error(err.response?.data?.message || 'فشل'); }
        finally { setQuickActionLoading(false); }
    };

    const handleQuickNotify = async () => {
        if (!quickActionUser || !quickNotifyForm.title) return;
        setQuickActionLoading(true);
        try {
            const res = await sendUserNotification(quickActionUser._id, quickNotifyForm.title, quickNotifyForm.body);
            if (res.success) {
                toast.success(`تم إرسال إشعار لـ ${quickActionUser.name}`);
                setShowQuickNotify(false);
                setQuickNotifyForm({ title: '', body: '' });
                setShowQuickActions(false);
            }
        } catch (err) { toast.error(err.response?.data?.message || 'فشل'); }
        finally { setQuickActionLoading(false); }
    };

    const openEditModal = (user) => { setUserToEdit(user); setShowEditModal(true); };

    const handleEditUser = async (userData) => {
        try {
            const response = await updateUser(userToEdit._id, userData);
            if (response.success) {
                setUsers(users.map(u => u._id === userToEdit._id ? { ...u, ...userData } : u));
                setShowEditModal(false);
                setUserToEdit(null);
                toast.success('تم تحديث البيانات');
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'فشل التحديث');
            throw err;
        }
    };

    const confirmDelete = (user) => { setUserToDelete(user); setShowDeleteModal(true); };

    // ☑️ تحديد متعدد + تعليق جماعي — يمرّ على PUT /users/:id/suspend لكل حساب فتنطبق آثاره كلها (خروج، إشعار، سجلّ)
    const [selected, setSelected] = useState(() => new Set());
    const [bulkOpen, setBulkOpen] = useState(false);
    const [bulkForm, setBulkForm] = useState({ duration: '3d', reason: '', notify: true });
    const [bulkProgress, setBulkProgress] = useState(null); // { done, total, failed }
    useEffect(() => { setSelected(new Set()); }, [users]);
    const toggleSelect = (id) => setSelected(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });
    const allOnPageSelected = paginatedUsers.length > 0 && paginatedUsers.every(u => selected.has(u._id));
    const toggleSelectAll = () => setSelected(allOnPageSelected ? new Set() : new Set(paginatedUsers.map(u => u._id)));
    const runBulkSuspend = async () => {
        const ids = [...selected];
        let done = 0, failed = 0;
        setBulkProgress({ done, total: ids.length, failed });
        for (const id of ids) {
            try {
                const r = await suspendUser(id, bulkForm.duration, bulkForm.reason || 'إجراء جماعي من قائمة المستخدمين', bulkForm.notify);
                if (!r.success) failed++;
            } catch { failed++; }
            done++;
            setBulkProgress({ done, total: ids.length, failed });
        }
        toast[failed ? 'warning' : 'success'](failed ? `عُلّق ${done - failed} وفشل ${failed}` : `تم تعليق ${done} حساباً`);
        setBulkOpen(false);
        setBulkProgress(null);
        setSelected(new Set());
        fetchUsers();
    };

    const handleDelete = async () => {
        if (!userToDelete) return;
        try {
            const response = await deleteUser(userToDelete._id);
            if (response.success) {
                setUsers(users.filter(u => u._id !== userToDelete._id));
                setShowDeleteModal(false);
                setUserToDelete(null);
                toast.success(`تم حذف ${userToDelete.name}`);
            }
        } catch (err) {
            toast.error(err.response?.data?.message || 'فشل الحذف');
        }
    };

    const resetFilters = () => {
        setSearchTerm(''); setDebouncedSearch(''); setFilterStatus('all'); setFilterRole('all');
        setFilterAuthProvider('all'); setFilterBanned('all'); setFilterGender('all');
        setFilterPremium('all'); setFilterOnline('all'); setNewToday(false); setCurrentPage(1);
        setFilterSource('all'); setFilterDevice('all');
    };

    // 🔗 فتح تبويب «الحسابات المرتبطة» مباشرة (UserDetail يقرأه مرة عند فتحه)
    const openRelated = (e, userId) => {
        e.stopPropagation();
        navigate('user-detail', userId, { tab: 'related' });
    };

    // شارات الربط والمصدر — نفسها في الجدول والبطاقات
    const linkBadges = (user) => {
        const d = user.deviceLink || {};
        const src = user.signupMeta?.source;
        return (
            <>
                {d.deviceBanned && (
                    <button type="button" className="link-badge link-banned" onClick={(e) => openRelated(e, user._id)}
                        title="هذا الحساب على جهاز محظور — اضغط لعرض الحسابات المرتبطة">📵 جهاز محظور</button>
                )}
                {d.sameDevice > 0 && (
                    <button type="button" className="link-badge link-same" onClick={(e) => openRelated(e, user._id)}
                        title={`${d.sameDevice} حساب آخر على الجهاز نفسه`}>🔗 {d.sameDevice}</button>
                )}
                {user.blockedImages?.total > 0 && (
                    <button type="button" className="link-badge link-banned"
                        onClick={(e) => { e.stopPropagation(); navigate('user-detail', user._id, { tab: 'blocked-images' }); }}
                        title={`منع كشف العُري ${user.blockedImages.total} صورة له (${user.blockedImages.last7} خلال 7 أيام) — اضغط للعرض`}>
                        🛡️ {user.blockedImages.total}
                    </button>
                )}
                {d.hasDevice === false && (
                    <span className="link-badge link-nodevice" title="لا معرّف جهاز — لم يدخل من التطبيق قط (الموقع غالباً)">⚠️ بلا جهاز</span>
                )}
                {src === 'web' && user.deviceInfo?.platform !== 'web' && (
                    <span className="link-badge link-web" title="أُنشئ الحساب من المتصفح ثم استُعمل من جهاز آخر">🌐 من الموقع</span>
                )}
            </>
        );
    };

    // 📱 شارة الجهاز: الطراز المقروء + نظام التشغيل ونسخة التطبيق (المعرّف الخام في التلميح)
    const deviceChip = (user) => {
        const d = deviceSummary(user.deviceInfo);
        if (!d) return null;
        const sub = [d.os, d.app].filter(Boolean).join(' · ');
        return (
            <span className={`device-chip device-${d.kind}`} title={[d.raw, d.os, d.app && `التطبيق ${d.app}`].filter(Boolean).join(' — ')}>
                <span className="device-icon" aria-hidden="true">{d.icon}</span>
                <span className="device-text">
                    <span className="device-name">{d.name}</span>
                    {sub && <span className="device-sub" dir="ltr">{sub}</span>}
                </span>
            </span>
        );
    };

    // الإحصائيات — من السيرفر لكل المستخدمين (كاش 5 دقائق)
    const stats = serverStats || { total: totalServerCount, active: '…', banned: '…', violations: '…', premium: '…', online: '…', today: '…' };
    const fmt = (n) => typeof n === 'number' ? n.toLocaleString('en-US') : n;

    const onlyDefaults = filterStatus === 'all' && filterRole === 'all' && filterAuthProvider === 'all' && filterGender === 'all'
        && filterSource === 'all' && filterDevice === 'all';
    const quickKey = newToday ? 'today'
        : filterDevice === 'none' ? 'nodevice'
        : filterDevice === 'banned_open' ? 'bannedDevice'
        : filterBanned === 'violations' ? 'violations'
        : filterBanned === 'banned' ? 'banned'
        : filterBanned === 'suspended' ? 'suspended'
        : filterPremium === 'premium' ? 'premium'
        : filterOnline === 'online' ? 'online'
        : (filterBanned === 'all' && filterPremium === 'all' && filterOnline === 'all' && onlyDefaults) ? 'all' : null;
    const quickFilters = [
        { key: 'all', label: 'الكل', icon: '👥', fn: () => resetFilters() },
        { key: 'today', label: 'جدد اليوم', icon: '🆕', fn: () => { resetFilters(); setNewToday(true); } },
        { key: 'online', label: 'متصلين', icon: '🟢', fn: () => { resetFilters(); setFilterOnline('online'); } },
        { key: 'violations', label: 'مخالفين', icon: '⚠️', fn: () => { resetFilters(); setFilterBanned('violations'); } },
        { key: 'suspended', label: 'معلّقين', icon: '⏸️', fn: () => { resetFilters(); setFilterBanned('suspended'); } },
        { key: 'banned', label: 'محظورين', icon: '🚫', fn: () => { resetFilters(); setFilterBanned('banned'); } },
        { key: 'premium', label: 'بريميوم', icon: '⭐', fn: () => { resetFilters(); setFilterPremium('premium'); } },
        { key: 'nodevice', label: 'بلا جهاز', icon: '⚠️', fn: () => { resetFilters(); setFilterDevice('none'); } },
        { key: 'bannedDevice', label: 'على جهاز محظور', icon: '📵', fn: () => { resetFilters(); setFilterDevice('banned_open'); } },
    ];

    const formatRelativeTime = (date) => {
        if (!date) return '-';
        const diff = Date.now() - new Date(date);
        const mins = Math.floor(diff / 60000);
        if (mins < 1) return 'الآن';
        if (mins < 60) return `${mins} د`;
        const hours = Math.floor(diff / 3600000);
        if (hours < 24) return `${hours} س`;
        const days = Math.floor(diff / 86400000);
        if (days < 30) return `${days} ي`;
        return formatDate(date);
    };

    if (loading && !serverStats && users.length === 0) {
        return (
            <div className="users-page">
                <div className="loading-container"><div className="spinner"></div><p>جاري التحميل...</p></div>
            </div>
        );
    }

    return (
        <div className="users-page">
            {/* Stats Bar */}
            <div className="users-stats-bar">
                <div className="users-stat" data-color="blue">
                    <span className="users-stat-num">{fmt(stats.total)}</span>
                    <span className="users-stat-label">إجمالي</span>
                </div>
                <div className="users-stat" data-color="green">
                    <span className="users-stat-num">{fmt(stats.active)}</span>
                    <span className="users-stat-label">نشط</span>
                </div>
                <div className="users-stat" data-color="cyan">
                    <span className="users-stat-num">{fmt(stats.online)}</span>
                    <span className="users-stat-label">متصل</span>
                </div>
                <div className="users-stat" data-color="gold">
                    <span className="users-stat-num">{fmt(stats.premium)}</span>
                    <span className="users-stat-label">بريميوم</span>
                </div>
                <div className="users-stat" data-color="orange">
                    <span className="users-stat-num">{fmt(stats.violations)}</span>
                    <span className="users-stat-label">مخالفات</span>
                </div>
                <div className="users-stat" data-color="red">
                    <span className="users-stat-num">{fmt(stats.banned)}</span>
                    <span className="users-stat-label">محظور</span>
                </div>
                <div className="users-stat" data-color="purple">
                    <span className="users-stat-num">{fmt(stats.today)}</span>
                    <span className="users-stat-label">اليوم</span>
                </div>
            </div>

            {error && <div className="error-banner">{error}</div>}
            {/* Quick Filters — صفّ واحد قابل للتمرير على الجوال */}
            <div className="users-quick-filters">
                {quickFilters.map(f => (
                    <button key={f.key} className={`users-quick-chip ${quickKey === f.key ? 'active' : ''}`} onClick={f.fn}>
                        {f.icon} {f.label}
                    </button>
                ))}
            </div>

            {/* Search + Filter Toggle */}
            <div className="users-toolbar">
                <div className="users-search-row">
                    <div className="search-box">
                        <input
                            type="text"
                            placeholder="بحث بالاسم، البريد، ID، الدولة، المدينة..."
                            value={searchTerm}
                            onChange={(e) => { const v = e.target.value; setSearchTerm(v); if (searchTimer) clearTimeout(searchTimer); setSearchTimer(setTimeout(() => { setCurrentPage(1); setDebouncedSearch(v); }, 400)); }}
                        />
                        <span className="search-icon">🔍</span>
                    </div>
                    <button className={`users-filter-toggle ${showFilters ? 'active' : ''}`} onClick={() => setShowFilters(!showFilters)}>
                        🔽 فلاتر {showFilters ? '▲' : '▼'}
                    </button>
                    <button className="refresh-btn" onClick={() => fetchUsers()}>🔄</button>
                </div>

                {showFilters && (
                    <div className="users-filters-grid">
                        <select value={filterStatus} onChange={(e) => pick(setFilterStatus)(e.target.value)}>
                            <option value="all">جميع الحالات</option>
                            <option value="active">نشط</option>
                            <option value="inactive">غير نشط</option>
                        </select>
                        <select value={filterRole} onChange={(e) => pick(setFilterRole)(e.target.value)}>
                            <option value="all">جميع الأدوار</option>
                            <option value="admin">مدير</option>
                            <option value="user">مستخدم</option>
                        </select>
                        <select value={filterAuthProvider} onChange={(e) => pick(setFilterAuthProvider)(e.target.value)}>
                            <option value="all">جميع أنواع التسجيل</option>
                            <option value="app">التطبيق</option>
                            <option value="google">Google</option>
                            <option value="apple">Apple</option>
                            <option value="facebook">Facebook</option>
                        </select>
                        <select value={filterSource} onChange={(e) => pick(setFilterSource)(e.target.value)} title="يُسجَّل منذ ١٢ نوفمبر ٢٠٢٦">
                            <option value="all">مصدر التسجيل - الكل</option>
                            <option value="web">الموقع (متصفح)</option>
                            <option value="ios">تطبيق iOS</option>
                            <option value="android">تطبيق Android</option>
                        </select>
                        <select value={filterDevice} onChange={(e) => pick(setFilterDevice)(e.target.value)}>
                            <option value="all">معرّف الجهاز - الكل</option>
                            <option value="none">بلا معرّف جهاز</option>
                            <option value="banned_open">📵 على جهاز محظور — غير معلّق</option>
                            <option value="banned">📵 على جهاز محظور — الكل</option>
                        </select>
                        <select value={filterBanned} onChange={(e) => pick(setFilterBanned)(e.target.value)}>
                            <option value="all">جميع - محظور/معلّق</option>
                            <option value="banned">محظور فقط</option>
                            <option value="suspended">معلّق فقط</option>
                            <option value="violations">لديه مخالفات</option>
                            <option value="clean">بدون مخالفات</option>
                        </select>
                        <select value={filterGender} onChange={(e) => pick(setFilterGender)(e.target.value)}>
                            <option value="all">الجنس - الكل</option>
                            <option value="male">ذكر</option>
                            <option value="female">أنثى</option>
                        </select>
                        <select value={filterPremium} onChange={(e) => pick(setFilterPremium)(e.target.value)}>
                            <option value="all">الاشتراك - الكل</option>
                            <option value="premium">بريميوم</option>
                            <option value="free">مجاني</option>
                        </select>
                        <select value={filterOnline} onChange={(e) => pick(setFilterOnline)(e.target.value)}>
                            <option value="all">الاتصال - الكل</option>
                            <option value="online">متصل الآن</option>
                            <option value="offline">غير متصل</option>
                        </select>
                        <button className="users-reset-filters" onClick={resetFilters}>مسح الفلاتر</button>
                    </div>
                )}
            </div>

            {selected.size > 0 && (
                <div className="bulk-bar" role="region" aria-label="إجراءات جماعية">
                    <span className="bulk-count">{selected.size} محدّد</span>
                    <button className="bulk-btn danger" onClick={() => setBulkOpen(true)}>⛔ تعليق المحدّدين</button>
                    <button className="bulk-btn" onClick={() => setSelected(new Set())}>إلغاء التحديد</button>
                </div>
            )}
            {bulkOpen && (
                <div className="modal-overlay" onClick={() => !bulkProgress && setBulkOpen(false)}>
                    <div className="bulk-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="تعليق جماعي">
                        <h3>⛔ تعليق {selected.size} حساباً</h3>
                        <label>المدة
                            <select value={bulkForm.duration} disabled={!!bulkProgress} onChange={(e) => setBulkForm(f => ({ ...f, duration: e.target.value }))}>
                                <option value="24h">24 ساعة</option>
                                <option value="48h">48 ساعة</option>
                                <option value="3d">3 أيام</option>
                                <option value="7d">7 أيام</option>
                                <option value="permanent">دائم</option>
                            </select>
                        </label>
                        <label>السبب
                            <input type="text" value={bulkForm.reason} disabled={!!bulkProgress} placeholder="مثال: حسابات بديلة لجهاز محظور"
                                onChange={(e) => setBulkForm(f => ({ ...f, reason: e.target.value }))} />
                        </label>
                        <label className="bulk-check">
                            <input type="checkbox" checked={bulkForm.notify} disabled={!!bulkProgress} onChange={(e) => setBulkForm(f => ({ ...f, notify: e.target.checked }))} />
                            إرسال إشعار لكل حساب
                        </label>
                        {bulkProgress && (
                            <div className="bulk-progress">
                                <div className="bulk-progress-bar" style={{ width: `${(bulkProgress.done / bulkProgress.total) * 100}%` }} />
                                <span>{bulkProgress.done} / {bulkProgress.total}{bulkProgress.failed ? ` · فشل ${bulkProgress.failed}` : ''}</span>
                            </div>
                        )}
                        <div className="bulk-actions">
                            <button className="bulk-btn danger" disabled={!!bulkProgress} onClick={runBulkSuspend}>تعليق</button>
                            <button className="bulk-btn" disabled={!!bulkProgress} onClick={() => setBulkOpen(false)}>إلغاء</button>
                        </div>
                    </div>
                </div>
            )}

            {/* Table Controls */}
            <div className="table-controls">
                <div className="results-info">
                    {loading ? 'جارٍ التحميل…' : `${fmt(totalServerCount)} مستخدم`}
                </div>
                <div className="items-per-page">
                    <label>عدد:</label>
                    <select value={itemsPerPage} onChange={(e) => { setItemsPerPage(Number(e.target.value)); setCurrentPage(1); }}>
                        <option value={10}>10</option>
                        <option value={20}>20</option>
                        <option value={50}>50</option>
                        <option value={100}>100</option>
                    </select>
                </div>
            </div>

            {/* Table */}
            {filteredUsers.length === 0 ? (
                <div className="no-results">
                    <p>لا توجد نتائج 🔍</p>
                    <button onClick={resetFilters}>إعادة تعيين الفلاتر</button>
                </div>
            ) : (
                <>
                    {/* على الجوال: بطاقة لكل مستخدم بدل جدول 900px لا يُرى منه إلا عمودان.
                        نفس البيانات والأفعال؛ الجدول يبقى لسطح المكتب (CSS يبدّل بينهما). */}
                    <div className="users-cards">
                        {loading ? (
                            <div className="users-card skeleton-card">جارٍ التحميل…</div>
                        ) : paginatedUsers.map((user) => {
                            const loc = bestLocation(user);
                            return (
                                <div key={user._id} className={`users-card ${user.bannedWords?.isBanned ? 'row-banned' : ''} ${selected.has(user._id) ? 'row-selected' : ''}`}>
                                    <label className="users-card-select">
                                        <input type="checkbox" checked={selected.has(user._id)} onChange={() => toggleSelect(user._id)} /> تحديد
                                    </label>
                                    <div className="users-card-head" onClick={() => onViewDetail && onViewDetail(user._id)}>
                                        <div className="user-avatar-wrap">
                                            <img
                                                src={user.profileImage ? getImageUrl(user.profileImage) : getDefaultAvatar(user.name)}
                                                alt={user.name}
                                                className="user-avatar-small"
                                                onError={(e) => { e.target.onerror = null; e.target.src = getDefaultAvatar(user.name); }}
                                            />
                                            {user.isOnline && <span className="user-online-dot" />}
                                        </div>
                                        <div className="users-card-id">
                                            <div className="users-card-name">
                                                <span className="user-name-text">{user.name}</span>
                                                {user.isPremium && <span className="ubadge premium">PRO</span>}
                                                {user.verification?.isVerified && <span className="ubadge verified">✓</span>}
                                                {user.role === 'admin' && <span className="ubadge admin">مدير</span>}
                                            </div>
                                            <span dir="ltr" className="email-text">{user.email}</span>
                                        </div>
                                        <div className="status-col">
                                            {user.bannedWords?.isBanned ? (
                                                <span className="ubadge banned-badge">محظور</span>
                                            ) : user.suspension?.isSuspended ? (
                                                <span className="ubadge suspended-badge">معلّق</span>
                                            ) : user.isActive ? (
                                                <span className="ubadge active-badge">نشط</span>
                                            ) : (
                                                <span className="ubadge inactive-badge">معطل</span>
                                            )}
                                        </div>
                                    </div>
                                    <div className="users-card-meta">
                                        {user.gender && <span className="uinfo">{user.gender === 'male' ? '♂ ذكر' : '♀ أنثى'}</span>}
                                        {/* الموقع مرة واحدة: الأدقّ إن وُجد، وإلا الدولة/المدينة */}
                                        {loc ? <span className="uinfo">{loc.icon} {loc.text}</span>
                                            : user.country && <span className="uinfo">🌍 {user.country}{user.city ? ` · ${user.city}` : ''}</span>}
                                        {deviceChip(user)}
                                        {linkBadges(user)}
                                        {(user.bannedWords?.violations || 0) > 0 && <span className="uinfo warn">⚠️ {user.bannedWords.violations}/3</span>}
                                        <span className="uinfo">🕐 {formatRelativeTime(user.lastLogin)}</span>
                                        <span className="uinfo">📅 {formatDate(user.createdAt)}</span>
                                    </div>
                                    <div className="actions-cell">
                                        <button className="action-btn btn-primary" onClick={() => onViewDetail && onViewDetail(user._id)} title="التفاصيل">👁️ التفاصيل</button>
                                        <button className="action-btn btn-photo" onClick={() => setShowPhotoPreview(user)} title="عرض الصورة">🖼️</button>
                                        <button className="action-btn btn-admin-actions" onClick={() => openQuickActions(user)} title="إجراءات سريعة">🛡️</button>
                                        <button className="action-btn btn-danger" onClick={() => confirmDelete(user)} title="حذف">🗑️</button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    <div className="table-container">
                        <table className="users-table">
                            <thead>
                                <tr>
                                    <th className="select-col">
                                        <input type="checkbox" checked={allOnPageSelected} onChange={toggleSelectAll} aria-label="تحديد كل الصفحة" />
                                    </th>
                                    <th onClick={() => handleSort('name')} className="sortable">الاسم {getSortIcon('name')}</th>
                                    <th onClick={() => handleSort('email')} className="sortable">البريد {getSortIcon('email')}</th>
                                    <th>معلومات</th>
                                    <th>الموقع</th>
                                    <th onClick={() => handleSort('isActive')} className="sortable">الحالة {getSortIcon('isActive')}</th>
                                    <th onClick={() => handleSort('violations')} className="sortable">مخالفات {getSortIcon('violations')}</th>
                                    <th onClick={() => handleSort('lastLogin')} className="sortable">آخر ظهور {getSortIcon('lastLogin')}</th>
                                    <th onClick={() => handleSort('createdAt')} className="sortable">التسجيل {getSortIcon('createdAt')}</th>
                                    <th>الإجراءات</th>
                                </tr>
                            </thead>
                            <tbody>
                                {loading ? (
                                    <><TableRowSkeleton columns={10} /><TableRowSkeleton columns={10} /><TableRowSkeleton columns={10} /></>
                                ) : (
                                    paginatedUsers.map((user) => (
                                        <tr key={user._id} className={`${user.bannedWords?.isBanned ? 'row-banned' : (user.deviceLink?.deviceBanned && !user.suspension?.isSuspended) ? 'row-device-banned' : ''} ${selected.has(user._id) ? 'row-selected' : ''}`}>
                                            <td className="select-col">
                                                <input type="checkbox" checked={selected.has(user._id)} onChange={() => toggleSelect(user._id)} aria-label={`تحديد ${user.name}`} />
                                            </td>
                                            <td>
                                                <div className="user-cell" onClick={() => onViewDetail && onViewDetail(user._id)} style={{ cursor: 'pointer' }}>
                                                    <div className="user-avatar-wrap">
                                                        <img
                                                            src={user.profileImage ? getImageUrl(user.profileImage) : getDefaultAvatar(user.name)}
                                                            alt={user.name}
                                                            className="user-avatar-small"
                                                            onError={(e) => { e.target.onerror = null; e.target.src = getDefaultAvatar(user.name); }}
                                                        />
                                                        {user.isOnline && <span className="user-online-dot" />}
                                                    </div>
                                                    <div className="user-name-col">
                                                        <span className="user-name-text">{user.name}</span>
                                                        <div className="user-name-badges">
                                                            {user.isPremium && <span className="ubadge premium">PRO</span>}
                                                            {user.verification?.isVerified && <span className="ubadge verified">✓</span>}
                                                            {user.role === 'admin' && <span className="ubadge admin">مدير</span>}
                                                        </div>
                                                    </div>
                                                </div>
                                            </td>
                                            <td>
                                                <div className="email-col">
                                                    <span dir="ltr" className="email-text">{user.email}</span>
                                                    <span
                                                        className={`auth-badge auth-${user.authProvider || 'app'}`}
                                                        title={user.authProvider === 'google' ? 'تسجيل عبر Google' : user.authProvider === 'apple' ? 'تسجيل عبر Apple' : user.authProvider === 'facebook' ? 'تسجيل عبر Facebook' : 'تسجيل بالبريد (App)'}
                                                    >
                                                        {user.authProvider === 'google' ? 'G' : user.authProvider === 'apple' ? '🍎' : user.authProvider === 'facebook' ? 'f' : '📧'}
                                                    </span>
                                                </div>
                                            </td>
                                            <td>
                                                <div className="user-info-col">
                                                    {/* الدولة والمدينة في عمود «الموقع» — لا تكرار هنا */}
                                                    {deviceChip(user)}
                                                    {user.gender && <span className="uinfo gender-chip" title={user.gender === 'male' ? 'ذكر' : 'أنثى'}>{user.gender === 'male' ? '♂' : '♀'}</span>}
                                                    {linkBadges(user)}
                                                </div>
                                            </td>
                                            <td>
                                                {(() => {
                                                    const loc = bestLocation(user);
                                                    if (!loc) return <span className="loc-empty">-</span>;
                                                    const url = mapsUrl(loc.coords);
                                                    const title = [
                                                        sourceLabel(loc.source),
                                                        loc.coords ? formatCoords(loc.coords) : null,
                                                        loc.updatedAt ? `آخر تحديث: ${formatDate(loc.updatedAt)}` : null
                                                    ].filter(Boolean).join(' · ');
                                                    return (
                                                        <div className={`loc-col loc-${loc.source}`} title={title}>
                                                            <span className="loc-text">{loc.icon} {loc.text}</span>
                                                            {url && (
                                                                <a
                                                                    href={url}
                                                                    target="_blank"
                                                                    rel="noopener noreferrer"
                                                                    className="loc-map-link"
                                                                    title="عرض على الخريطة"
                                                                >
                                                                    🗺️
                                                                </a>
                                                            )}
                                                        </div>
                                                    );
                                                })()}
                                            </td>
                                            <td>
                                                <div className="status-col">
                                                    {user.bannedWords?.isBanned ? (
                                                        <span className="ubadge banned-badge">محظور</span>
                                                    ) : user.suspension?.isSuspended ? (
                                                        <span className="ubadge suspended-badge">
                                                            معلّق {user.suspension.level ? `(${['', '24h', '48h', '3d', '7d', '∞'][user.suspension.level]})` : ''}
                                                        </span>
                                                    ) : user.isActive ? (
                                                        <span className="ubadge active-badge">نشط</span>
                                                    ) : (
                                                        <span className="ubadge inactive-badge">معطل</span>
                                                    )}
                                                </div>
                                            </td>
                                            <td>
                                                <div className="violations-col">
                                                    {(user.bannedWords?.violations || 0) > 0 ? (
                                                        <span className={`violations-count v-${Math.min(user.bannedWords.violations, 3)}`}>
                                                            {user.bannedWords.violations}/3
                                                        </span>
                                                    ) : (
                                                        <span className="violations-clean">-</span>
                                                    )}
                                                </div>
                                            </td>
                                            <td>
                                                <span className="last-seen-text">
                                                    {formatRelativeTime(user.lastLogin)}
                                                </span>
                                            </td>
                                            <td>
                                                <span className="date-text">{formatDate(user.createdAt)}</span>
                                            </td>
                                            <td>
                                                <div className="actions-cell">
                                                    <button className="action-btn btn-primary" onClick={() => onViewDetail && onViewDetail(user._id)} title="التفاصيل">👁️</button>
                                                    <button className="action-btn btn-photo" onClick={() => setShowPhotoPreview(user)} title="عرض الصورة">🖼️</button>
                                                    <button className="action-btn btn-admin-actions" onClick={() => openQuickActions(user)} title="إجراءات سريعة">🛡️</button>
                                                    <button className="action-btn btn-danger" onClick={() => confirmDelete(user)} title="حذف">🗑️</button>
                                                </div>
                                            </td>
                                        </tr>
                                    ))
                                )}
                            </tbody>
                        </table>
                    </div>

                    <Pagination
                        currentPage={currentPage}
                        totalPages={totalServerPages}
                        onPageChange={(p) => { setCurrentPage(p); }}
                        itemsPerPage={itemsPerPage}
                        totalItems={totalServerCount}
                    />
                </>
            )}

            {showEditModal && (
                <EditUserModal
                    user={userToEdit}
                    onClose={() => { setShowEditModal(false); setUserToEdit(null); }}
                    onSave={handleEditUser}
                />
            )}

            <ConfirmModal
                isOpen={showDeleteModal}
                onClose={() => { setShowDeleteModal(false); setUserToDelete(null); }}
                onConfirm={handleDelete}
                title="تأكيد الحذف"
                message="هل أنت متأكد من حذف المستخدم؟"
                confirmText="حذف نهائياً"
                cancelText="إلغاء"
                variant="danger"
            >
                <div className="user-to-delete">
                    <strong>{userToDelete?.name}</strong>
                    <span>{userToDelete?.email}</span>
                </div>
            </ConfirmModal>

            {/* ✅ Quick Actions Panel */}
            {showQuickActions && quickActionUser && (
                <div className="modal-overlay" onClick={() => setShowQuickActions(false)}>
                    <div className="quick-actions-panel" onClick={(e) => e.stopPropagation()}>
                        <div className="qap-header">
                            <div className="qap-user-info">
                                <img
                                    src={getImageUrl(quickActionUser.profileImage)}
                                    alt=""
                                    className="qap-avatar"
                                    onError={(e) => { e.target.onerror = null; e.target.src = getDefaultAvatar(quickActionUser.name); }}
                                />
                                <div>
                                    <h3>{quickActionUser.name}</h3>
                                    <span>{quickActionUser.email}</span>
                                </div>
                            </div>
                            <button className="qap-close" onClick={() => setShowQuickActions(false)}>✕</button>
                        </div>

                        {/* Status Badges */}
                        <div className="qap-status-row">
                            {quickActionUser.bannedWords?.isBanned && <span className="qap-badge danger">محظور</span>}
                            {quickActionUser.suspension?.isSuspended && <span className="qap-badge warning">معلّق (مستوى {quickActionUser.suspension.level || 0})</span>}
                            {!quickActionUser.isActive && !quickActionUser.bannedWords?.isBanned && !quickActionUser.suspension?.isSuspended && <span className="qap-badge muted">معطل</span>}
                            {quickActionUser.isActive && !quickActionUser.suspension?.isSuspended && <span className="qap-badge success">نشط</span>}
                            <span className="qap-badge info">مخالفات: {quickActionUser.bannedWords?.violations || 0}</span>
                        </div>

                        {/* Quick Action Buttons */}
                        <div className="qap-actions">
                            {/* تعليق / فك */}
                            {quickActionUser.suspension?.isSuspended ? (
                                <button className="qap-btn success" onClick={() => { handleQuickUnsuspend(quickActionUser._id); setShowQuickActions(false); }} disabled={quickActionLoading}>
                                    🔓 فك التعليق
                                </button>
                            ) : (
                                <button className="qap-btn warning" onClick={() => { handleQuickSuspend(quickActionUser._id); setShowQuickActions(false); }} disabled={quickActionLoading}>
                                    🔒 تعليق (المستوى {Math.min((quickActionUser.suspension?.level || 0) + 1, 5)})
                                </button>
                            )}

                            {/* حظر / فك حظر */}
                            <button className="qap-btn danger" onClick={handleQuickBan} disabled={quickActionLoading}>
                                {quickActionUser.bannedWords?.isBanned ? '✅ فك الحظر' : '🚫 حظر المستخدم'}
                            </button>

                            {/* تصفير المخالفات */}
                            {(quickActionUser.bannedWords?.violations || 0) > 0 && (
                                <button className="qap-btn info" onClick={handleQuickResetViolations} disabled={quickActionLoading}>
                                    🔄 تصفير المخالفات ({quickActionUser.bannedWords.violations} → 0)
                                </button>
                            )}

                            {/* تفعيل / تعطيل */}
                            <button
                                className={`qap-btn ${quickActionUser.isActive ? 'muted' : 'success'}`}
                                onClick={() => { handleToggleActive(quickActionUser._id); setShowQuickActions(false); }}
                                disabled={quickActionLoading}
                            >
                                {quickActionUser.isActive ? '⏸️ تعطيل الحساب' : '▶️ تفعيل الحساب'}
                            </button>

                            {/* إرسال إشعار */}
                            <button className="qap-btn notify" onClick={() => setShowQuickNotify(true)} disabled={quickActionLoading}>
                                📨 إرسال إشعار
                            </button>

                            {/* ✅ تصعيد تلقائي */}
                            <button className="qap-btn escalate" style={{background:"#2196F3",color:"#fff"}} onClick={async () => {
                                try {
                                    const res = await fetch('/api/users/' + quickActionUser._id + '/escalate', { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + localStorage.getItem("token") }, body: JSON.stringify({ reason: "تصعيد من لوحة التحكم" }) });
                                    const data = await res.json();
                                    if (data.success) { toast.success(data.message); fetchUsers(); setShowQuickActions(false); }
                                    else toast.error(data.message);
                                } catch(e) { toast.error("فشل التصعيد"); }
                            }} disabled={quickActionLoading}>🔄 تصعيد تلقائي</button>

                            {/* ✅ تقييد جزئي */}
                            <button className="qap-btn" style={{background:"#FF9800",color:"#fff"}} onClick={async () => {
                                try {
                                    const res = await suspendUser(quickActionUser._id, "restrict-new", "تقييد جزئي من الأدمن");
                                    if (res.success) { toast.success(res.message || "تم التقييد الجزئي"); fetchUsers(); setShowQuickActions(false); }
                                } catch(e) { toast.error(e.response?.data?.message || "فشل التقييد"); }
                            }} disabled={quickActionLoading}>🔒 تقييد جزئي 24س</button>

                            {/* ✅ تقييد كامل */}
                            <button className="qap-btn" style={{background:"#f44336",color:"#fff"}} onClick={async () => {
                                try {
                                    const res = await suspendUser(quickActionUser._id, "restrict-all", "تقييد كامل من الأدمن");
                                    if (res.success) { toast.success(res.message || "تم التقييد الكامل"); fetchUsers(); setShowQuickActions(false); }
                                } catch(e) { toast.error(e.response?.data?.message || "فشل التقييد"); }
                            }} disabled={quickActionLoading}>⛔ تقييد كامل 48س</button>

                            {/* ✅ حظر الجهاز */}
                            <button className="qap-btn" style={{background:"#9C27B0",color:"#fff"}} onClick={async () => {
                                if (!window.confirm("هل أنت متأكد من حظر جهاز " + quickActionUser.name + "؟ هذا إجراء نهائي!")) return;
                                try {
                                    const res = await fetch('/api/users/' + quickActionUser._id + '/ban-device', { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + localStorage.getItem("token") }, body: JSON.stringify({ reason: "admin", details: "حظر جهاز من لوحة التحكم" }) });
                                    const data = await res.json();
                                    if (data.success) { toast.success(data.message); fetchUsers(); setShowQuickActions(false); }
                                    else toast.error(data.message);
                                } catch(e) { toast.error("فشل حظر الجهاز"); }
                            }} disabled={quickActionLoading}>📵 حظر الجهاز</button>

                            {/* عرض الصورة */}
                            <button className="qap-btn photo" onClick={() => { setShowPhotoPreview(quickActionUser); setShowQuickActions(false); }}>
                                🖼️ عرض الصورة
                            </button>

                            {/* تفاصيل كاملة */}
                            <button className="qap-btn primary" onClick={() => { onViewDetail && onViewDetail(quickActionUser._id); setShowQuickActions(false); }}>
                                👁️ التفاصيل الكاملة
                            </button>
                        </div>

                        {/* Quick Notify Form (inline) */}
                        {showQuickNotify && (
                            <div className="qap-notify-form">
                                <input
                                    type="text"
                                    placeholder="عنوان الإشعار..."
                                    value={quickNotifyForm.title}
                                    onChange={(e) => setQuickNotifyForm({...quickNotifyForm, title: e.target.value})}
                                />
                                <textarea
                                    placeholder="نص الإشعار..."
                                    value={quickNotifyForm.body}
                                    onChange={(e) => setQuickNotifyForm({...quickNotifyForm, body: e.target.value})}
                                    rows={2}
                                />
                                <div className="qap-notify-btns">
                                    <button onClick={() => setShowQuickNotify(false)}>إلغاء</button>
                                    <button className="send" onClick={handleQuickNotify} disabled={!quickNotifyForm.title || quickActionLoading}>
                                        {quickActionLoading ? 'جاري الإرسال...' : '📨 إرسال'}
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* ✅ Photo Preview Modal */}
            {showPhotoPreview && (
                <div className="modal-overlay" onClick={() => setShowPhotoPreview(null)}>
                    <div className="photo-preview-modal" onClick={(e) => e.stopPropagation()}>
                        <button className="photo-preview-close" onClick={() => setShowPhotoPreview(null)}>✕</button>
                        <img
                            src={getImageUrl(showPhotoPreview.profileImage)}
                            alt={showPhotoPreview.name}
                            className="photo-preview-img"
                            onError={(e) => { e.target.onerror = null; e.target.src = getDefaultAvatar(showPhotoPreview.name); }}
                        />
                        <div className="photo-preview-info">
                            <strong>{showPhotoPreview.name}</strong>
                            <span>{showPhotoPreview.email}</span>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

export default Users;
