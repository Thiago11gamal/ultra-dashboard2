import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
    RotateCcw,
    CloudDownload,
    Menu,
    PanelLeftClose,
    PanelLeftOpen,
    WifiOff,
    Search,
    Calendar,
    Target,
    Pencil,
    Check,
    X,
    Sparkles,
    ChevronDown,
    Plus,
    Layers,
} from 'lucide-react';
import { format } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import useClock, { useClockDate } from '../hooks/useClock';
import { getDateKey, parseNoonLocal } from '../utils/dateHelper';
import {
    CONTEST_NAME_MAX_LENGTH,
    CONTEST_QUICK_SUGGESTIONS,
    getSmartContestTitleSuggestion,
    isPlaceholderContestName,
    normalizeContestNameInput,
} from '../utils/contestNameHelper';

/* ─────────────────────────────────────────────────────────
   Helper Components
 ───────────────────────────────────────────────────────── */
const DateDisplay = React.memo(function DateDisplay() {
    const todayDate = useClockDate();
    return (
        <p className="text-slate-400 pl-2 text-[10px] font-bold uppercase tracking-wider opacity-80 truncate">
            {format(todayDate, "EEEE, d 'de' MMMM 'de' yyyy", { locale: ptBR })}
        </p>
    );
});

const TimeDisplay = React.memo(function TimeDisplay() {
    const clockTime = useClock();
    return (
        <div className="bg-white/[0.02] border border-white/[0.05] rounded-lg px-3 py-1 text-sm font-mono text-slate-300 hidden md:block">
            {format(clockTime, 'HH:mm:ss')}
        </div>
    );
});

const MobileClockDisplay = React.memo(function MobileClockDisplay() {
    const todayDate = useClockDate();
    return (
        <div className="flex flex-col">
            <p className="text-[10px] text-slate-500 uppercase tracking-widest font-bold leading-none mb-0.5">
                {format(todayDate, "EEEE", { locale: ptBR })}
            </p>
            <p className="text-white/60 text-xs font-semibold leading-none">
                {format(todayDate, "d 'de' MMM", { locale: ptBR })}
            </p>
        </div>
    );
});

/* ─────────────────────────────────────────────────────────
   Main Header component
 ───────────────────────────────────────────────────────── */
const Header = React.memo(function Header({
    user = { name: 'Visitante', avatar: '👤', xp: 0, level: 1 },
    contests = null,
    activeContestId = null,
    onSwitchContest = null,
    onCreateContest = null,
    onUpdateName,
    onUndo,
    onOpenCommandPalette = null,
    cloudStatus = { status: 'idle', syncing: false },
    onToggleSidebar,
    sidebarCollapsed,
    setSidebarCollapsed,
}) {
    const activeContestLabel = useMemo(() => {
        if (!contests || !activeContestId) return null;
        const raw = contests[activeContestId];
        return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    }, [contests, activeContestId]);

    const contestEntries = useMemo(
        () => (contests && typeof contests === 'object' ? Object.entries(contests) : []),
        [contests]
    );

    const rawUserName = typeof user?.name === 'string' ? user.name.trim() : '';
    const displayName = (rawUserName && !isPlaceholderContestName(rawUserName))
        ? rawUserName
        : (activeContestLabel && !isPlaceholderContestName(activeContestLabel)
    ? activeContestLabel
    : (activeContestLabel || rawUserName || 'Novo Concurso'));

const isPlaceholder = isPlaceholderContestName(displayName);
const displaySuggestion = useMemo(
    () => (!isPlaceholder ? getSmartContestTitleSuggestion(displayName) : null),
    [displayName, isPlaceholder]
);

const todayDate = useClockDate();
const todayKey = useMemo(() => getDateKey(todayDate), [todayDate]);

const daysToGoal = useMemo(() => {
    if (!user?.goalDate || !todayKey) return null;
    const goalKey = getDateKey(user.goalDate);
    if (!goalKey) return null;
    const tNoon = parseNoonLocal(todayKey);
    const gNoon = parseNoonLocal(goalKey);
    if (!tNoon || !gNoon) return null;
    return Math.round((gNoon.getTime() - tNoon.getTime()) / 86400000);
}, [user?.goalDate, todayKey]);

const [isEditing, setIsEditing] = useState(false);
const [draftName, setDraftName] = useState('');
const [switcherOpen, setSwitcherOpen] = useState(false);
const [pendingFocusNewContest, setPendingFocusNewContest] = useState(false);
const [isOffline, setIsOffline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine === false : false));

const desktopEditRef = useRef(null);
const mobileEditRef = useRef(null);
const switcherRef = useRef(null);
const desktopInputRef = useRef(null);
const mobileInputRef = useRef(null);
const prevContestIdRef = useRef(activeContestId);

const draftSuggestion = useMemo(
    () => getSmartContestTitleSuggestion(draftName),
    [draftName]
);

useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
    };
}, []);

