import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
} from 'recharts';
import { Sliders, RotateCcw, ShieldAlert, TrendingUp, Globe } from 'lucide-react';
import { ChartFrame } from '../ChartFrame';
import { BenchmarkStrip } from '../../ui/BenchmarkStrip';
import { runTornadoSensitivity } from '../../../engine/monteCarlo';
import { computeEfficientAllocation } from '../../../engine/adaptive/allocationOptimizer';
import { sanitizeWeightUnit } from '../../../utils/weightedSubjectScore';
import { getSafeScore, formatValue, extractTopicsTotals, resolveCategoryScoreDomain, isPhantomZeroTimeAttempt } from '../../../utils/scoreHelper';
import { toDateMs, getDateKey } from '../../../utils/dateHelper';

const safeArr = (v) => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : [])).filter(Boolean);

function TornadoTooltip({ active, payload, deltaPct }) {
  if (!active || !payload || !payload.length) return null;
  const item = payload[0]?.payload;
  if (!item) return null;
  return (
    <div className="bg-slate-950/95 border border-white/15 rounded-2xl p-3.5 shadow-2xl text-xs min-w-[215px]">
      <p className="font-black text-white border-b border-white/10 pb-1.5 mb-2">{item.name}</p>
      <div className="space-y-1 font-mono">
        <div className="flex justify-between gap-4">
          <span className="text-emerald-400">Se subir +{deltaPct}%:</span>
          <span className="font-bold text-white">{item.probUp}% ({item.upside >= 0 ? '+' : ''}{item.upside}pp)</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="text-rose-400">Se cair -{deltaPct}%:</span>
          <span className="font-bold text-white">{item.probDown}% ({item.downside >= 0 ? '+' : ''}{item.downside}pp)</span>
        </div>
        <div className="flex justify-between gap-4 pt-1 border-t border-white/10 text-slate-400">
          <span>Impacto total (swing):</span>
          <span className="text-indigo-300 font-black">{item.swing}pp</span>
        </div>
      </div>
    </div>
  );
}

