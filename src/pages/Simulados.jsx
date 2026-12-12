import { PageErrorBoundary } from '../components/ErrorBoundary';
import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import SimuladoAnalysis from '../components/SimuladoAnalysis';
import AIGeneratedSimulado from '../components/ai/AIGeneratedSimulado';
import { useAppStore } from '../store/useAppStore';
import { useShallow } from 'zustand/react/shallow';
import { useToast } from '../hooks/useToast';
import { useStudyDay } from '../hooks/useExamHistory';
import { normalize, isSubjectMatch } from '../utils/normalization';
import { rebuildCategoryDay, computeCategorySimuladoStats, DEFAULT_SIMULADO_HISTORY_CAP, getSimuladoRowTotal, isAISimuladoRow as isAiSimuladoRow, isRealSimuladoRow, resolveCategoryScoreDomain } from '../utils/simuladoReconciler';
import { computeDailySummaryMetrics, markReplacedManualRows, markSimuladoDeletions } from '../store/slices/simuladoLifecycle.js';
import { reconcileContestCalibration } from '../utils/simuladoCalibration';
import { computeEffectiveScoreRatio, resolveExamScoreDomain, toFiniteNumber } from '../utils/scoreHelper';
import { getDateKey, normalizeDate } from '../utils/dateHelper';
import { generateId } from '../utils/idGenerator';
import { clearUrgencyCache, clearTopicsCache } from '../utils/coachCaches';
import { clearMcCache } from '../utils/coachAdaptive';
import { syncAdaptiveFeatureFlags } from '../engine/adaptive/adaptiveMaturityEngine';
import { useAuth } from '../context/useAuth';
import { isAdminUser } from '../utils/adminAccess';
import {
  ListChecks, Brain, History as HistoryIcon,
  ChevronRight, Clock, Target, TrendingUp, TrendingDown,
  Minus, Sparkles, PenLine, BarChart3, CalendarDays, AlertTriangle
} from 'lucide-react';
import StudyHistory from '../components/StudyHistory';
import ErrorNotebook from '../components/ai/ErrorNotebook';

/* ─────────────────────────────────────────────
   HELPER: Extrai timestamp seguro de uma row
   ───────────────────────────────────────────── */
const getRowTimestamp = (r) => {
  const rawDate = r?.date;
  const rawTs = r?.lastUpdated || r?.createdAt;
  const dateKey = rawDate ? getDateKey(normalizeDate(rawDate)) : null;
  const tsKey = rawTs ? getDateKey(normalizeDate(rawTs)) : null;
  if (dateKey && (!tsKey || dateKey !== tsKey)) {
    const parsedDay = normalizeDate(dateKey);
    const dayMs = parsedDay ? parsedDay.getTime() : 0;
    const editTieBreaker = rawTs ? Math.min(43199999, Math.max(0, (Date.parse(rawTs) || 0) % 43200000)) : 0;
    return (Number.isFinite(dayMs) ? dayMs : 0) + editTieBreaker;
  }
  const raw = rawTs || rawDate;
  if (!raw) return 0;
  const parsed = normalizeDate(raw);
  const t = parsed ? parsed.getTime() : new Date(raw).getTime();
  return Number.isFinite(t) ? t : 0;
};

/* ─────────────────────────────────────────────
   HELPER: Formata data/hora para exibição
   ───────────────────────────────────────────── */
const formatDateTime = (r) => {
  const rawDate = r?.date;
  const rawTs = r?.lastUpdated || r?.createdAt;
  const dateKey = rawDate ? getDateKey(normalizeDate(rawDate)) : null;
  const tsKey = rawTs ? getDateKey(normalizeDate(rawTs)) : null;
  if (dateKey && tsKey && dateKey !== tsKey) {
    const refD = normalizeDate(rawDate);
    if (refD && !isNaN(refD.getTime())) {
      return refD.toLocaleDateString('pt-BR', {
        day: '2-digit', month: '2-digit', year: 'numeric'
      });
    }
  }
  const raw = rawTs || rawDate;
  if (!raw) return '—';
  const d = normalizeDate(raw);
  if (!d || isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('pt-BR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit'
  });
};

const manualTopicKey = row => JSON.stringify([
  String(row.categoryId ?? normalize(row.subject)),
  String(row.topicId ?? row.taskId ?? normalize(row.topic))
]);
const manualAttemptKey = row => JSON.stringify([row.batchId ?? null, manualTopicKey(row)]);

const isErrorNotebookOnlyRow = (r) => r?.source === 'manual-error-notebook';

const getSimuladoSource = (rows) => {
  if (!rows || rows.length === 0) return null;
  const hasAI = rows.some(r => isAiSimuladoRow(r));
  const hasManual = rows.some(r => r?.source === 'manual' || !isAiSimuladoRow(r));
  if (hasAI && hasManual) return 'mixed';
  if (hasAI) return 'ai';
  return 'manual';
};

/* ─────────────────────────────────────────────
   COMPONENTE: Badge de origem
   ───────────────────────────────────────────── */