// Ao trocar de concurso: fecha menus ou abre edição automática se acabou de criar um novo concurso pelo Header
useEffect(() => {
    if (prevContestIdRef.current !== activeContestId) {
        prevContestIdRef.current = activeContestId;
        setSwitcherOpen(false);
        if (pendingFocusNewContest) {
            setPendingFocusNewContest(false);
            setDraftName('');
            setIsEditing(true);
        } else {
            setIsEditing(false);
        }
    }
}, [activeContestId, pendingFocusNewContest]);

// Auto-focus e seleção inteligente ao entrar em modo de edição
useEffect(() => {
    if (!isEditing) return undefined;
    const timer = setTimeout(() => {
        const isMobileViewport = typeof window !== 'undefined' && window.innerWidth < 1024;
        const targetInput = isMobileViewport
            ? (mobileInputRef.current || desktopInputRef.current)
            : (desktopInputRef.current || mobileInputRef.current);
        if (targetInput) {
            targetInput.focus();
            if (targetInput.value) {
                targetInput.select();
            }
        }
    }, 15);
    return () => clearTimeout(timer);
}, [isEditing]);

const commitName = useCallback((rawCandidate) => {
    const cleaned = normalizeContestNameInput(rawCandidate);
    if (cleaned && typeof onUpdateName === 'function') {
        onUpdateName(cleaned);
    }
    setIsEditing(false);
}, [onUpdateName]);

const cancelEditing = useCallback(() => {
    setIsEditing(false);
    setDraftName(isPlaceholder ? '' : displayName);
}, [displayName, isPlaceholder]);

const startEditing = useCallback(() => {
    setSwitcherOpen(false);
    setDraftName(isPlaceholder ? '' : displayName);
    setIsEditing(true);
}, [displayName, isPlaceholder]);

