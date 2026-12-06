import { PageErrorBoundary } from '../components/ErrorBoundary';
import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import PersonalRanking from '../components/PersonalRanking';
import VolumeRanking from '../components/VolumeRanking';
import PerformanceTable from '../components/PerformanceTable';
import SubtopicsTable from '../components/SubtopicsTable';
import { useAppStore } from '../store/useAppStore';
import { useShallow } from 'zustand/react/shallow';
import { RotateCcw, CheckSquare, Target, Hash, Wallet, PlusCircle, Trophy, BarChart3 } from 'lucide-react';
import { useToast } from '../hooks/useToast';
import ConfirmModal from '../components/ConfirmModal';
import { normalizePriority } from '../utils/colorHelper';
import {
  toSafeArray,
  resolveContestScoreDomain,
  computeCategoryPerformanceStats
} from '../utils/tasksStatsHelper';
import { reconcileContestCategoriesHistory, isRealSimuladoRow } from '../utils/simuladoReconciler';
import { isSubjectAlreadyActiveInPomodoro } from '../utils/pomodoroHelpers';

const EMPTY_ARRAY = Object.freeze([]);

export default function Tasks() {
  const navigate = useNavigate();
  const showToast = useToast();
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [activePanel, setActivePanel] = useState(() => {
    try {
      const savedPanel = localStorage.getItem('tasks_active_panel');
      return savedPanel === 'performance' ? 'performance' : 'rankings';
    } catch {
      return 'rankings';
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('tasks_active_panel', activePanel);
    } catch {
      // Ignora falha em ambientes com storage restrito
    }
  }, [activePanel]);

  const resetSimuladoStats = useAppStore(state => state.resetSimuladoStats);
  const storeActions = useAppStore(useShallow(state => ({
    toggleTask: state.toggleTask,
    updateTask: state.updateTask,
    deleteTask: state.deleteTask,
    addCategory: state.addCategory,
    deleteCategory: state.deleteCategory,
    addTask: state.addTask,
    togglePriority: state.togglePriority,
    startPomodoroSession: state.startPomodoroSession,
    setDashboardFilter: state.setDashboardFilter,
    importCategory: state.importCategory,
    dashboardFilter: state.appState?.dashboardFilter || 'all',
    activeId: state.appState?.activeId || 'default',
    contests: state.appState?.contests || {}
  })));

  const { rawCategories, rawSimuladoRows, contestMaxScore, contestMinScore, contestPenalty, hasContestSimulados } = useAppStore(useShallow(state => {
    const currentActiveId = state.appState?.activeId || 'default';
    const activeContest = state.appState?.contests?.[currentActiveId];
    const rowsArr = toSafeArray(activeContest?.simuladoRows);
    const simsArr = toSafeArray(activeContest?.simulados);
    return {
      rawCategories: activeContest?.categories ?? EMPTY_ARRAY,
      rawSimuladoRows: activeContest?.simuladoRows ?? EMPTY_ARRAY,
      contestMaxScore: activeContest?.maxScore ?? activeContest?.user?.maxScore,
      contestMinScore: activeContest?.minScore ?? activeContest?.user?.minScore,
      contestPenalty: activeContest?.penaltyPerWrong ?? 0,
      hasContestSimulados:
        rowsArr.some(isRealSimuladoRow) ||
        simsArr.some(s => s && s.valid !== false && s.validated !== false && s.source !== 'manual-error-notebook')
    };
  }));

  const baseCategories = useMemo(() => {
    return toSafeArray(rawCategories).map(c => ({
      ...c,
      tasks: toSafeArray(c?.tasks)
    }));
  }, [rawCategories]);

  const { maxScore, minScore } = useMemo(() => {
    return resolveContestScoreDomain(
      { maxScore: contestMaxScore, minScore: contestMinScore },
      baseCategories
    );
  }, [contestMaxScore, contestMinScore, baseCategories]);

  const categories = useMemo(() => {
    const rowsArr = toSafeArray(rawSimuladoRows);
    if (!baseCategories.length || !rowsArr.some(isRealSimuladoRow)) {
      return baseCategories;
    }
    return reconcileContestCategoriesHistory(baseCategories, rowsArr, maxScore, minScore, {
      penaltyPerWrong: Number(contestPenalty) || 0
    });
  }, [baseCategories, rawSimuladoRows, maxScore, minScore, contestPenalty]);

  const handleStartStudyingFromTasks = useCallback((categoryId, taskId) => {
    const cat = categories.find(c => c && (c.id === categoryId || c.name === categoryId));
    const tsk = toSafeArray(cat?.tasks).find(t => t && (t.id === taskId || t.text === taskId || t.title === taskId));
    if (!cat || !tsk || typeof storeActions.startPomodoroSession !== 'function') return;

    const nextSubject = {
      categoryId: cat.id || cat.name,
      taskId: tsk.id || taskId,
      category: cat.name,
      task: tsk.title || tsk.text || 'Estudo',
      priority: normalizePriority(tsk.priority),
      source: 'tasks'
    };

    const currentPomodoro = useAppStore.getState().appState?.pomodoro;
    if (isSubjectAlreadyActiveInPomodoro(currentPomodoro, nextSubject, cat, tsk)) {
      navigate('/pomodoro');
      return;
    }

    storeActions.startPomodoroSession(nextSubject);
    showToast(`Iniciando estudos: ${cat.name} - ${tsk.title || tsk.text || 'Estudo'}`, 'success');
    navigate('/pomodoro');
  }, [categories, storeActions, showToast, navigate]);

  const overviewStats = useMemo(() => {
    let totalQuestions = 0;
    let totalCorrect = 0;
    let totalWrong = 0;
    let totalTasks = 0;
    let completedTasks = 0;
    let hasHistoryEntries = false;

    categories.forEach(cat => {
      const perf = computeCategoryPerformanceStats(cat, maxScore, minScore);
      totalQuestions += perf.totalVolume;
      totalCorrect += perf.correct;
      totalWrong += perf.wrong;
      totalTasks += perf.totalTasks;
      completedTasks += perf.completedTasks;
      if (toSafeArray(cat?.simuladoStats?.history).length > 0) {
        hasHistoryEntries = true;
      }
    });

    const netBalance = totalCorrect - totalWrong;
    const overallAccuracy = totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : 0;
    const syllabusPct = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

    return {
      totalCategories: categories.length,
      totalQuestions,
      totalCorrect,
      totalWrong,
      netBalance,
      overallAccuracy,
      totalTasks,
      completedTasks,
      syllabusPct,
      hasPerformanceData: totalQuestions > 0 || hasHistoryEntries || hasContestSimulados
    };
  }, [categories, maxScore, minScore, hasContestSimulados]);

  const handleResetConfirm = () => {
    resetSimuladoStats();
    setShowResetConfirm(false);
    showToast('Resetado com sucesso!', 'success');
  };

  const formatCount = (val) => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return '0';
    return val.toLocaleString('pt-BR');
  };

  const formatBalance = (val) => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return '0';
    const formatted = Math.abs(val).toLocaleString('pt-BR');
    if (val > 0) return `+${formatted}`;
    if (val < 0) return `-${formatted}`;
    return '0';
  };

  const panels = [
    {
      id: 'rankings',
      label: 'Rankings & Destaques',
      icon: Trophy,
      badge: `${overviewStats.totalCategories} Matérias`
    },
    {
      id: 'performance',
      label: 'Quadro de Performance',
      icon: BarChart3,
      badge: `${overviewStats.totalTasks} Tópicos`
    }
  ];

  if (categories.length === 0) {
    return (
      <PageErrorBoundary pageName="Tarefas">
        <div className="min-h-[50vh] flex items-center justify-center text-center px-4 relative">
          <div className="absolute w-72 h-72 bg-amber-500/10 rounded-full blur-[100px] pointer-events-none" />
          <div className="relative max-w-md p-8 rounded-3xl bg-slate-900/60 border border-white/10 backdrop-blur-2xl shadow-2xl">
            <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-amber-500/20 to-orange-500/10 border border-amber-500/30 text-amber-400 flex items-center justify-center mx-auto mb-4 shadow-lg shadow-amber-500/10">
              <CheckSquare size={26} />
            </div>
            <h2 className="text-white font-black uppercase tracking-wider text-sm">Sem tarefas cadastradas</h2>
            <p className="text-slate-400 text-xs mt-2 leading-relaxed">
              Cadastre suas matérias e o edital para desbloquear rankings dinâmicos, métricas de volume e quadros analíticos detalhados.
            </p>
            <button
              type="button"
              onClick={() => navigate('/')}
              className="mt-6 inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 via-amber-400 to-amber-500 text-slate-950 font-black text-xs transition-all shadow-lg shadow-amber-500/25 hover:scale-[1.02] cursor-pointer"
            >
              <PlusCircle size={15} />
              Ir para Meu Painel
            </button>
          </div>
        </div>
      </PageErrorBoundary>
    );
  }

  return (
    <PageErrorBoundary pageName="Tarefas">
      <div className="relative space-y-6 animate-fade-in pb-10">

        {/* Top Header & Panel Switcher */}
        <div className="flex flex-col gap-3 pb-4 border-b border-white/[0.07]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-slate-900 border border-white/10 flex items-center justify-center shrink-0">
              <CheckSquare size={20} className="text-amber-400" />
            </div>
            <div>
              <div className="flex items-center gap-2.5 flex-wrap">
                <h1 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
                  Tarefas & Performance
                </h1>
              </div>
              <p className="text-xs sm:text-sm text-slate-400 mt-1">
                Acompanhe rankings, volume e o quadro analítico detalhado do seu edital
              </p>
            </div>
          </div>
          </div>

          {/* Panel Selector */}
          <div className="grid grid-cols-1 sm:grid-cols-2 items-stretch bg-slate-950/50 border border-white/[0.08] rounded-xl p-1 gap-1" role="tablist" aria-label="Seções de tarefas">
            {panels.map((panel) => {
              const Icon = panel.icon;
              const isActive = activePanel === panel.id;
              return (
                <button
                  key={panel.id}
                  type="button"
                  aria-selected={isActive}
                  onClick={() => setActivePanel(panel.id)}
                  className={`min-w-0 flex items-center justify-start sm:justify-center gap-2 px-3 py-2.5 text-xs sm:text-sm font-semibold rounded-lg transition-colors cursor-pointer ${isActive
                          ? 'bg-amber-400 text-slate-950'
                          : 'text-slate-400 hover:text-white hover:bg-white/[0.04]'
                  }`}
                >
                  <Icon size={16} className={`shrink-0 ${isActive ? 'text-slate-950' : 'text-slate-500'}`} />
                  <span className="truncate">{panel.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Executive KPI Summary Strip */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-900/40 border border-white/[0.07]">
            <div className="w-9 h-9 rounded-lg bg-amber-500/10 text-amber-400 flex items-center justify-center shrink-0">
              <CheckSquare size={16} />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wider text-slate-500">Progresso</p>
              <p className="text-lg font-bold text-white tabular-nums truncate">{overviewStats.syllabusPct}% <span className="text-xs font-medium text-slate-500">do edital</span></p>
            </div>
          </div>
          <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-900/40 border border-white/[0.07]">
            <div className="w-9 h-9 rounded-lg bg-sky-500/10 text-sky-400 flex items-center justify-center shrink-0">
              <Hash size={16} />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wider text-slate-500">Volume</p>
              <p className="text-lg font-bold text-white tabular-nums truncate">{formatCount(overviewStats.totalQuestions)} <span className="text-xs font-medium text-slate-500">questões</span></p>
            </div>
          </div>
          <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-900/40 border border-white/[0.07]">
            <div className="w-9 h-9 rounded-lg bg-emerald-500/10 text-emerald-400 flex items-center justify-center shrink-0">
              <Target size={16} />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wider text-slate-500">Aproveitamento</p>
              <p className="text-lg font-bold text-white tabular-nums truncate">{overviewStats.overallAccuracy}%</p>
            </div>
          </div>
          <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-900/40 border border-white/[0.07]">
            <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
              overviewStats.netBalance > 0 ? 'bg-emerald-500/10 text-emerald-400' : overviewStats.netBalance < 0 ? 'bg-rose-500/10 text-rose-400' : 'bg-slate-800 text-slate-400'
            }`}>
              <Wallet size={16} />
            </div>
            <div className="min-w-0">
              <p className="text-[10px] uppercase tracking-wider text-slate-500">Saldo</p>
              <p className={`text-lg font-bold tabular-nums truncate ${overviewStats.netBalance > 0 ? 'text-emerald-400' : overviewStats.netBalance < 0 ? 'text-rose-400' : 'text-slate-300'}`}>{formatBalance(overviewStats.netBalance)}</p>
            </div>
          </div>
        </div>

        {/* ═══ PAINEL 1: Rankings & Destaques ═══ */}
        {activePanel === 'rankings' ? (
          <div className="space-y-6 animate-fade-in">
            {/* Sub-header Painel 1 */}
            <div className="flex items-center gap-3 border-b border-white/[0.07] pb-3">
              <Trophy size={16} className="text-amber-400 shrink-0" />
              <p className="text-sm font-semibold text-slate-200">Rankings & Destaques</p>
              <p className="hidden md:block text-xs text-slate-500 ml-auto">
                Maior domínio, pontos fracos e volume
              </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
              <div className="lg:col-span-2">
                <PersonalRanking categories={categories} maxScore={maxScore} minScore={minScore} />
              </div>
              <div className="lg:col-span-1 h-full">
                <VolumeRanking categories={categories} maxScore={maxScore} minScore={minScore} />
              </div>
            </div>
          </div>
        ) : activePanel === 'performance' ? (
          /* ═══ PAINEL 2: Quadro de Performance ═══ */
          <div className="space-y-8 animate-fade-in">
            {/* Sub-header Painel 2 */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/[0.07] pb-3">
              <div className="flex items-center gap-3">
                <BarChart3 size={16} className="text-amber-400 shrink-0" />
                <p className="text-sm font-semibold text-slate-200">Quadro de Performance</p>
              </div>

                <button
                  type="button"
                  onClick={() => overviewStats.hasPerformanceData && setShowResetConfirm(true)}
                  disabled={!overviewStats.hasPerformanceData}
                  className={`group self-start sm:self-auto px-4 py-2.5 rounded-xl text-xs font-bold transition-all duration-200 flex items-center gap-2.5 shrink-0 border ${
                    overviewStats.hasPerformanceData
                      ? 'bg-slate-800/90 hover:bg-rose-500/15 text-slate-300 hover:text-rose-300 border-white/10 hover:border-rose-500/30 shadow-md hover:shadow-rose-500/10 cursor-pointer active:scale-95'
                      : 'bg-slate-900/40 text-slate-600 cursor-not-allowed border-white/5 opacity-50'
                  }`}
                  title={overviewStats.hasPerformanceData ? 'Resetar dados do quadro' : 'Sem dados de performance para resetar'}
                >
                  <RotateCcw
                    size={14}
                    className={`transition-transform duration-300 ${
                      overviewStats.hasPerformanceData
                        ? 'text-amber-400 group-hover:text-rose-400 group-hover:-rotate-90'
                        : 'text-slate-600'
                    }`}
                  />
                  <span>Resetar Quadro</span>
                </button>
              </div>

            <div className="space-y-8">
              <PerformanceTable categories={categories} maxScore={maxScore} minScore={minScore} />
              <SubtopicsTable categories={categories} maxScore={maxScore} minScore={minScore} />
            </div>
          </div>
        ) : null}

      </div>

      <ConfirmModal
        isOpen={showResetConfirm}
        onClose={() => setShowResetConfirm(false)}
        onConfirm={handleResetConfirm}
        title="Resetar Performance"
        message="Tem certeza que deseja resetar os dados de estatística do quadro de performance?"
        confirmText="Resetar Dados"
        type="warning"
        icon={RotateCcw}
      />
    </PageErrorBoundary>
  );
}