const SourceBadge = ({ source }) => {
  if (!source) return null;
  const config = {
    ai: { label: 'Simulado IA', icon: Sparkles, cls: 'bg-purple-500/15 text-purple-300 border-purple-500/30' },
    manual: { label: 'Simulado Manual', icon: PenLine, cls: 'bg-blue-500/15 text-blue-300 border-blue-500/30' },
    mixed: { label: 'IA + Manual', icon: BarChart3, cls: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' },
  };
  const c = config[source] || config.manual;
  const Icon = c.icon;
  return (
    <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-[10px] font-black uppercase tracking-widest border ${c.cls}`}>
      <Icon size={12} /> {c.label}
    </span>
  );
};

/* ─────────────────────────────────────────────
   COMPONENTE: Card de resumo diário (melhorado)
   ───────────────────────────────────────────── */
const DailyCard = ({ label, icon: Icon, data, accent, accentText, comparison }) => (
  <div className={`glass p-5 rounded-2xl border-l-4 ${accent} relative overflow-hidden group`}>
    {/* Glow decorativo */}
    <div className={`absolute -top-8 -right-8 w-24 h-24 rounded-full blur-2xl opacity-20 group-hover:opacity-40 transition-opacity ${accent.replace('border-', 'bg-')}`} />

    <div className="flex items-center gap-2 mb-3 relative z-10">
      <Icon size={16} className={accentText} />
      <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">{label}</span>
    </div>

    {data.totalQ > 0 ? (
      <div className="relative z-10">
        {/* Score principal */}
        <div className="flex items-baseline gap-2 mb-3">
          <span className="text-4xl font-black text-white tabular-nums">{data.pct}%</span>
          <span className="text-sm text-slate-400 font-medium">acerto</span>
          {/* Tendência */}
          {comparison !== null && (
            <span className={`ml-auto flex items-center gap-1 text-xs font-bold ${comparison > 0 ? 'text-emerald-400' : comparison < 0 ? 'text-rose-400' : 'text-slate-400'
              }`}>
              {comparison > 0 ? <TrendingUp size={14} /> : comparison < 0 ? <TrendingDown size={14} /> : <Minus size={14} />}
              {comparison > 0 ? '+' : ''}{comparison}pp
            </span>
          )}
        </div>

        {/* Métricas secundárias */}
        <div className="grid grid-cols-3 gap-3">
          <div className="bg-black/20 rounded-xl p-2.5 text-center">
            <div className="text-lg font-black text-white tabular-nums">{data.totalC ?? '—'}<span className="text-slate-500 text-xs">/{data.totalQ}</span></div>
            <div className="text-[9px] text-slate-500 uppercase tracking-wider mt-0.5">Acertos</div>
          </div>
          <div className="bg-black/20 rounded-xl p-2.5 text-center">
            <div className="text-lg font-black text-white tabular-nums">{data.subjects}</div>
            <div className="text-[9px] text-slate-500 uppercase tracking-wider mt-0.5">Matérias</div>
          </div>
          <div className="bg-black/20 rounded-xl p-2.5 text-center">
            <div className="text-lg font-black text-white tabular-nums">{data.count}</div>
            <div className="text-[9px] text-slate-500 uppercase tracking-wider mt-0.5">Registros</div>
          </div>
        </div>

        {/* Breakdown por matéria (top 3) */}
        {data.bySubject && data.bySubject.length > 0 && (
          <div className="mt-3 space-y-1.5">
            <div className="text-[9px] text-slate-500 uppercase tracking-widest font-bold">Por Matéria</div>
            {data.bySubject.slice(0, 3).map(s => (
              <div key={s.key} className="flex items-center gap-2">
                <span className="text-[11px] text-slate-300 truncate flex-1 min-w-0">{s.name}</span>
                <div className="w-20 h-1.5 bg-black/30 rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full ${s.pct >= 70 ? 'bg-emerald-500' : s.pct >= 50 ? 'bg-amber-500' : 'bg-rose-500'}`}
                    style={{ width: `${Math.min(100, s.pct)}%` }}
                  />
                </div>
                <span className="text-[10px] font-bold text-slate-400 w-8 text-right tabular-nums">{s.pct}%</span>
              </div>
            ))}
          </div>
        )}
      </div>
    ) : (
      <div className="relative z-10 py-6 text-center">
        <Clock size={28} className="mx-auto mb-2 text-slate-600" />
        <p className="text-sm text-slate-500">Nenhum simulado registrado.</p>
      </div>
    )}
  </div>
);

/* ─────────────────────────────────────────────
   COMPONENTE: Cards de resumo Hoje / Ontem
   ───────────────────────────────────────────── */
function DailySummaryCards({ simuladoRows, contest, todayKey }) {
  const summary = useMemo(() => {
    const yesterdayDate = normalizeDate(todayKey);
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterdayKey = getDateKey(normalizeDate(yesterdayDate));

    const calcDay = (dayKey) => {
      const safeRows = (Array.isArray(simuladoRows) ? simuladoRows : Object.values(simuladoRows || {})).filter(Boolean);
      const rows = safeRows.filter((r) => {
        if (r.valid === false || r.validated === false || isErrorNotebookOnlyRow(r)) return false;
        const rk = getDateKey(normalizeDate(r.date || r.createdAt));
        return rk === dayKey && getSimuladoRowTotal(r) > 0;
      });
      const { total, correct, scorePct } = computeDailySummaryMetrics(rows, contest, contest.minScore, contest.maxScore);
      const subjectMap = new Map();
      for (const row of rows) {
        const key = String(row.categoryId ?? row.subject);
        if (!subjectMap.has(key)) subjectMap.set(key, []);
        subjectMap.get(key).push(row);
      }
      const bySubject = Array.from(subjectMap, ([key, group]) => {
        const category = contest.categories.find(c => group[0].categoryId != null
          ? String(c.id) === String(key) : isSubjectMatch(c.name, key));
        const domain = resolveCategoryScoreDomain(category, contest.maxScore, contest.minScore);
        const result = computeDailySummaryMetrics(group, { penaltyPerWrong: contest.penaltyPerWrong }, domain.minScore, domain.maxScore);
        return { key, name: group[0].subject || 'Geral', pct: Math.round(result.scorePct), t: result.total };
      }).sort((a, b) => b.t - a.t);
      return { totalQ: total, totalC: correct, pct: Math.round(scorePct), subjects: bySubject.length, count: rows.length, bySubject };
    };

    const today = calcDay(todayKey);
    const yesterday = calcDay(yesterdayKey);

    return { today, yesterday };
  }, [simuladoRows, contest, todayKey]);

  // Comparação: hoje vs ontem (em pontos percentuais)
  const comparison = (summary.today.totalQ > 0 && summary.yesterday.totalQ > 0)
    ? summary.today.pct - summary.yesterday.pct
    : null;

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
      {/* HOJE — lado esquerdo */}
      <DailyCard
        label="Hoje"
        icon={CalendarDays}
        data={summary.today}
        accent="border-emerald-500"
        accentText="text-emerald-400"
        comparison={comparison}
      />
      {/* ONTEM — lado direito */}
      <DailyCard
        label="Ontem"
        icon={HistoryIcon}
        data={summary.yesterday}
        accent="border-blue-500"
        accentText="text-blue-400"
        comparison={null}
      />
    </div>
  );
}