// Fecha edição ou seletor ao clicar fora
useEffect(() => {
            if (!isEditing && !switcherOpen) return undefined;
            const handlePointerDown = (event) => {
                const target = event.target;
                if (isEditing) {
                    const insideDesktop = desktopEditRef.current?.contains(target);
                    const insideMobile = mobileEditRef.current?.contains(target);
                    if (!insideDesktop && !insideMobile) {
                        commitName(draftName);
                    }
                }
                if (switcherOpen && !switcherRef.current?.contains(target)) {
                    setSwitcherOpen(false);
                }
            };
document.addEventListener('mousedown', handlePointerDown);
return () => document.removeEventListener('mousedown', handlePointerDown);
    }, [isEditing, switcherOpen, draftName, commitName]);

        const handleInputKeyDown = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                commitName(draftName);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                cancelEditing();
            }
    };

        const handleApplyFormatting = (formattedValue, saveImmediately = false) => {
            if (!formattedValue) return;
            if (saveImmediately) {
                commitName(formattedValue);
            } else {
                setDraftName(formattedValue);
                desktopInputRef.current?.focus();
                mobileInputRef.current?.focus();
            }
        };

        const handleCreateContestFromHeader = () => {
            setSwitcherOpen(false);
            if (typeof onCreateContest === 'function') {
                setPendingFocusNewContest(true);
                onCreateContest();
            }
        };

        const showContestSwitcherBtn = contestEntries.length > 1 || typeof onCreateContest === 'function';
        const showQuickChips = normalizeContestNameInput(draftName).length < 3;

        return (
        <>
                {/* ─── MOBILE HEADER ─── */}
                    <div className="lg:hidden fixed top-0 left-0 right-0 z-[120] backdrop-blur-xl bg-[#0a0f1e]/92 border-b border-white/[0.08] px-4 py-2">
                        <div className="flex items-center justify-between mb-2">
                            <div className="flex items-center gap-2.5">
                                <button
                                    type="button"
                                    onClick={onToggleSidebar}
                                    className="w-9 h-9 flex items-center justify-center rounded-xl bg-white/[0.05] border border-white/[0.1] text-slate-400 hover:text-white transition-all active:scale-95"
                                    aria-label="Abrir menu lateral"
                                >
                                    <Menu size={18} aria-hidden="true" />
                                </button>
                                <MobileClockDisplay />
                            </div>
                            <div className="flex items-center gap-2">
                                {typeof onOpenCommandPalette === 'function' && (
                                    <button
                                        type="button"
                                        onClick={onOpenCommandPalette}
                                        className="w-9 h-9 flex items-center justify-center rounded-xl bg-white/[0.05] border border-white/[0.1] text-slate-400 hover:text-white transition-all active:scale-95"
                                        aria-label="Busca rápida global"
                                    >
                                        <Search size={16} aria-hidden="true" />
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={onUndo}
                                    className="w-9 h-9 flex items-center justify-center rounded-xl bg-white/[0.05] border border-white/[0.1] text-slate-400 hover:text-white transition-all active:scale-95"
                                    aria-label="Desfazer última ação"
                                >
                                    <RotateCcw size={16} aria-hidden="true" />
                                </button>
                            </div>
                        </div>

                            <div ref={mobileEditRef} className="relative">
                                {isEditing ? (
                                    <div className="space-y-2">
                                        <div className="flex items-center gap-1.5 rounded-xl bg-slate-900/95 border border-indigo-400/55 ring-2 ring-indigo-500/20 px-3 py-1.5 shadow-xl">
                                            <Target size={14} className="text-indigo-400 shrink-0" aria-hidden="true" />
                                            <input
                                                ref={mobileInputRef}
                                                type="text"
                                                value={draftName}
                                                onChange={(e) => setDraftName(e.target.value.slice(0, CONTEST_NAME_MAX_LENGTH))}
                                                onKeyDown={handleInputKeyDown}
                                                placeholder="Ex.: Defensoria Pública, Polícia Federal, OAB..."
                                                className="w-full bg-transparent text-sm font-bold text-white caret-indigo-400 placeholder:text-slate-500 focus:outline-none"
                                                aria-label="Nome do concurso"
                                                maxLength={CONTEST_NAME_MAX_LENGTH}
                                            />
                                            {draftSuggestion && (
                                                <button
                                                    type="button"
                                                    onClick={() => handleApplyFormatting(draftSuggestion, false)}
                                                    className="px-2 py-1 rounded-lg bg-indigo-500/20 border border-indigo-400/35 text-[11px] font-bold text-indigo-200 hover:bg-indigo-500/30 shrink-0"
                                                    title={`Formatar para "${draftSuggestion}"`}
                                                >
                                                    Aa
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                onClick={() => commitName(draftName)}
                                                className="p-1.5 rounded-lg bg-emerald-500/20 border border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/30 shrink-0"
                                                aria-label="Salvar nome do concurso"
                                            >
                                                <Check size={14} />
                                            </button>
                                            <button
                                                type="button"
                                                onClick={cancelEditing}
                                                className="p-1.5 rounded-lg bg-white/[0.05] border border-white/10 text-slate-400 hover:text-white shrink-0"
                                                aria-label="Cancelar edição do nome"
                                            >
                                                <X size={14} />
                                            </button>
                                        </div>
                                        {draftSuggestion && (
                                            <button
                                                type="button"
                                                onClick={() => handleApplyFormatting(draftSuggestion, true)}
                                                className="w-full flex items-center justify-center gap-1.5 rounded-xl border border-indigo-400/30 bg-indigo-950/85 px-3 py-1.5 text-xs text-indigo-200"
                                            >
                                                <Sparkles size={12} className="text-indigo-300 shrink-0" />
                                                <span>Usar formatação: <strong>{draftSuggestion}</strong></span>
                                            </button>
                                        )}
                                    </div>
                                ) : (
                                    <div className="flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-1.5">
                                        <button
                                            type="button"
                                            onClick={startEditing}
                                            className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left"
                                            aria-label="Editar nome do concurso"
                                        >
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5 text-[9px] font-extrabold uppercase tracking-[0.2em] text-indigo-300/80">
                                                    <Target size={10} className="text-indigo-400 shrink-0" />
                                                    <span>Concurso / Foco Principal</span>
                                                </div>
                                                <div className={`text-base font-black truncate leading-snug ${isPlaceholder ? 'text-indigo-200/85 italic' : 'neon-text'}`}>
                                                    {isPlaceholder ? 'Definir nome do concurso...' : displayName}
                                                </div>
                                            </div>
                                            <span className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1 text-[10px] font-bold text-slate-300 shrink-0">
                                                <Pencil size={11} />
                                                <span>Editar</span>
                                            </span>
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* ─── DESKTOP HEADER ─── */}
                                <header className="hidden lg:flex items-center justify-center py-2 px-6 sticky top-0 z-[110] backdrop-blur-xl bg-[#0a0f1e]/85 border-b border-white/[0.05] min-h-[66px] transition-all duration-300 w-full">
                                    <div className="w-full flex items-center relative h-full gap-4">
                                        {/* ─── LEFT SIDE ─── */}
                                        <div className="flex items-center gap-4 flex-1 min-w-0">
                                            <button
                                                type="button"
                                                onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
                                                className="p-1.5 rounded-xl bg-white/[0.03] border border-white/[0.05] text-slate-400 hover:text-white hover:bg-white/[0.08] transition-all flex-shrink-0"
                                                title={sidebarCollapsed ? 'Expandir Menu' : 'Recolher Menu'}
                                                aria-label={sidebarCollapsed ? 'Expandir menu lateral' : 'Recolher menu lateral'}
                                                aria-expanded={!sidebarCollapsed}
                                                data-sidebar-toggle="true"
                                            >
                                                {sidebarCollapsed ? (
                                                    <PanelLeftOpen size={18} aria-hidden="true" />
                                                ) : (
                                                    <PanelLeftClose size={18} aria-hidden="true" />
                                                )}
                                            </button>
                                            <div className="flex items-center gap-3 min-w-0">
                                                <DateDisplay />
                                                {isOffline && (
                                                    <div
                                                        className="flex items-center shrink-0 gap-1.5 px-2.5 py-0.5 rounded-full border border-amber-500/40 bg-amber-500/15 text-amber-200 text-[9px] font-black uppercase tracking-wider"
                                                        role="status"
                                                        aria-live="polite"
                                                        title="Sem conexão com a internet. Suas alterações estão sendo salvas localmente e sincronizarão ao reconectar."
                                                    >
                                                        <WifiOff size={10} aria-hidden="true" />
                                                        <span>Modo Offline</span>
                                                    </div>
                                                )}
                                                {cloudStatus.status !== 'idle' && (
                                <div
                                    className={`flex items-center shrink-0 min-w-[100px] justify-center gap-2 px-2.5 py-0.5 rounded-full border text-[8px] font-black uppercase tracking-wider transition-all duration-500 ${
                                        cloudStatus.status === 'connected'
                                            ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400/90 shadow-[0_0_15px_rgba(16,185,129,0.05)]'
                                            : cloudStatus.status === 'connecting'
                                                ? 'bg-amber-500/10 border-amber-500/20 text-amber-400/90 shadow-[0_0_15px_rgba(245,158,11,0.05)]'
                                                : 'bg-rose-500/10 border-rose-500/20 text-rose-400/90 shadow-[0_0_15px_rgba(244,63,94,0.05)]'
                                    }`}
                                                title={cloudStatus.error || ''}
                                                role="status"
                                                aria-live="polite"
                                >
                                                <div className="relative flex items-center justify-center">
                                                    <div
                                                        className={`absolute w-1.5 h-1.5 rounded-full opacity-40 animate-ping ${cloudStatus.status === 'connected'
                                                                ? 'bg-emerald-400'
                                                                : cloudStatus.status === 'connecting'
                                                                    ? 'bg-amber-400'
                                                                    : 'bg-rose-400'
                                                            }`}
                                                        aria-hidden="true"
                                                    />
                                                    <div
                                                        className={`w-1 h-1 rounded-full z-10 ${cloudStatus.status === 'connected'
                                                                ? 'bg-emerald-400'
                                                                : cloudStatus.status === 'connecting'
                                                                    ? 'bg-amber-400'
                                                                    : 'bg-rose-400'
                                                            } ${cloudStatus.syncing ? 'animate-pulse' : ''}`}
                                                        aria-hidden="true"
                                                    />
                                                </div>
                                                <span className="opacity-70">
                                                    {cloudStatus.status === 'connected'
                                                        ? (cloudStatus.syncing ? 'Syncing' : 'Nuvem Ativa')
                                                        : cloudStatus.status === 'connecting'
                                                            ? 'Conectando'
                                                            : 'Offline'}
                                                </span>
                                            </div>
                            )}
                                            {cloudStatus.hasConflict && (
                                                <button
                                                    type="button"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        if (cloudStatus.forcePull) cloudStatus.forcePull();
                                                    }}
                                                    className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-yellow-500/10 border border-yellow-500/20 text-yellow-400 text-[8px] uppercase font-black animate-pulse"
                                                    title="Forçar Paridade"
                                                    aria-label="Resolver conflito de sincronização"
                                                >
                                                    <CloudDownload size={9} aria-hidden="true" />
                                                    <span>Conflito</span>
                                                </button>
                                            )}
                                        </div>
                                    </div>

                                        {/* ─── CENTRAL CONTEST IDENTITY & EDITOR ─── */}
                                        <div
                                            ref={desktopEditRef}
                                            className="flex flex-col items-center justify-center pointer-events-auto z-30 flex-[0.95] max-w-[540px] px-2 relative"
                                        >
                                            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-full h-[140%] bg-indigo-500/10 blur-[38px] pointer-events-none opacity-60" />

                                            {isEditing ? (
                                                <div className="relative w-full max-w-[470px]">
                                                    <div className="flex items-center gap-2 rounded-2xl bg-slate-900/95 border border-indigo-400/55 ring-2 ring-indigo-500/20 px-3.5 py-1.5 shadow-[0_12px_36px_rgba(0,0,0,0.55)]">
                                                        <Target size={15} className="text-indigo-400 shrink-0" aria-hidden="true" />
                                                        <input
                                                            ref={desktopInputRef}
                                                            type="text"
                                                            value={draftName}
                                                            onChange={(e) => setDraftName(e.target.value.slice(0, CONTEST_NAME_MAX_LENGTH))}
                                                            onKeyDown={handleInputKeyDown}
                                                            placeholder="Ex.: Defensoria Pública, Polícia Federal, OAB..."
                                                            className="w-full bg-transparent text-sm lg:text-base font-bold text-white caret-indigo-400 placeholder:text-slate-500 focus:outline-none"
                                                            aria-label="Nome do concurso"
                                                            maxLength={CONTEST_NAME_MAX_LENGTH}
                                                        />
                                                        {draftSuggestion && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleApplyFormatting(draftSuggestion, false)}
                                                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/35 text-[11px] font-bold text-indigo-200 transition-colors shrink-0"
                                                                title={`Padronizar iniciais e acentos: "${draftSuggestion}"`}
                                                            >
                                                                <Sparkles size={11} />
                                                                <span>Aa</span>
                                                            </button>
                                                        )}
                                                        <button
                                                            type="button"
                                                            onClick={() => commitName(draftName)}
                                                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/35 text-xs font-bold text-emerald-200 transition-colors shrink-0"
                                                            title="Salvar nome (Enter)"
                                                            aria-label="Salvar nome do concurso"
                                                        >
                                                            <Check size={13} />
                                                            <span>Salvar</span>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={cancelEditing}
                                                            className="p-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.1] border border-white/10 text-slate-400 hover:text-white transition-colors shrink-0"
                                                            title="Cancelar (Esc)"
                                                            aria-label="Cancelar edição do nome"
                                                        >
                                                            <X size={14} />
                                                        </button>
                                                    </div>

                                                    {(draftSuggestion || showQuickChips) && (
                                                        <div className="absolute left-0 right-0 top-full mt-2 rounded-2xl border border-white/10 bg-slate-950/95 backdrop-blur-xl p-3 shadow-2xl space-y-2.5 z-50">
                                                            {draftSuggestion && (
                                                                <button
                                                                    type="button"
                                                                    onClick={() => handleApplyFormatting(draftSuggestion, true)}
                                                                    className="w-full flex items-center justify-between gap-2 rounded-xl border border-indigo-400/30 bg-indigo-500/10 hover:bg-indigo-500/20 px-3 py-2 text-xs text-indigo-100 transition-colors text-left"
                                                                >
                                                                    <span className="flex items-center gap-2 min-w-0">
                                                                        <Sparkles size={13} className="text-indigo-300 shrink-0" />
                                                                        <span className="truncate">
                                                                            Formatar como <strong className="text-white">{draftSuggestion}</strong>
                                                                        </span>
                                                                    </span>
                                                                    <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-300 shrink-0">
                                                                        Aplicar
                                                                    </span>
                                                                </button>
                                                            )}

                                                            {showQuickChips && (
                                                                <div className="space-y-1.5">
                                                                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 px-0.5">
                                                                        Sugestões rápidas
                                                                    </div>
                                                                    <div className="flex flex-wrap gap-1.5">
                                                                        {CONTEST_QUICK_SUGGESTIONS.map((suggestion) => (
                                                                            <button
                                                                                key={suggestion}
                                                                                type="button"
                                                                                onClick={() => commitName(suggestion)}
                                                                                className="px-2.5 py-1 rounded-lg border border-white/10 bg-white/[0.04] hover:bg-indigo-500/20 hover:border-indigo-400/40 text-xs font-medium text-slate-200 hover:text-white transition-colors"
                                                                            >
                                                                                {suggestion}
                                                                            </button>
                                                                        ))}
                                                                    </div>
                                                                </div>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>
                                            ) : (
                                                <div ref={switcherRef} className="relative flex flex-col items-center max-w-full">
                                                    <div className="flex items-center gap-1.5 mb-0.5">
                                                        <Target size={10} className="text-indigo-400/90" aria-hidden="true" />
                                                        <span className="text-[9px] font-extrabold uppercase tracking-[0.22em] text-slate-400">
                                                            Concurso · Foco Principal
                                                        </span>
                                                        {displaySuggestion && (
                                                            <button
                                                                type="button"
                                                                onClick={() => commitName(displaySuggestion)}
                                                                className="inline-flex items-center gap-1 rounded-full border border-indigo-400/30 bg-indigo-500/15 hover:bg-indigo-500/25 px-2 py-0.5 text-[9px] font-bold text-indigo-200 transition-colors"
                                                                title={`Padronizar escrita para "${displaySuggestion}"`}
                                                            >
                                                                <Sparkles size={9} />
                                                                <span>Aa</span>
                                                            </button>
                                                        )}
                                                    </div>

                                                    <div className="flex items-center gap-1 max-w-full">
                                                        <button
                                                            type="button"
                                                            onClick={startEditing}
                                                            className={`group/title inline-flex items-center gap-2.5 rounded-xl px-3.5 py-1 transition-all max-w-[430px] ${isPlaceholder
                                                                    ? 'border border-dashed border-indigo-400/45 bg-indigo-500/10 hover:bg-indigo-500/20'
                                                                    : 'border border-transparent hover:border-white/10 hover:bg-white/[0.04]'
                                                                }`}
                                                            title="Clique para editar o nome do concurso"
                                                            aria-label={`Editar nome do concurso: ${displayName}`}
                                                        >
                                                            <span
                                                                className={`text-lg lg:text-xl font-black tracking-tight truncate leading-[1.3] ${isPlaceholder ? 'text-indigo-200' : 'neon-text'
                                                                    }`}
                                                            >
                                                                {isPlaceholder ? 'Definir nome do concurso...' : displayName}
                                                            </span>
                                                            <span
                                                                className={`inline-flex items-center justify-center w-6 h-6 rounded-lg border transition-all shrink-0 ${isPlaceholder
                                                                        ? 'border-indigo-400/40 bg-indigo-500/20 text-indigo-200'
                                                                        : 'border-white/10 bg-white/[0.03] text-slate-400 opacity-65 group-hover/title:opacity-100 group-hover/title:text-indigo-200 group-hover/title:border-indigo-400/35 group-hover/title:bg-indigo-500/15'
                                                                    }`}
                                                            >
                                                                <Pencil size={11} aria-hidden="true" />
                                                            </span>
                                                        </button>

                                                        {showContestSwitcherBtn && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setSwitcherOpen((prev) => !prev)}
                                                                className={`inline-flex items-center gap-1 h-8 px-2 rounded-xl border text-xs font-bold transition-all shrink-0 ${switcherOpen
                                                                        ? 'border-indigo-400/45 bg-indigo-500/20 text-indigo-100'
                                                                        : 'border-white/[0.07] bg-white/[0.03] hover:bg-white/[0.08] text-slate-400 hover:text-white'
                                                                    }`}
                                                                title="Trocar ou criar novo concurso"
                                                                aria-label="Alternar entre concursos"
                                                                aria-expanded={switcherOpen}
                                                            >
                                                                {contestEntries.length > 1 && (
                                                                    <span className="text-[10px] font-mono text-indigo-300">
                                                                        {contestEntries.length}
                                                                    </span>
                                                                )}
                                                                <ChevronDown
                                                                    size={14}
                                                                    className={`transition-transform duration-200 ${switcherOpen ? 'rotate-180' : ''}`}
                                                                />
                                                            </button>
                                                        )}
                                                    </div>

                                                    {switcherOpen && (
                                                        <div className="absolute top-full mt-2 w-72 rounded-2xl border border-white/10 bg-slate-950/95 backdrop-blur-xl p-2 shadow-2xl z-50">
                                                            <div className="px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center justify-between">
                                                                <span>Meus Concursos</span>
                                                                <span className="font-mono text-slate-500">{contestEntries.length}</span>
                                                            </div>
                                                            <div className="max-h-56 overflow-y-auto custom-scrollbar space-y-1">
                                                                {contestEntries.map(([id, rawLabel]) => {
                                                                    const label = typeof rawLabel === 'string' && rawLabel.trim()
                                                                        ? rawLabel.trim()
                                                                        : 'Novo Concurso';
                                                                    const isActive = id === activeContestId;
                                                                    return (
                                                                        <button
                                                                            key={id}
                                                                            type="button"
                                                                            onClick={() => {
                                                                                setSwitcherOpen(false);
                                                                                if (!isActive && typeof onSwitchContest === 'function') {
                                                                                    onSwitchContest(id);
                                                                                }
                                                                            }}
                                                                            className={`w-full flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-xs text-left transition-colors ${isActive
                                                                                    ? 'bg-indigo-500/20 border border-indigo-400/35 text-white font-bold'
                                                                                    : 'text-slate-300 hover:bg-white/[0.06] hover:text-white'
                                                                                }`}
                                                                        >
                                                                            <span className="flex items-center gap-2 min-w-0">
                                                                                <Layers
                                                                                    size={13}
                                                                                    className={isActive ? 'text-indigo-300 shrink-0' : 'text-slate-500 shrink-0'}
                                                                                />
                                                                                <span className="truncate">{label}</span>
                                                                            </span>
                                                                            {isActive && <Check size={13} className="text-emerald-400 shrink-0" />}
                                                                        </button>
                                                                    );
                                                                })}
                                                            </div>
                                                            <div className="mt-2 pt-2 border-t border-white/10 flex flex-col gap-1">
                                                                <button
                                                                    type="button"
                                                                    onClick={startEditing}
                                                                    className="w-full flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                                                                >
                                                                    <Pencil size={12} className="text-indigo-300" />
                                                                    <span>Renomear concurso atual</span>
                                                                </button>
                                                                {typeof onCreateContest === 'function' && (
                                                                    <button
                                                                        type="button"
                                                                        onClick={handleCreateContestFromHeader}
                                                                        className="w-full flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 px-2.5 py-1.5 text-xs font-bold text-emerald-300 transition-colors"
                                                                    >
                                                                        <Plus size={13} />
                                                                        <span>Criar Novo Concurso</span>
                                                                    </button>
                                                                )}
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                        </div>

                                        {/* ─── RIGHT SIDE ─── */}
                                        <div className="flex items-center gap-2.5 flex-1 justify-end min-w-0">
                                            {daysToGoal !== null && (
                                                <span
                                                    className={`hidden xl:inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[10px] font-mono font-bold shrink-0 ${daysToGoal < 0
                                                            ? 'bg-slate-800/60 border-white/10 text-slate-400'
                                                            : daysToGoal <= 30
                                                                ? 'bg-rose-500/15 border-rose-500/30 text-rose-300'
                                                                : 'bg-teal-500/10 border-teal-500/25 text-teal-300'
                                                        }`}
                                                    title="Contagem regressiva até a data da prova"
                                                >
                                                    <Calendar size={11} />
                                                    {daysToGoal === 0 ? 'Prova Hoje!' : daysToGoal > 0 ? `Faltam ${daysToGoal}d` : `Há ${Math.abs(daysToGoal)}d`}
                                                </span>
                                            )}
                                            {typeof onOpenCommandPalette === 'function' && (
                                                <button
                                                    type="button"
                                                    onClick={onOpenCommandPalette}
                                                    className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-white/[0.03] border border-white/[0.07] hover:bg-white/[0.08] text-slate-400 hover:text-white text-xs transition-all shrink-0 cursor-pointer"
                                                    title="Busca rápida entre menus, gráficos e tópicos (Ctrl+K)"
                                                    aria-label="Abrir busca rápida global"
                                                >
                                                    <Search size={14} />
                                                    <span className="hidden 2xl:inline text-[11px] font-semibold">Buscar</span>
                                                    <kbd className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-black/40 border border-white/10 text-slate-400">
                                                        Ctrl+K
                                                    </kbd>
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                onClick={onUndo}
                                                className="p-1.5 rounded-xl bg-white/[0.02] border border-white/[0.05] hover:bg-white/[0.08] transition-all text-slate-500 hover:text-white group relative flex-shrink-0"
                                                aria-label="Desfazer última ação"
                                            >
                                                <RotateCcw size={16} aria-hidden="true" />
                                                <span className="absolute -bottom-10 left-1/2 -translate-x-1/2 text-[9px] font-black uppercase tracking-widest bg-black/90 border border-white/10 px-2 py-1 rounded opacity-0 group-hover:opacity-100 transition-opacity whitespace-nowrap pointer-events-none z-50">
                                                    Desfazer
                                                </span>
                                            </button>
                                            <div className="h-8 w-[1px] bg-white/[0.05] mx-1 flex-shrink-0" />
                                            <TimeDisplay />
                                        </div>
                                    </div>
                                </header>
                            </>
                            );
});

                            export default Header;
