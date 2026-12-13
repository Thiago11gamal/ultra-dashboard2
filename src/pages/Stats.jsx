import { PageErrorBoundary } from '../components/ErrorBoundary';
import React, { useMemo } from 'react';
import VerifiedStats from '../components/VerifiedStats';
import WeeklyAnalysis from '../components/WeeklyAnalysis';
import { EvolucaoFocoChart } from '../components/charts/Analytics/EvolucaoFocoChart';
import { HorasDisciplinaChart } from '../components/charts/Analytics/HorasDisciplinaChart';
import { CircadianHeatmapChart } from '../components/charts/Analytics/CircadianHeatmapChart';
import { SyllabusBurndownChart } from '../components/charts/Analytics/SyllabusBurndownChart';
import { WorkloadACWRChart } from '../components/charts/Analytics/WorkloadACWRChart';
import { EfficientAllocationChart } from '../components/charts/Analytics/EfficientAllocationChart';
import { ForecastComparison } from '../components/charts/Analytics/ForecastComparison';
import { StudyInsightsPanel } from '../components/charts/Analytics/StudyInsightsPanel';
import { AdaptiveMaturityBadge } from '../components/ui/AdaptiveMaturityBadge';
import { mapFocusEvolutionData, mapSubjectHoursData } from '../utils/chartDataMappers';
import { normalizeDate } from '../utils/dateHelper';
import { buildSyllabusBurndownData } from '../utils/advancedChartHelpers';
import { reconcileStudyRecords } from '../utils/studyRecords';
import { useStudyDay, useExamHistory } from '../hooks/useExamHistory';
import { usePlanningSettings } from '../hooks/usePlanningSettings';
import { applyPlanningWeights } from '../utils/weightedSubjectScore';
import { formatValue, getSafeScore, resolveUserTargetScorePoints } from '../utils/scoreHelper';
import { getCombinedHistory } from '../utils/coach/coachHistory';
import { isScoredAttempt } from '../utils/simuladoReconciler';
import { useAppStore } from '../store/useAppStore';
import { useShallow } from 'zustand/react/shallow';