export const TornadoWhatIfChart = React.memo(function TornadoWhatIfChart({
  categories = [],
  mcWeights = null,
  studyLogs = [],
  simuladoRows = [],
  targetScore = 80,
  minScore = 0,
  maxScore = 100,
  unit = '%',
  historicalCutoffs = [],
  examGroupCutoffs = null,
  onSaveGroupCutoffs = null,
  showOnlyFocus = false,
  focusCategory = null,
  timeWindow = 'all',
}) {
  const [deltaPct, setDeltaPct] = useState(10);
  const [scoreChanges, setScoreChanges] = useState({});
  const [hours, setHours] = useState({});
  const [simulateHours, setSimulateHours] = useState(false);
  const [showAllSliders, setShowAllSliders] = useState(false);
  const [savedCutoffs, setSavedCutoffs] = useState(false);
  const savedCutoffsTimerRef = useRef(null);
  const cutoffsPropKey = JSON.stringify({
    basicos: examGroupCutoffs?.basicos ?? '',
    especificos: examGroupCutoffs?.especificos ?? '',
    discursiva: examGroupCutoffs?.discursiva ?? '',
  });
  const categoriesPropKey = safeArr(categories).map((c) => c?.id ?? c?.name ?? '').join('|');
  const [prevCutoffsKey, setPrevCutoffsKey] = useState(cutoffsPropKey);
  const [prevCategoriesKey, setPrevCategoriesKey] = useState(categoriesPropKey);
  const [lastSavedCutoffsKey, setLastSavedCutoffsKey] = useState(null);
  const [draftGroupCutoffs, setDraftGroupCutoffs] = useState(() => ({
    basicos: examGroupCutoffs?.basicos ?? '',
    especificos: examGroupCutoffs?.especificos ?? '',
    discursiva: examGroupCutoffs?.discursiva ?? '',
  }));

  if (cutoffsPropKey !== prevCutoffsKey) {
    setPrevCutoffsKey(cutoffsPropKey);
    setDraftGroupCutoffs({
      basicos: examGroupCutoffs?.basicos ?? '',
      especificos: examGroupCutoffs?.especificos ?? '',
      discursiva: examGroupCutoffs?.discursiva ?? '',
    });
    if (lastSavedCutoffsKey === cutoffsPropKey) {
      setLastSavedCutoffsKey(null);
    } else {
      setSavedCutoffs(false);
    }
  }

  if (categoriesPropKey !== prevCategoriesKey) {
    setPrevCategoriesKey(categoriesPropKey);
    setScoreChanges({});
    setHours({});
    setSimulateHours(false);
  }

  useEffect(() => () => {
    if (savedCutoffsTimerRef.current) clearTimeout(savedCutoffsTimerRef.current);
  }, []);

  const effectiveGroupCutoffs = useMemo(() => {
    const merged = {};
    ['basicos', 'especificos', 'discursiva'].forEach((grp) => {
      const raw = draftGroupCutoffs[grp];
      if (raw !== '' && raw !== null && raw !== undefined && Number.isFinite(Number(raw)) && Number(raw) > minScore) {
        merged[grp] = Number(raw);
      }
    });
    return merged;
  }, [draftGroupCutoffs, minScore]);

  const subjects = useMemo(() => {
    const isStrictNum = (v) =>
      v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));
    const gRange = Math.max(1e-6, maxScore - minScore);
    const todayKey = getDateKey(new Date());
    return safeArr(categories)
      .map((cat) => {
        const { maxScore: cMax, minScore: cMin } = resolveCategoryScoreDomain(cat, maxScore, minScore);
        const cRange = Math.max(1e-6, cMax - cMin);
        const hist = safeArr(cat?.simuladoStats?.history)
          .filter((h) => {
            if (!h || h.valid === false || h.validated === false || h.source === 'manual-error-notebook') return false;
            const dk = getDateKey(h.date || h.createdAt);
            if (todayKey && dk && dk > todayKey) return false;
            return true;
          })
          .map((h, idx) => {
            let sc = getSafeScore(h, cMax, cMin);
            if (!Number.isFinite(sc) && h.topics != null) {
              const tf = extractTopicsTotals(h, cMax, cMin);
              if (tf.total > 0) sc = cMin + (tf.correct / tf.total) * cRange;
              else if (tf.hasTopicsScore && Number.isFinite(tf.score)) sc = tf.score;
            }
            return {
              score: isPhantomZeroTimeAttempt(h, sc) ? null : sc,
              ms: toDateMs(h.date || h.createdAt),
              idx,
            };
          })
          .filter((entry) => Number.isFinite(entry.score))
          .sort((a, b) => {
            const ta = Number.isFinite(a.ms) ? a.ms : a.idx;
            const tb = Number.isFinite(b.ms) ? b.ms : b.idx;
            return ta - tb;
          })
          .map((entry) => entry.score);
        if (!hist.length) return null;
        const recentHist = hist.slice(-6);
        const mean = recentHist.reduce((a, b) => a + b, 0) / recentHist.length;
        // SD calculado sobre a MESMA janela de mean para não inflar volatilidade em alunos em evolução
        const sd = recentHist.length >= 2
          ? Math.max(cRange * 0.03, Math.sqrt(recentHist.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / (recentHist.length - 1)))
          : cRange * 0.1;
        const hasCutoff = isStrictNum(cat.minCutoff) && Number(cat.minCutoff) > cMin;
        const rawWeight = (cat.id != null && mcWeights && Object.prototype.hasOwnProperty.call(mcWeights, cat.id))
          ? mcWeights[cat.id]
          : (mcWeights?.[cat.name] ?? cat.weight);
        const resolvedWeight = sanitizeWeightUnit(rawWeight, 10);
        if (resolvedWeight <= 0) return null;
        const subjUnit = (typeof cat.unit === 'string' && cat.unit.trim())
          ? cat.unit.trim()
          : (cMin === 0 && cMax === 100 ? '%' : (unit === '%' ? 'pts' : unit));
        return {
          id: cat.id ?? cat.name,
          name: cat.name,
          weight: resolvedWeight,
          mean,
          sd,
          minScore: cMin,
          maxScore: cMax,
          minCutoff: hasCutoff ? Number(cat.minCutoff) : null,
          examGroup: cat.examGroup || null,
          unit: subjUnit,
        };
      })
      .filter(Boolean)
      .filter((s) => Number.isFinite(s.mean) && gRange > 0);
  }, [categories, mcWeights, minScore, maxScore, unit]);

  const hourModels = useMemo(() => {
    const models = new Map();
    if (!safeArr(studyLogs).length || !subjects.length) return models;
    const enabledWeights = new Map(subjects.map(s => [String(s.id), s.weight]));
    const weightedCats = safeArr(categories)
      .map(c => ({ ...c, weight: enabledWeights.get(String(c.id ?? c.name)) ?? 0 }));
    const allocation = computeEfficientAllocation(weightedCats, studyLogs, { minScore, maxScore, targetScore });
    for (const s of allocation.subjects) {
      if (s.observedReturn?.evidence > 0 && s.observedReturn.pointsPerHour > 0) models.set(String(s.id), s);
    }
    return models;
  }, [categories, subjects, studyLogs, minScore, maxScore, targetScore]);
  const hourMode = simulateHours && hourModels.size > 0;
  const overrides = useMemo(() => {
    if (!hourMode) return scoreChanges;
    const changes = {};
    for (const [id, model] of hourModels) {
      const extraHours = hours[id] ?? 0;
      // Incremental change relative to an already funded week of study.
      changes[id] = model.headroomPct * Math.exp(-model.k * model.currentHours) * -Math.expm1(-model.k * extraHours);
    }
    return changes;
  }, [hourMode, scoreChanges, hours, hourModels]);
  const hasOverrides = Object.values(overrides).some((v) => Number(v) !== 0);

  const cleanSimuladoRows = useMemo(
    () => safeArr(simuladoRows).filter((r) => r && r.valid !== false && r.validated !== false && r.source !== 'manual-error-notebook'),
    [simuladoRows]
  );

  // Baseline estável (sem overrides) para manter a ordem dos sliders fixa e exibir o ganho Δpp ao simular
  const baselineResult = useMemo(() => {
    if (!subjects.length) return null;
    return runTornadoSensitivity({
      subjects,
      targetScore,
      minScore,
      maxScore,
      historicalCutoffs,
      examGroupCutoffs: effectiveGroupCutoffs,
      simuladoRows: cleanSimuladoRows,
      deltaPct,
      simulations: 1200,
      overrides: {},
    });
  }, [subjects, targetScore, minScore, maxScore, historicalCutoffs, effectiveGroupCutoffs, cleanSimuladoRows, deltaPct]);

  const result = useMemo(() => {
    if (!subjects.length) return null;
    if (!hasOverrides) return baselineResult;
    return runTornadoSensitivity({
      subjects,
      targetScore,
      minScore,
      maxScore,
      historicalCutoffs,
      examGroupCutoffs: effectiveGroupCutoffs,
      simuladoRows: cleanSimuladoRows,
      deltaPct,
      simulations: 1200,
      overrides,
      skipSensitivityItems: Boolean(baselineResult?.items?.length),
      baselineItems: baselineResult?.items || null,
    });
  }, [subjects, hasOverrides, baselineResult, targetScore, minScore, maxScore, historicalCutoffs, effectiveGroupCutoffs, cleanSimuladoRows, deltaPct, overrides]);

  const sliderItems = useMemo(() => {
    const baseList = baselineResult?.items || result?.items || [];
    if (showAllSliders) return baseList;
    const topSix = baseList.slice(0, 6);
    const topIds = new Set(topSix.map((item) => item.id));
    const extraModified = baseList.filter(item => !topIds.has(item.id) &&
      (Number(overrides[item.id] || 0) !== 0 || (hourMode && hourModels.has(String(item.id)))));
    return [...topSix, ...extraModified];
  }, [baselineResult, result, showAllSliders, overrides, hourMode, hourModels]);

  const handleSaveCutoffsClick = () => {
    if (typeof onSaveGroupCutoffs === 'function') {
      const nextCutoffs = effectiveGroupCutoffs || {};
      const syncedDraft = {
        basicos: nextCutoffs?.basicos ?? '',
        especificos: nextCutoffs?.especificos ?? '',
        discursiva: nextCutoffs?.discursiva ?? '',
      };
      setDraftGroupCutoffs(syncedDraft);
      const nextKey = JSON.stringify(syncedDraft);
      setLastSavedCutoffsKey(nextKey);
      onSaveGroupCutoffs(nextCutoffs);
      setSavedCutoffs(true);
      if (savedCutoffsTimerRef.current) clearTimeout(savedCutoffsTimerRef.current);
      savedCutoffsTimerRef.current = setTimeout(() => {
        savedCutoffsTimerRef.current = null;
        setSavedCutoffs(false);
      }, 2000);
    }
  };

  if (!result || !result.items.length) {
    return (
      <div className="min-h-[280px] flex flex-col items-center justify-center gap-3 rounded-2xl border border-white/[0.08] bg-slate-950/55 p-8 text-center">
        <TrendingUp size={34} className="text-indigo-400/60" />
        <p className="text-sm font-bold text-slate-300">Sem simulados suficientes para o Tornado & Simulador &quot;E Se?&quot;</p>
        <p className="text-xs text-slate-400">Cadastre simulados em pelo menos 1 disciplina para simular sensibilidade e causas de eliminação.</p>
      </div>
    );
  }

  const risk = result.baseRisk || { passedAllPct: result.baseProbability, failedGlobalOnlyPct: 0, failedMinCutoffOnlyPct: 0, failedBothPct: 0, subjectEliminationRates: [] };
  const riskSum = Math.max(
    1e-6,
    (Number(risk.passedAllPct) || 0) +
    (Number(risk.failedGlobalOnlyPct) || 0) +
    (Number(risk.failedMinCutoffOnlyPct) || 0) +
    (Number(risk.failedBothPct) || 0)
  );
  const toRiskWidth = (pct) => `${((Number(pct) || 0) / riskSum) * 100}%`;
  const unitSuffix = unit === '%' ? '%' : ` ${unit}`;
  const subjectUnitMap = new Map(subjects.map((s) => [String(s.id), s.unit === '%' ? '%' : ` ${s.unit}`]));
  const probDeltaVsBase = hasOverrides && baselineResult
    ? Number((result.baseProbability - baselineResult.baseProbability).toFixed(1))
    : 0;
  const safeProbTarget = 80;
  const probGap = Number((result.baseProbability - safeProbTarget).toFixed(1));
  const scoreDiff = Number((result.baseMean - targetScore).toFixed(1));
  const scoreGapUnit = unit === '%' ? 'pp' : ` ${unit}`;

  return (
    <div className="w-full space-y-5">
      {(showOnlyFocus || (timeWindow && timeWindow !== 'all')) && (
        <div className="flex items-center gap-2 rounded-xl border border-indigo-400/25 bg-indigo-500/10 px-3 py-2 text-[11px] text-indigo-200">
          <Globe size={13} className="shrink-0 text-indigo-300" />
          <span>
            Simulação sempre considera o concurso completo ({subjects.length} disciplinas) usando os últimos 6 simulados de cada matéria{showOnlyFocus && focusCategory ? ` · Foco atual: ${focusCategory.name}` : ''}.
          </span>
        </div>
      )}
      <BenchmarkStrip
        currentLabel={hasOverrides ? 'Chance simulada' : 'Chance de aprovação'}
        currentValue={`${result.baseProbability}%`}
        targetLabel="Zona segura"
        targetValue={`≥ ${safeProbTarget}%`}
        gapLabel={probGap === 0 ? 'Na zona segura ✓' : probGap > 0 ? `+${probGap}pp acima` : `Faltam ${Math.abs(probGap)}pp`}
        status={probGap >= 0 ? 'success' : result.baseProbability >= 55 ? 'warning' : 'danger'}
        progressPct={(result.baseProbability / safeProbTarget) * 100}
        extra={`Nota ${formatValue(result.baseMean)}${unitSuffix} vs Meta ${formatValue(targetScore)}${unitSuffix} (${scoreDiff >= 0 ? '+' : ''}${formatValue(scoreDiff)}${scoreGapUnit})`}
        compact
      />
      {/* Decomposição do Risco de Eliminação (Monte Carlo Multi-Restrição) */}
      <div className="rounded-2xl border border-white/[0.08] bg-slate-950/55 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldAlert size={16} className="text-amber-400" />
            <h4 className="text-xs font-black uppercase tracking-widest text-white">
              Decomposição do Risco de Eliminação
            </h4>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums">
            <span className="text-slate-400">
              Nota projetada: <strong className="text-white">{result.baseMean}{unitSuffix}</strong>
            </span>
            <span className="text-emerald-300 font-black">
              Aprovação: {result.baseProbability}%
              {hasOverrides && baselineResult && (
                <span className={`ml-1.5 text-[11px] ${probDeltaVsBase >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                  (Base {baselineResult.baseProbability}% · {probDeltaVsBase >= 0 ? '+' : ''}{probDeltaVsBase}pp)
                </span>
              )}
            </span>
          </div>
        </div>

        {/* Barra empilhada de destino das simulações */}
        <div className="h-5 rounded-xl overflow-hidden flex bg-slate-900 border border-white/[0.08] text-[10px] font-black tabular-nums">
          {risk.passedAllPct > 0 && (
            <div style={{ width: toRiskWidth(risk.passedAllPct) }} className="bg-emerald-500/80 text-emerald-950 flex items-center justify-center truncate px-1" title={`Aprovado: ${risk.passedAllPct}%`}>
              {risk.passedAllPct >= 10 ? `${risk.passedAllPct}%` : ''}
            </div>
          )}
          {risk.failedGlobalOnlyPct > 0 && (
            <div style={{ width: toRiskWidth(risk.failedGlobalOnlyPct) }} className="bg-amber-500/80 text-amber-950 flex items-center justify-center truncate px-1" title={`Reprovado só pela nota global: ${risk.failedGlobalOnlyPct}%`}>
              {risk.failedGlobalOnlyPct >= 10 ? `${risk.failedGlobalOnlyPct}%` : ''}
            </div>
          )}
          {risk.failedMinCutoffOnlyPct > 0 && (
            <div style={{ width: toRiskWidth(risk.failedMinCutoffOnlyPct) }} className="bg-rose-500/85 text-white flex items-center justify-center truncate px-1" title={`Eliminado só pelo minCutoff/bloco: ${risk.failedMinCutoffOnlyPct}%`}>
              {risk.failedMinCutoffOnlyPct >= 10 ? `${risk.failedMinCutoffOnlyPct}%` : ''}
            </div>
          )}
          {risk.failedBothPct > 0 && (
            <div style={{ width: toRiskWidth(risk.failedBothPct) }} className="bg-rose-900/90 text-rose-200 flex items-center justify-center truncate px-1" title={`Abaixo global + mínimo: ${risk.failedBothPct}%`}>
              {risk.failedBothPct >= 10 ? `${risk.failedBothPct}%` : ''}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-4 text-[10px] text-slate-400">
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-500/80" />Aprovado ({risk.passedAllPct}%)</span>
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-amber-500/80" />Corte Global ({risk.failedGlobalOnlyPct}%)</span>
          <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-rose-500/85" />Eliminado por Mínimo ({risk.failedMinCutoffOnlyPct}%)</span>
          {risk.failedBothPct > 0 && (
            <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-rose-900" />Ambos ({risk.failedBothPct}%)</span>
          )}
        </div>

        {risk.subjectEliminationRates?.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {risk.subjectEliminationRates.slice(0, 4).map((item) => {
              const itemSuffix = subjectUnitMap.get(String(item.id)) ?? unitSuffix;
              return (
                <span key={item.id} className="text-[10px] font-mono px-2.5 py-1 rounded-lg bg-rose-500/10 border border-rose-500/25 text-rose-200">
                  {item.name}: <strong>{item.eliminationPct}%</strong> abaixo do corte ({item.minCutoff}{itemSuffix})
                </span>
              );
            })}
          </div>
        )}

        {risk.groupEliminationRates?.length > 0 && (
          <div className="flex flex-wrap gap-2 pt-1">
            {risk.groupEliminationRates.map((g) => (
              <span key={g.group} className="text-[10px] font-mono px-2.5 py-1 rounded-lg bg-amber-500/10 border border-amber-500/25 text-amber-200">
                Bloco {g.group}: <strong>{g.eliminationPct}%</strong> abaixo do corte ({g.minCutoff}{unitSuffix})
              </span>
            ))}
          </div>
        )}

        {/* Editor rápido de cortes mínimos por bloco (Conhecimentos Básicos / Específicos / Discursiva) */}
        <div className="pt-2 border-t border-white/5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Cortes mínimos por bloco (edital):
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {[
              { id: 'basicos', label: 'Básicos' },
              { id: 'especificos', label: 'Específicos' },
              { id: 'discursiva', label: 'Discursiva' },
            ].map((grp) => (
              <label key={grp.id} className="inline-flex items-center gap-1.5 bg-slate-900/70 border border-white/10 rounded-lg px-2 py-1 text-[10px] text-slate-300">
                <span>{grp.label} ≥</span>
                <input
                  type="number"
                  min={minScore}
                  max={maxScore}
                  step={1}
                  placeholder="—"
                  value={draftGroupCutoffs[grp.id]}
                  onChange={(e) => setDraftGroupCutoffs((prev) => ({ ...prev, [grp.id]: e.target.value }))}
                  className="w-12 bg-transparent text-right font-mono font-bold text-white outline-none"
                />
              </label>
            ))}
            {typeof onSaveGroupCutoffs === 'function' && (
              <button
                type="button"
                onClick={handleSaveCutoffsClick}
                className="px-2.5 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/40 text-indigo-200 text-[10px] font-bold transition-colors"
              >
                {savedCutoffs ? 'Cortes salvos!' : 'Salvar cortes'}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Diagrama de Tornado */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-xs font-bold text-slate-300">
              Sensibilidade (Tornado): impacto na aprovação variando cada matéria em ±{deltaPct}%
            </p>
            <div className="flex items-center gap-2.5 text-[10px] text-slate-400">
              <span className="inline-flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-rose-500/80" />Se cair −{deltaPct}%</span>
              <span className="inline-flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-500/85" />Se subir +{deltaPct}%</span>
            </div>
          </div>
          <div className="flex items-center gap-1 bg-slate-950/80 border border-white/[0.08] p-1 rounded-xl text-[11px] font-bold shadow-inner">
            {[5, 10, 15].map((pct) => (
              <button
                key={pct}
                type="button"
                onClick={() => setDeltaPct(pct)}
                aria-pressed={deltaPct === pct}
                className={`px-2.5 py-1 rounded-lg border transition-colors ${deltaPct === pct ? 'bg-indigo-500/25 text-indigo-100 border-indigo-400/45' : 'text-slate-400 hover:text-white border-transparent'}`}
              >
                ±{pct}%
              </button>
            ))}
          </div>
        </div>

        <ChartFrame minHeight={Math.max(220, Math.min(380, result.items.length * 42))} label="Calculando Tornado de Sensibilidade">
          <div style={{ height: Math.max(220, Math.min(380, result.items.length * 42)) }} className="w-full" role="img" aria-label="Diagrama de Tornado de sensibilidade da aprovação">
            <ResponsiveContainer width="100%" height="100%" minHeight={200} minWidth={1}>
              <BarChart data={result.items.slice(0, 10)} layout="vertical" stackOffset="sign" margin={{ top: 8, right: 24, left: 16, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" horizontal={false} />
                <XAxis type="number" stroke="#64748b" fontSize={10} tickFormatter={(v) => `${v > 0 ? '+' : ''}${v}pp`} />
                <YAxis type="category" dataKey="name" width={125} stroke="#94a3b8" fontSize={10} tickFormatter={(v) => (String(v).length > 18 ? `${String(v).slice(0, 17)}…` : v)} />
                <Tooltip content={<TornadoTooltip deltaPct={deltaPct} />} cursor={{ fill: 'rgba(255,255,255,0.04)' }} />
                <ReferenceLine x={0} stroke="#cbd5e1" strokeWidth={1.5} />
                <Bar dataKey="downside" name={`Queda -${deltaPct}%`} fill="#f43f5e" fillOpacity={0.8} stackId="tornado" radius={[4, 0, 0, 4]} barSize={18} />
                <Bar dataKey="upside" name={`Ganho +${deltaPct}%`} fill="#10b981" fillOpacity={0.85} stackId="tornado" radius={[0, 4, 4, 0]} barSize={18} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </ChartFrame>
      </div>

      {/* Sliders interativos "E Se?" */}
      <div className="rounded-2xl border border-indigo-500/25 bg-slate-950/55 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-black uppercase tracking-widest text-indigo-300">
            <Sliders size={14} />
            Simulador &quot;E Se?&quot; em Tempo Real
          </div>
          <div className="flex items-center gap-3">
            {(baselineResult?.items?.length || 0) > 6 && (
              <button
                type="button"
                onClick={() => setShowAllSliders((prev) => !prev)}
                className="text-[11px] font-bold text-indigo-300 hover:text-indigo-200 transition-colors"
              >
                {showAllSliders ? 'Mostrar top 6' : `Mostrar todas (${baselineResult.items.length})`}
              </button>
            )}
            {hasOverrides && (
              <button
                type="button"
                onClick={() => { setScoreChanges({}); setHours({}); }}
                className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-400 hover:text-white transition-colors"
              >
                <RotateCcw size={12} /> Resetar cenários
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-2 items-center text-xs">
          <button type="button" aria-pressed={!hourMode} onClick={() => setSimulateHours(false)}
            className="rounded-lg px-3 py-2 bg-slate-800 aria-pressed:bg-indigo-600">Alterar nota</button>
          <button type="button" aria-pressed={hourMode} disabled={!hourModels.size} onClick={() => setSimulateHours(true)}
            className="rounded-lg px-3 py-2 bg-slate-800 aria-pressed:bg-indigo-600 disabled:opacity-50">Adicionar horas</button>
          <span className="text-slate-400">{hourMode
            ? 'Estimativa semanal com retornos decrescentes. Horas adicionais não alteram a Agenda.'
            : hourModels.size ? 'Ajuste em pontos percentuais da escala de cada matéria.'
              : 'Para simular horas, registre estudo entre simulados em pelo menos 3 intervalos com questões e ganho médio positivo.'}</span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {sliderItems.map((item) => {
            const model = hourModels.get(String(item.id));
            if (hourMode && !model) return null;
            const val = Number((hourMode ? hours : scoreChanges)[item.id] || 0);
            return (
              <label key={item.id} className="flex flex-col gap-1.5 bg-slate-900/65 rounded-xl p-3 border border-white/[0.08] text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-slate-200 truncate">{item.name}</span>
                  <span className={`font-mono font-black tabular-nums ${val > 0 ? 'text-emerald-400' : val < 0 ? 'text-rose-400' : 'text-slate-400'}`}>
                    {hourMode ? `+${val}h · +${overrides[item.id].toFixed(2)} pp` : `${val > 0 ? '+' : ''}${val} pp`}
                  </span>
                </div>
                <input
                  type="range"
                  aria-label={`${hourMode ? 'Horas adicionais' : 'Variação da nota'} de ${item.name}`}
                  min={hourMode ? 0 : -15}
                  max={hourMode ? 8 : 25}
                  step={hourMode ? 0.5 : 1}
                  value={val}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    (hourMode ? setHours : setScoreChanges)(prev => ({ ...prev, [item.id]: next }));
                  }}
                  className="w-full accent-indigo-500 cursor-pointer"
                />
                {hourMode && <span className="text-slate-400">{model.observedReturn.intervals} intervalos · {model.currentHours} h/sem observadas</span>}
              </label>
            );
          })}
        </div>
      </div>
    </div>
  );
});

export default TornadoWhatIfChart;