/* ─────────────────────────────────────────────
   PÁGINA PRINCIPAL: Simulados
   ───────────────────────────────────────────── */
export default function Simulados() {
  const location = useLocation();
  const auth = useAuth();
  const isAdmin = isAdminUser(auth?.currentUser);
  const { activeId, categories, simuladoRows, studySessions, contestPenalty, rawMax, rawMin, mcWeights, mcEqualWeights } = useAppStore(useShallow(state => {
    const contest = state.appState?.contests?.[state.appState?.activeId] || {};
    return {
      activeId: state.appState?.activeId,
      categories: contest.categories,
      rawMax: contest.maxScore ?? contest.settings?.maxScore,
      rawMin: contest.minScore ?? contest.settings?.minScore,
      mcWeights: contest.mcWeights,
      mcEqualWeights: contest.mcEqualWeights ?? state.appState?.mcEqualWeights ?? true,
      simuladoRows: contest.simuladoRows,
      studySessions: contest.studySessions,
      contestPenalty: Math.max(0, Number(contest.penaltyPerWrong) || 0),
    };
  }));
  const setData = useAppStore(state => state.setData);
  const showToast = useToast();
  const deleteSession = useAppStore((state) => state.deleteSession);
  const deleteSimulado = useAppStore((state) => state.deleteSimulado);
  const todayDefaultKey = useStudyDay();
  const [manualDate, setManualDate] = useState('');

  // P05 PERF FIX: Granular dependencies directly referencing destructured state
  const categoriesArray = useMemo(
    () => (Array.isArray(categories) ? categories : Object.values(categories || {})).filter(Boolean),
    [categories]
  );
  const scoring = useMemo(() => ({
    ...resolveExamScoreDomain(categoriesArray, rawMax, rawMin),
    categories: categoriesArray, mcEqualWeights, mcWeights, penaltyPerWrong: contestPenalty,
  }), [categoriesArray, rawMax, rawMin, mcEqualWeights, mcWeights, contestPenalty]);
  const simuladoRowsArray = useMemo(
    () => (Array.isArray(simuladoRows) ? simuladoRows : Object.values(simuladoRows || {})).filter(Boolean),
    [simuladoRows]
  );
  const studySessionsArray = useMemo(
    () => (Array.isArray(studySessions) ? studySessions : Object.values(studySessions || {})).filter(Boolean),
    [studySessions]
  );

  /* ── Rows do formulário manual (suporta data de hoje ou retroativa) ── */
  const displayRows = useMemo(() => {
    if (!categoriesArray.length || !categories) return [];
    const targetDayKey = (manualDate && /^\d{4}-\d{2}-\d{2}$/.test(manualDate)) ? manualDate : todayDefaultKey;
    const rawDayRows = simuladoRowsArray.filter(
      r => r && !isErrorNotebookOnlyRow(r) && getDateKey(normalizeDate(r.date || r.createdAt)) === targetDayKey
    );
    const rows = [];
    const savedManualRows = new Map();
    rawDayRows.forEach(row => {
      if (!isAiSimuladoRow(row) && isRealSimuladoRow(row)) {
        savedManualRows.set(manualTopicKey(row), row);
      }
    });
    const findSaved = (cat, topicId, topic) => {
      const byCategory = { categoryId: cat.id, subject: cat.name, topic };
      return savedManualRows.get(manualTopicKey({ ...byCategory, topicId }))
        ?? savedManualRows.get(manualTopicKey(byCategory))
        ?? savedManualRows.get(manualTopicKey({ subject: cat.name, topic }));
    };
    categoriesArray.forEach(cat => {
      if (!cat) return;
      const rawTasks = cat.tasks || [];
      const tasks = (Array.isArray(rawTasks) ? rawTasks : Object.values(rawTasks)).filter(Boolean);
      if (tasks.length === 0) {
        const existing = findSaved(cat, 'nenhum', 'nenhum');
        rows.push(existing ? {
          ...existing,
          categoryId: existing.categoryId ?? cat.id,
          topicId: existing.topicId ?? 'nenhum',
          subject: cat.name,
          topic: 'nenhum'
        } : {
          id: `manual-${targetDayKey}-fallback-${cat.id}`, categoryId: cat.id, topicId: 'nenhum', subject: cat.name, topic: 'nenhum',
          correct: 0, total: 0, isAuto: false, source: 'manual'
        });
      } else {
        tasks.forEach(task => {
          const title = String(task.title || task.text || '').trim();
          if (!title) return;
          const existing = findSaved(cat, task.id, title);
          rows.push(existing ? {
            ...existing,
            categoryId: existing.categoryId ?? cat.id,
            topicId: existing.topicId ?? task.id,
            subject: cat.name,
            topic: title
          } : {
            id: `manual-${targetDayKey}-${cat.id}-${task.id}`, categoryId: cat.id, topicId: task.id, subject: cat.name, topic: title,
            correct: 0, total: 0, isAuto: false, source: 'manual'
          });
        });
      }
    });
    return rows;
  }, [categoriesArray, simuladoRowsArray, categories, manualDate, todayDefaultKey]);

  /* ── FIX: Último simulado — lógica corrigida e robusta ── */
  const lastSimuladoData = useMemo(() => {
    if (!simuladoRowsArray.length) return { rows: [], source: null, timestamp: null };

    // 1. Filtra apenas rows com dados reais de simulado (ignora notas avulsas do Caderno de Erros)
    const answeredRows = simuladoRowsArray.filter(
      (r) => isRealSimuladoRow(r) && getSimuladoRowTotal(r) > 0 &&
        getDateKey(normalizeDate(r.date || r.createdAt)) <= todayDefaultKey
    );
    if (answeredRows.length === 0) return { rows: [], source: null, timestamp: null };

    // 2. Ordena por timestamp (mais recente primeiro)
    const sorted = [...answeredRows].sort((a, b) => getRowTimestamp(b) - getRowTimestamp(a));
    const lastRef = sorted[0];
    if (!lastRef) return { rows: [], source: null, timestamp: null };

    const lastIsAI = Boolean(isAiSimuladoRow(lastRef));
    const day = getDateKey(normalizeDate(lastRef.date || lastRef.createdAt));
    const finalRows = answeredRows.filter(row => {
      if (Boolean(isAiSimuladoRow(row)) !== lastIsAI) return false;
      if (lastIsAI && lastRef.batchId) return row.batchId === lastRef.batchId;
      if (lastIsAI && row.batchId) return false;
      return row === lastRef || (day && getDateKey(normalizeDate(row.date || row.createdAt)) === day);
    });
    return {
      rows: finalRows,
      source: getSimuladoSource(finalRows),
      timestamp: formatDateTime(lastRef),
    };
  }, [simuladoRowsArray, todayDefaultKey]);

  const [mode, setMode] = useState('ai-generator');
  const firstMenuButton = useRef(null);
  const [subMode, setSubMode] = useState('ia');

  /* ── Handler de análise (salvamento) ── */
  const handleSimuladoAnalysis = useCallback((payload) => {
    try {
      if (useAppStore.getState().appState?.activeId !== activeId) return;
      const rawRows = Array.isArray(payload?.rawRows) ? payload.rawRows : [];
      // G-10 FIX: Validar rawRows antes de processar
      if (!rawRows.length) {
        showToast('Nenhuma linha válida para processar.', 'warning');
        return;
      }
      const realTodayKey = getDateKey(normalizeDate(new Date()));
      const todayKey = (manualDate && /^\d{4}-\d{2}-\d{2}$/.test(manualDate) && manualDate <= realTodayKey)
        ? manualDate
        : realTodayKey;
      const nowIso = new Date().toISOString();
      const batchId = generateId('batch');

      const validRowsForToast = rawRows.filter(
        (r) => r && r.subject && (String(r.topic || '').trim() || parseInt(r.total, 10) > 0) && Number(r.total) > 0
      );
      const totalQForToast = validRowsForToast.reduce((s, r) => s + (Number(r.total) || 0), 0);
      let shouldAwardDailyXP = false;

      setData((current) => {
        if (!current || typeof current !== 'object') return current;
        if (!current.categories && !current.simuladoRows) return current;
        const prev = current;
        const newCategories = (Array.isArray(prev.categories) ? prev.categories : Object.values(prev.categories || {}))
          .filter(Boolean)
          .map(c => ({
            ...c,
            simuladoStats: c.simuladoStats
              ? {
                ...c.simuladoStats,
                history: Array.isArray(c.simuladoStats.history)
                  ? [...c.simuladoStats.history]
                  : Object.values(c.simuladoStats.history || {})
              }
              : undefined
          }));
        const prevSimuladoRowsArray = Array.isArray(prev.simuladoRows)
          ? prev.simuladoRows : Object.values(prev.simuladoRows || {});

        const normalizedFormRows = rawRows
          .filter((r) => r && r.subject)
          .map((r) => ({ ...r, topic: String(r.topic || '').trim() || 'Geral' }));
        const actuallySubmittedRows = normalizedFormRows
          .filter((r) => Number.isFinite(Number(r.total)) && Number(r.total) > 0);
        const touchedIds = new Set(normalizedFormRows.map(r => r.id).filter(Boolean));
        const touchedKeys = new Set(normalizedFormRows.map(manualAttemptKey));
        const clearedTodayRows = [];
        const rowsToKeep = prevSimuladoRowsArray.filter((r) => {
          const isToday = getDateKey(normalizeDate(r?.date || r?.createdAt)) === todayKey;
          const isManual = r && !isAiSimuladoRow(r) && !isErrorNotebookOnlyRow(r);

          if (isToday && isManual && (touchedIds.has(r.id) || touchedKeys.has(manualAttemptKey(r)))) {
            clearedTodayRows.push(r);
            return false;
          }
          return true;
        });

        const contestPenalty = Math.max(0, Number(prev?.penaltyPerWrong) || 0);
        const manualSubmittedRows = actuallySubmittedRows
          .map((r) => {
            const total = Math.max(0, Number(r.total) || 0);
            // Uma nota importada não permite inferir quantas questões foram acertadas.
            if (!Number.isFinite(toFiniteNumber(r.correct, NaN)) &&
              [r.scorePoints, r.scorePct, r.score].some(value => Number.isFinite(toFiniteNumber(value, NaN)))) {
              return r;
            }
            const correct = Math.max(0, Math.min(Number(r.correct) || 0, total));
            const blanks = total > 0 ? Math.min(Math.max(0, total - correct), Math.max(0, Number(r.blanks) || 0)) : 0;
            const rowPenalty = Math.max(0, Number(r.penaltyPerWrong ?? contestPenalty) || 0);
            const category = newCategories.find(cat => r.categoryId != null
              ? String(cat.id) === String(r.categoryId) : isSubjectMatch(cat.name, r.subject));
            const rowDomain = resolveCategoryScoreDomain(category, scoring.maxScore, scoring.minScore);
            const effRow = computeEffectiveScoreRatio(correct, total, { blanks, penaltyPerWrong: rowPenalty, ...rowDomain });
            const pct = total > 0 ? Math.min(100, Number((effRow.ratio * 100).toFixed(2))) : 0;
            const hasExplicitPoints =
              r.scorePoints != null &&
              typeof r.scorePoints !== 'boolean' &&
              String(r.scorePoints).trim() !== '' &&
              Number.isFinite(Number(r.scorePoints)) &&
              r.scoreUnit !== 'pct' &&
              !r.isPercentage;
            const { scorePoints: _stalePts, netPoints: _staleNet, ...cleanRow } = r;
            return {
              ...cleanRow, id: r.id || generateId('row'), batchId: r.batchId || batchId,
              date: r.date || todayKey, createdAt: nowIso, lastUpdated: nowIso,
              validated: true, isAuto: false, source: 'manual',
              subject: String(r.subject || '').trim(), topic: String(r.topic || '').trim() || 'Geral',
              correct, total,
              blanks: effRow.blanks, penaltyPerWrong: rowPenalty,
              ...(effRow.penaltyApplied ? { netPoints: effRow.netPoints } : {}),
              ...(hasExplicitPoints
                ? { scorePoints: Number(r.scorePoints) }
                : { score: pct, scorePct: pct, isPercentage: true, scoreUnit: 'pct' })
            };
          });

        const getMs = (r) => getRowTimestamp(r);

        const combinedCandidateRows = [...rowsToKeep, ...manualSubmittedRows]
          .sort((a, b) => getMs(a) - getMs(b));
        const realCandidateRows = combinedCandidateRows.filter(r => !isErrorNotebookOnlyRow(r)).slice(-300);
        const errorNotebookRows = combinedCandidateRows.filter(r => isErrorNotebookOnlyRow(r)).slice(-200);
        const validatedRows = [...realCandidateRows, ...errorNotebookRows]
          .sort((a, b) => getMs(a) - getMs(b));

        const affectedRows = [...manualSubmittedRows, ...clearedTodayRows];
        newCategories.forEach(category => {
          const affected = affectedRows.some(row => row.categoryId != null
            ? String(row.categoryId) === String(category.id)
            : isSubjectMatch(row.subject, category.name));
          if (!affected) return;
          const otherDays = Object.values(category.simuladoStats?.history || {}).filter(entry =>
            entry && getDateKey(entry.date || entry.createdAt) !== todayKey);
          const day = rebuildCategoryDay(category, validatedRows, todayKey, scoring);
          if (day) otherDays.push({ ...day, createdAt: nowIso, lastUpdated: nowIso });
          category.simuladoStats = computeCategorySimuladoStats(
            category, otherDays, scoring.maxScore, scoring.minScore, { maxHistory: DEFAULT_SIMULADO_HISTORY_CAP }
          );
        });

        // Evento global de simulado manual (exclui rows IA para não duplicar eventos ai-simulado do mesmo dia)
        const todayValidatedRows = validatedRows.filter(
          (r) =>
            r &&
            r.valid !== false &&
            r.validated !== false &&
            !isErrorNotebookOnlyRow(r) &&
            !isAiSimuladoRow(r) &&
            getDateKey(normalizeDate(r?.date || r?.createdAt)) === todayKey
        );
        const { minScore: contestMin, maxScore: contestMax } = scoring;
        const resolvedEqualWeights = typeof prev.mcEqualWeights === 'boolean'
          ? prev.mcEqualWeights
          : (useAppStore.getState().appState?.mcEqualWeights ?? true);
        const contestContext = {
          ...prev,
          categories: newCategories,
          mcEqualWeights: resolvedEqualWeights,
        };
        const {
          total: totalQ,
          correct: totalC,
          penaltyPerWrong: globalPenalty,
          eff: globalEff,
          score: globalPoints,
          scorePct: globalPct,
        } = computeDailySummaryMetrics(todayValidatedRows, contestContext, contestMin, contestMax);

        const existingSimuladosRaw = Array.isArray(prev.simulados) ? prev.simulados : Object.values(prev.simulados || {});
        let updatedSimulados = existingSimuladosRaw.filter(Boolean);
        const dailyEvents = updatedSimulados.filter(
          s => s.type === 'auto-analyzer' && getDateKey(normalizeDate(s.date || s.createdAt)) === todayKey
        );
        const alreadyAwardedToday = dailyEvents.some(s => s.xpAwarded);
        let removedDailyEvents = [];
        if (totalQ > 0) {
          shouldAwardDailyXP = totalQForToast > 0 && !alreadyAwardedToday;
          const newSimuladoEvent = {
            id: dailyEvents[0]?.id || generateId('sim'), batchId, date: todayKey,
            score: globalPoints,
            scorePoints: globalPoints,
            scorePct: globalPct,
            sourceMinScore: contestMin, sourceMaxScore: contestMax,
            total: totalQ, ...(totalC != null ? { correct: totalC } : {}),
            ...(globalEff.blanks > 0 ? { blanks: globalEff.blanks } : {}),
            ...(globalEff.penaltyApplied ? { netPoints: globalEff.netPoints, penaltyPerWrong: globalPenalty } : {}),
            type: 'auto-analyzer', subject: 'Simulado Geral',
            source: 'manual',
            scoreUnit: 'points',
            isPercentage: false,
            xpAwarded: Boolean(alreadyAwardedToday || totalQForToast > 0),
            createdAt: nowIso, lastUpdated: nowIso
          };
          updatedSimulados = [...updatedSimulados.filter(s => !(getDateKey(normalizeDate(s?.date || s?.createdAt)) === todayKey && s?.type === 'auto-analyzer')), newSimuladoEvent]
            .sort((a, b) => getMs(a) - getMs(b)).slice(-DEFAULT_SIMULADO_HISTORY_CAP);
        } else if (clearedTodayRows.length > 0 && dailyEvents.length > 0) {
          removedDailyEvents = dailyEvents;
          updatedSimulados = updatedSimulados.filter(
            s => !(getDateKey(normalizeDate(s?.date || s?.createdAt)) === todayKey && s?.type === 'auto-analyzer')
          );
        }

        const next = { ...prev, categories: newCategories, simuladoRows: validatedRows, simulados: updatedSimulados, lastUpdated: nowIso };
        markReplacedManualRows(next, prevSimuladoRowsArray, rowsToKeep, manualSubmittedRows, nowIso);
        if (removedDailyEvents.length > 0) {
          markSimuladoDeletions(next, [], removedDailyEvents, nowIso);
        }
        reconcileContestCalibration(next, resolvedEqualWeights);
        return next;
      });

      clearUrgencyCache();
      clearTopicsCache();
      clearMcCache();
      try {
        const st = useAppStore.getState().appState;
        const cid = st?.activeId || 'default';
        if (st?.contests?.[cid]) {
          syncAdaptiveFeatureFlags(st.contests[cid], cid, { respectOverrides: true, isAdmin });
        }
      } catch {
        // non-blocking adaptive flag sync
      }

      if (totalQForToast > 0) {
        showToast('Simulado processado com sucesso!', 'success');
        setMode('analyzer');
        if (shouldAwardDailyXP) {
          try {
            useAppStore.getState().awardExperience?.(500);
          } catch (xpErr) {
            console.warn('Falha não-bloqueante ao conceder XP do simulado:', xpErr);
          }
        }
      } else {
        showToast('Nenhuma questão válida encontrada.', 'warning');
      }
    } catch (err) {
      console.error('FATAL ERROR IN handleSimuladoAnalysis:', err);
      showToast('Erro fatal ao salvar simulado. Verifique os logs.', 'error');
    }
  }, [setData, showToast, manualDate, isAdmin, activeId, scoring]);

  /* ── Configuração das tabs ── */
  const [drillErrors, setDrillErrors] = useState(null);
  const [prevFocusDrill, setPrevFocusDrill] = useState(null);
  const incomingFocusDrill = location?.state?.focusDrill || null;

  if (incomingFocusDrill && incomingFocusDrill !== prevFocusDrill) {
    setPrevFocusDrill(incomingFocusDrill);
    if (incomingFocusDrill.subject || incomingFocusDrill.topic) {
      setDrillErrors({
        id: location?.key || `${incomingFocusDrill.subject || ''}-${incomingFocusDrill.topic || ''}`,
        items: [{
          categoryId: incomingFocusDrill.categoryId ?? null,
          subject: incomingFocusDrill.subject || 'Geral',
          topic: incomingFocusDrill.topic || 'Geral',
        }]
      });
      setSubMode('ia');
      setMode('ai-generator');
    }
  }

  // Limpa location.state no histórico do navegador após consumir focusDrill
  useEffect(() => {
    if (!incomingFocusDrill) return;
    try {
      window.history.replaceState({}, document.title);
    } catch { /* ignore */ }
  }, [incomingFocusDrill]);

  const handleAddManualError = useCallback((errPayload) => {
    if (!errPayload || !errPayload.statement) return;
    const nowIso = new Date().toISOString();
    const todayKey = getDateKey(normalizeDate(new Date()));
    setData((contest) => {
      if (!contest) return contest;
      const rows = Array.isArray(contest.simuladoRows) ? [...contest.simuladoRows] : Object.values(contest.simuladoRows || {});
      const matchedCat = categoriesArray.find((c) =>
        c && ((errPayload.categoryId && String(c.id) === String(errPayload.categoryId)) || isSubjectMatch(errPayload.subject, c.name))
      );
      rows.push({
        id: generateId('errrow'),
        batchId: generateId('errbatch'),
        categoryId: matchedCat?.id ?? errPayload.categoryId ?? null,
        subject: matchedCat?.name || errPayload.subject || 'Geral',
        topic: errPayload.topic || 'Geral',
        date: todayKey,
        createdAt: nowIso,
        lastUpdated: nowIso,
        correct: 0,
        total: 1,
        score: 0,
        scorePct: 0,
        isPercentage: true,
        scoreUnit: 'pct',
        validated: true,
        source: 'manual-error-notebook',
        questionTelemetry: [{
          id: generateId('qerr'),
          correct: false,
          wasAnswered: true,
          confidence: errPayload.confidence || 'certeza',
          errorType: errPayload.errorType || 'teoria',
          statement: errPayload.statement,
          explanation: errPayload.explanation || '',
          correctAnswer: errPayload.correctAnswer || '',
          timeSec: 0,
        }],
      });
      const realRows = rows.filter(r => !isErrorNotebookOnlyRow(r)).slice(-300);
      const errRows = rows.filter(r => isErrorNotebookOnlyRow(r)).slice(-200);
      return { ...contest, simuladoRows: [...realRows, ...errRows], lastUpdated: nowIso };
    });
    try {
      const st = useAppStore.getState().appState;
      const cid = st?.activeId || 'default';
      if (st?.contests?.[cid]) {
        syncAdaptiveFeatureFlags(st.contests[cid], cid, { respectOverrides: true, isAdmin });
      }
    } catch {
      // non-blocking adaptive flag sync
    }
    showToast('Erro registrado no Caderno de Erros!', 'success');
  }, [setData, categoriesArray, showToast, isAdmin]);

  const handleSendNotebookErrorsToFlashcards = useCallback((cardsBySubject, normFn) => {
    const nowIso = new Date().toISOString();
    let totalCreated = 0;
    let totalSkipped = 0;
    setData((contest) => {
      if (!contest) return contest;
      const decks = Array.isArray(contest.flashcardDecks)
        ? [...contest.flashcardDecks]
        : Object.values(contest.flashcardDecks || {}).filter(Boolean);
      Object.entries(cardsBySubject || {}).forEach(([subj, cards]) => {
        if (!Array.isArray(cards) || !cards.length) return;
        const matchedCat = categoriesArray.find((c) => c && isSubjectMatch(subj, c.name));
        const deckName = `Erros IA — ${matchedCat?.name || subj}`;
        const idx = decks.findIndex((d) => d && normFn(d.name) === normFn(deckName));
        if (idx === -1) {
          totalCreated += cards.length;
          decks.push({
            id: generateId('deck'),
            name: deckName,
            subject: matchedCat?.name || subj,
            ...(matchedCat?.id ? { categoryId: matchedCat.id } : {}),
            cards,
            createdAt: nowIso,
            lastUpdated: nowIso,
            stats: { totalReviews: 0, mastered: 0 },
          });
        } else {
          const existingCards = Array.isArray(decks[idx].cards) ? decks[idx].cards : [];
          const seenUids = new Set(existingCards.map((c) => c?.sourceErrorUid).filter(Boolean));
          const seenFronts = new Set(existingCards.map((c) => normFn(c?.front || '')).filter(Boolean));
          const dedupedNew = [];
          cards.forEach((c) => {
            const uidMatch = c?.sourceErrorUid && seenUids.has(c.sourceErrorUid);
            const frontNorm = normFn(c?.front || '');
            const frontMatch = frontNorm && seenFronts.has(frontNorm);
            if (uidMatch || frontMatch) {
              totalSkipped += 1;
              return;
            }
            if (c?.sourceErrorUid) seenUids.add(c.sourceErrorUid);
            if (frontNorm) seenFronts.add(frontNorm);
            dedupedNew.push(c);
          });
          totalCreated += dedupedNew.length;
          decks[idx] = {
            ...decks[idx],
            ...(matchedCat?.id && !decks[idx].categoryId ? { categoryId: matchedCat.id } : {}),
            cards: [...existingCards, ...dedupedNew],
            lastUpdated: nowIso,
          };
        }
      });
      return { ...contest, flashcardDecks: decks, lastUpdated: nowIso };
    });
    if (totalCreated > 0) {
      showToast(
        `${totalCreated} flashcard(s) FSRS criado(s)${totalSkipped > 0 ? ` (${totalSkipped} duplicado(s) ignorado(s))` : ''}!`,
        'success'
      );
    } else if (totalSkipped > 0) {
      showToast('Todos esses erros já estão nos seus Flashcards FSRS!', 'info');
    }
  }, [setData, categoriesArray, showToast]);

  const handleStartErrorDrill = useCallback((filteredErrors) => {
    if (!Array.isArray(filteredErrors) || filteredErrors.length === 0) return;
    setDrillErrors({ id: Date.now(), items: filteredErrors.slice(0, 10) });
    setSubMode('ia');
    setMode('ai-generator');
  }, []);

  const tabs = [
    { id: 'ai-generator', label: 'Gerar Simulado', icon: Brain },
    { id: 'analyzer', label: 'Último Simulado', icon: ListChecks },
    { id: 'errors', label: 'Caderno de Erros', icon: AlertTriangle },
    { id: 'history', label: 'Histórico', icon: HistoryIcon },
  ];

  // Guarda de segurança
  if (!categoriesArray.length) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[400px] gap-4 p-8 text-center bg-slate-900/50 rounded-2xl border border-white/5 mx-4 mt-8">
        <Brain className="w-16 h-16 text-slate-600 mb-4" />
        <h2 className="text-xl font-black text-white">Nenhuma matéria encontrada</h2>
        <p className="text-sm text-slate-400 max-w-md mx-auto leading-relaxed">
          Você ainda não cadastrou matérias no seu concurso ativo. Para gerar ou analisar simulados, adicione matérias no seu plano de estudos.
        </p>
      </div>
    );
  }


  return (
    <PageErrorBoundary pageName="Simulados">
      {/* ── Header + Tabs ── */}
      <div className="mb-8">
        <div className="flex items-center gap-3 mb-5">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-indigo-500/20 to-purple-500/20 flex items-center justify-center border border-indigo-500/30">
            <Brain size={22} className="text-indigo-400" />
          </div>
          <div>
            <h1 className="text-2xl font-black text-white tracking-tight">Simulados</h1>
            <p className="text-xs text-slate-400 mt-0.5">Gere, analise e acompanhe seus simulados IA e manuais</p>
          </div>
        </div>

        {/* Tabs premium */}
        <div className="flex flex-wrap items-center bg-white/5 border border-white/10 rounded-2xl p-1.5 w-fit gap-1">
          {tabs.map(tab => {
            const Icon = tab.icon;
            const isActive = mode === tab.id;
            return (
              <button
                key={tab.id}
                ref={tab.id === 'ai-generator' ? firstMenuButton : undefined}
                onClick={() => setMode(tab.id)}
                className={`flex items-center gap-2 px-5 py-2.5 text-sm font-black rounded-xl transition-all duration-200 ${isActive
                  ? 'bg-gradient-to-r from-indigo-600 to-purple-600 text-white shadow-lg shadow-indigo-500/25'
                  : 'text-slate-400 hover:text-white hover:bg-white/5'
                  }`}
              >
                <Icon size={16} className={isActive ? '' : 'opacity-70'} />
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* ── Conteúdo por modo ── */}
      {mode === 'analyzer' ? (
        <div className="animate-fade-in">
          {/* Header do último simulado */}
          {lastSimuladoData.rows.length > 0 && (
            <div className="glass p-5 rounded-2xl mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-500/15 flex items-center justify-center border border-indigo-500/25">
                  <Target size={18} className="text-indigo-400" />
                </div>
                <div>
                  <h2 className="text-sm font-black text-white">Último Simulado Realizado</h2>
                  <p className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-1.5">
                    <Clock size={11} /> {lastSimuladoData.timestamp}
                  </p>
                </div>
              </div>
              <SourceBadge source={lastSimuladoData.source} />
            </div>
          )}

          <SimuladoAnalysis
            rows={lastSimuladoData.rows}
            scoring={scoring}
            categories={categoriesArray}
            viewMode="report"
          />
        </div>
      ) : mode === 'ai-generator' ? (
        <div className="flex flex-col h-full animate-fade-in">
          {/* Sub-tabs IA / Manual */}
          <div className="w-full flex justify-center mb-6">
            <div className="flex gap-3 bg-slate-800/50 p-1.5 rounded-2xl w-fit border border-slate-700/50 shadow-inner">
              <button
                onClick={() => setSubMode('ia')}
                className={`flex items-center gap-2 px-6 py-2.5 rounded-xl font-black text-sm transition-all duration-300 ${subMode === 'ia'
                  ? 'bg-gradient-to-r from-blue-600 to-blue-500 text-white shadow-lg shadow-blue-500/30'
                  : 'text-slate-400 hover:text-white hover:bg-white/5'
                  }`}
              >
                <Brain size={16} className={subMode === 'ia' ? '' : 'opacity-70'} />
                Simulado IA
              </button>
              <button
                onClick={() => setSubMode('manual')}
                className={`flex items-center gap-2 px-6 py-2.5 rounded-xl font-black text-sm transition-all duration-300 ${subMode === 'manual'
                  ? 'bg-gradient-to-r from-blue-600 to-blue-500 text-white shadow-lg shadow-blue-500/30'
                  : 'text-slate-400 hover:text-white hover:bg-white/5'
                  }`}
              >
                <ListChecks size={16} className={subMode === 'manual' ? '' : 'opacity-70'} />
                Simulado Manual
              </button>
            </div>
          </div>

          {subMode === 'ia' ? (
            <AIGeneratedSimulado
              onMenu={() => {
                setMode('menu');
                firstMenuButton.current?.focus();
              }}
              drillRequest={drillErrors}
              onDrillConsumed={() => setDrillErrors(null)}
            />
          ) : (
            <div className="space-y-4">
              <div className="glass p-3.5 rounded-2xl border border-white/10 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-xs text-slate-300">
                  <CalendarDays size={15} className="text-blue-400" />
                  <span className="font-bold">Data de Referência do Simulado Manual:</span>
                  <span className="text-slate-400 hidden sm:inline">
                    (escolha uma data passada para lançar simulados retroativos)
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="date"
                    aria-label="Data do simulado manual"
                    value={manualDate || todayDefaultKey}
                    max={todayDefaultKey}
                    onChange={(e) => setManualDate(e.target.value < todayDefaultKey ? e.target.value : '')}
                    className="rounded-xl bg-slate-900 border border-white/15 px-3 py-1.5 text-xs font-mono font-bold text-white focus:border-blue-400 focus:outline-none"
                  />
                  {manualDate && manualDate !== todayDefaultKey && (
                    <button
                      type="button"
                      onClick={() => setManualDate('')}
                      className="px-2.5 py-1.5 rounded-xl bg-blue-500/15 hover:bg-blue-500/25 border border-blue-400/30 text-blue-200 text-[11px] font-bold transition-colors"
                    >
                      Hoje
                    </button>
                  )}
                </div>
              </div>
              <SimuladoAnalysis
                key={activeId}
                rows={displayRows}
                scoring={scoring}
                onAnalysisComplete={handleSimuladoAnalysis}
                categories={categoriesArray}
                viewMode="form"
              />
            </div>
          )}
        </div>
      ) : mode === 'errors' ? (
        <ErrorNotebook
          simuladoRows={simuladoRowsArray}
          categories={categoriesArray}
          onSendToFlashcards={handleSendNotebookErrorsToFlashcards}
          onStartErrorDrill={handleStartErrorDrill}
          onAddManualError={handleAddManualError}
        />
      ) : mode === 'history' ? (
        /* ── MODO HISTÓRICO ── */
        <div className="space-y-6 animate-fade-in">
          <DailySummaryCards simuladoRows={simuladoRowsArray} contest={scoring} todayKey={todayDefaultKey} />
          <StudyHistory
            studySessions={studySessionsArray}
            categories={categoriesArray}
            simuladoRows={simuladoRowsArray}
            onDeleteSession={deleteSession}
            onDeleteSimulado={deleteSimulado}
            mode="performance"
          />
        </div>
      ) : null}
    </PageErrorBoundary>
  );
}