export default function Stats() {
    const dayTick = useStudyDay();

    const { rawCategories, rawStudyLogs, rawStudySessions, rawFlashcards, rawSimuladoRows, rawSimulados, rawCalibrationEvents, user, rawContestMinScore, rawContestMaxScore, contestPenalty, historicalCutoffs } = useAppStore(useShallow(state => {
        const contests = state?.appState?.contests || {};
        const activeId = state?.appState?.activeId;
        const contest = contests[activeId] || {};
        return {
            rawCategories: contest.categories,
            rawStudyLogs: contest.studyLogs,
            rawStudySessions: contest.studySessions,
            rawFlashcards: contest.flashcardDecks,
            rawSimuladoRows: contest.simuladoRows,
            rawSimulados: contest.simulados,
            rawCalibrationEvents: contest.calibrationEvents,
            user: contest.user || null,
            rawContestMinScore: contest.minScore ?? contest.settings?.minScore,
            rawContestMaxScore: contest.maxScore ?? contest.settings?.maxScore,
            historicalCutoffs: contest.historicalCutoffs,
            contestPenalty: contest.penaltyPerWrong ?? 0
        };
    }));

    const studyLogs = useMemo(
        () => reconcileStudyRecords(rawStudyLogs, rawStudySessions, dayTick),
        [rawStudyLogs, rawStudySessions, dayTick]
    );

    const { baseCategories, historyCategories, categories, simuladoRows, maxScore, minScore } = useExamHistory(
        rawCategories, rawSimuladoRows, rawContestMaxScore, rawContestMinScore, contestPenalty, dayTick
    );

    const { mcWeights, mcEqualWeights } = usePlanningSettings();
    const allocationCategories = useMemo(() => applyPlanningWeights(categories, mcWeights, mcEqualWeights),
        [categories, mcWeights, mcEqualWeights]);
    const allocationTargetScore = useMemo(
        () => resolveUserTargetScorePoints(user, minScore, maxScore, 0.8, historicalCutoffs),
        [user, minScore, maxScore, historicalCutoffs]
    );

    const flashcardDecks = useMemo(() => {
        return Array.isArray(rawFlashcards) ? rawFlashcards : Object.values(rawFlashcards || {});
    }, [rawFlashcards]);

    const calibrationEvents = useMemo(() => {
        return Array.isArray(rawCalibrationEvents) ? rawCalibrationEvents : Object.values(rawCalibrationEvents || {});
    }, [rawCalibrationEvents]);

    const hasRawSimuladoAttempts = useMemo(() => {
        return Object.values(rawSimuladoRows || {}).some(row => row && row.source !== 'manual-error-notebook');
    }, [rawSimuladoRows]);

    const hasSimuladoHistory = simuladoRows.length > 0 || historyCategories.some(c => c.simuladoStats?.history?.length);
    const globalExams = useMemo(() => {
        if (hasSimuladoHistory) return [];
        const scored = Object.values(rawSimulados || {}).filter(entry => isScoredAttempt(entry, maxScore, minScore, dayTick));
        return getCombinedHistory([], scored, maxScore, minScore, contestPenalty);
    }, [hasSimuladoHistory, rawSimulados, maxScore, minScore, dayTick, contestPenalty]);

    const hasFlashcards = useMemo(() => {
        return flashcardDecks.some(d => {
            const cards = Array.isArray(d?.cards)
                ? d.cards
                : Object.values(d?.cards || {});
            return cards.some(c => c && typeof c === 'object');
        });
    }, [flashcardDecks]);

    const hasStudyLogs = studyLogs.length > 0;
    const hasActivity = hasStudyLogs || hasSimuladoHistory || hasFlashcards || globalExams.length > 0 || hasRawSimuladoAttempts;

    const syllabus = useMemo(
        () => buildSyllabusBurndownData(baseCategories, user, { now: normalizeDate(dayTick) }),
        [baseCategories, user, dayTick]
    );
    const hasSyllabus = syllabus.totalTasks > 0 && (syllabus.completedTasks > 0 || syllabus.hasGoalDate);

    // dayTick força re-cálculo ao atravessar meia-noite.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const focusData = useMemo(() => mapFocusEvolutionData(studyLogs), [studyLogs, dayTick]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const subjectData = useMemo(() => mapSubjectHoursData(studyLogs, categories), [studyLogs, categories, dayTick]);

    return (
        <PageErrorBoundary pageName="Estatísticas">
            <div className="space-y-8 animate-fade-in pb-12">
                <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 mb-8">
                    <div>
                        <div className="flex items-center gap-3">
                            <div className="w-11 h-11 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-2xl">📊</div>
                            <h1 className="text-2xl font-black text-white tracking-tight">Estatísticas</h1>
                        </div>
                        <p className="text-slate-400 mt-1.5 text-sm">Sua performance quantificada.</p>
                    </div>
                    <AdaptiveMaturityBadge compact />
                </div>

                {!hasActivity && !hasSyllabus && (
                    <div className="flex items-center justify-center min-h-[45vh] p-4">
                        <div className="glass p-8 sm:p-12 text-center rounded-2xl border border-slate-800/80 bg-slate-900/50 shadow-2xl max-w-md w-full">
                            <div className="text-5xl mb-4 opacity-80">📊</div>
                            <p className="font-black uppercase tracking-wider text-sm text-slate-200 mb-2">Aguardando dados</p>
                            <p className="text-xs text-slate-400 leading-relaxed">
                                Registre horas de estudo, simulados ou flashcards, ou marque um tópico do edital como concluído.
                            </p>
                        </div>
                    </div>
                )}
                {hasActivity && (
                    <>
                        {globalExams.length > 0 && (
                            <section className="glass p-6 rounded-2xl border border-white/10">
                                <h2 className="font-bold text-slate-200">Resultados gerais dos simulados</h2>
                                <p>{globalExams.length} {globalExams.length === 1 ? 'simulado registrado' : 'simulados registrados'}</p>
                                <p>Última nota de {formatValue(getSafeScore(globalExams.at(-1), maxScore, minScore))} pontos</p>
                            </section>
                        )}
                        {!(hasSimuladoHistory || hasFlashcards) ? globalExams.length === 0 && (
                            <div className="glass p-6 rounded-2xl border border-white/5 bg-slate-900/30 text-center mb-6">
                                <p className="text-xs font-semibold text-slate-400">
                                    Nenhum simulado ou flashcard registrado. Registre simulados ou revise flashcards para desbloquear a Previsão IA, Análise de Consistência e Simulação de Monte Carlo.
                                </p>
                            </div>
                        ) : (
                            <VerifiedStats simuladoRows={simuladoRows} categories={categories} user={user} flashcardDecks={flashcardDecks} dayTick={dayTick} />
                        )}

                        {(hasSimuladoHistory || calibrationEvents.length > 0) && (
                            <section
                                className="glass p-6 rounded-3xl border border-white/10 shadow-2xl bg-slate-900/40 space-y-4"
                                aria-label="Comparação entre previsão e resultado"
                            >
                                <div>
                                    <h2 className="text-base font-black text-white tracking-tight">
                                        Precisão das Previsões (Previsão × Resultado)
                                    </h2>
                                    <p className="text-xs text-slate-400 mt-1">
                                        Acompanhamento das projeções registradas pelo Monte Carlo frente às notas reais obtidas na data prevista.
                                    </p>
                                </div>
                                <ForecastComparison events={calibrationEvents} />
                            </section>
                        )}

                        {(hasSimuladoHistory || hasRawSimuladoAttempts) && (
                            <StudyInsightsPanel
                                rows={rawSimuladoRows}
                                categories={categories}
                                today={dayTick}
                                minScore={minScore}
                                maxScore={maxScore}
                                penalty={contestPenalty}
                                target={allocationTargetScore}
                                weights={mcWeights}
                                equalMode={mcEqualWeights}
                            />
                        )}

                        {!hasStudyLogs ? (
                            <div className="glass p-6 rounded-2xl border border-white/5 bg-slate-900/30 text-center my-6">
                                <p className="text-xs font-semibold text-slate-400">
                                    Nenhuma sessão de estudo registrada. Registre horas de estudo para visualizar a Evolução do Foco e Análise Semanal.
                                </p>
                            </div>
                        ) : (
                            <>
                                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                                    <div className="glass p-6 rounded-3xl border border-white/10 shadow-2xl bg-slate-900/40 h-full flex flex-col">
                                        <div className="flex items-center gap-3 mb-6">
                                            <div className="w-10 h-10 rounded-xl bg-purple-500/10 flex items-center justify-center border border-purple-500/20">
                                                <div className="w-2 h-2 rounded-full bg-purple-400 animate-pulse" />
                                            </div>
                                            <div>
                                                <h2 className="text-sm font-black text-white uppercase tracking-widest leading-none mb-1">Evolução do Foco</h2>
                                                <p className="text-[11px] text-slate-500 uppercase">Histórico de Horas Líquidas de Estudo</p>
                                            </div>
                                        </div>
                                        <div className="flex-1 min-w-0 w-full"><EvolucaoFocoChart data={focusData} /></div>
                                    </div>
                                    <div className="glass p-6 rounded-3xl border border-white/10 shadow-2xl bg-slate-900/40 h-full flex flex-col">
                                        <div className="flex items-center gap-3 mb-6">
                                            <div className="w-10 h-10 rounded-xl bg-blue-500/10 flex items-center justify-center border border-blue-500/20">
                                                <div className="w-2 h-2 rounded-full bg-blue-400 animate-pulse" />
                                            </div>
                                            <div>
                                                <h2 className="text-sm font-black text-white uppercase tracking-widest leading-none mb-1">Concentração por Matéria</h2>
                                                <p className="text-[11px] text-slate-500 uppercase">Ranking de disciplinas por tempo investido</p>
                                            </div>
                                        </div>
                                        <div className="flex-1 min-w-0 w-full"><HorasDisciplinaChart data={subjectData} /></div>
                                    </div>
                                </div>
                                <WeeklyAnalysis studyLogs={studyLogs} categories={categories} dayTick={dayTick} />
                                <WorkloadACWRChart studyLogs={studyLogs} dayTick={dayTick} />
                            </>
                        )}
                        {(hasStudyLogs || hasSimuladoHistory) && (
                            <CircadianHeatmapChart
                                studyLogs={studyLogs}
                                simuladoRows={simuladoRows}
                                categories={historyCategories}
                                minScore={minScore}
                                maxScore={maxScore}
                                dayTick={dayTick}
                            />
                        )}
                        {(hasStudyLogs || hasSimuladoHistory) && (
                            <EfficientAllocationChart
                                categories={allocationCategories}
                                studyLogs={studyLogs}
                                targetScore={allocationTargetScore}
                                minScore={minScore}
                                maxScore={maxScore}
                                dayTick={dayTick}
                            />
                        )}
                    </>
                )}
                {hasSyllabus && <SyllabusBurndownChart data={syllabus} />}
            </div>
        </PageErrorBoundary>
    );
}
