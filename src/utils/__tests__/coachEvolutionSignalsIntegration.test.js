import { describe, it, expect, beforeEach } from 'vitest';
import { calculateUrgency, getSuggestedFocus, clearUrgencyCache, clearMcCache, clearTopicsCache } from '../coachLogic.js';
import { normalizeCoachExplanationInput, deterministicCoachExplanation } from '../../llm/explanationAgent.js';
import { buildCoachExplanationPrompt } from '../../llm/llmPrompts.js';
import { resolveCoachEffectiveWeight } from '../coach/coachEvolutionSignals.js';

describe('Coach AI × Evolution Signals Integration', () => {
  beforeEach(() => {
    clearUrgencyCache();
    clearMcCache();
    clearTopicsCache();
  });

  it('preserves an explicit custom P0 weight instead of falling back to syllabus weight', () => {
    const category = { id: 'cat-zero', name: 'Matemática', weight: 10 };
    const result = resolveCoachEffectiveWeight(category, [category], {
      mcEqualWeights: false,
      mcWeights: { 'cat-zero': 0 },
    });

    expect(result.rawWeight).toBe(0);
    expect(result.boundedWeight).toBe(0);
    expect(result.usedCustomMcWeight).toBe(true);
  });

  it('1. honors custom mcWeights (mcEqualWeights=false), examGroupCutoffs, and historicalCutoffs with immediate cache invalidation', () => {
    const baseHistory = [
      { date: '2026-11-01', score: 58, total: 20, correct: 12 },
      { date: '2026-11-10', score: 60, total: 20, correct: 12 },
      { date: '2026-11-20', score: 60, total: 20, correct: 12 },
    ];
    const catA = {
      id: 'cat-a',
      name: 'Informática',
      weight: 10,
      examGroup: 'Bloco I',
      tasks: [{ id: 'ta1', title: 'Redes', completed: false }],
      simuladoStats: { history: baseHistory },
    };
    const catB = {
      id: 'cat-b',
      name: 'Estatística',
      weight: 10,
      examGroup: 'Bloco II',
      tasks: [{ id: 'tb1', title: 'Probabilidade', completed: false }],
      simuladoStats: { history: baseHistory },
    };
    const categories = [catA, catB];

    // Equal syllabus weights initially, but custom mcWeights gives Estatística 5x higher weight
    const focusCustomWeights = getSuggestedFocus(categories, [], [], {
      now: '2026-11-25T12:00:00Z',
      minScore: 0,
      maxScore: 100,
      mcEqualWeights: false,
      mcWeights: { 'cat-a': 2, 'cat-b': 25 },
      historicalCutoffs: [74, 76, 78], // mean = 76
    });
    expect(focusCustomWeights.id).toBe('cat-b');
    expect(focusCustomWeights.urgency.details.historicalCutoffs).toMatchObject({
      hasHistoricalCutoffs: true,
      meanCutoff: 76,
    });

    // Now Bloco I has an eliminatory group cutoff of 70 (catA is at ~60 -> critical group cutoff deficit!)
    const urgGroupCritical = calculateUrgency(catA, [], [], {
      now: '2026-11-25T12:00:00Z',
      allCategories: categories,
      minScore: 0,
      maxScore: 100,
      examGroupCutoffs: { 'Bloco I': 70 },
    });
    expect(urgGroupCritical.details.groupCutoff).toMatchObject({
      hasGroupCutoff: true,
      groupName: 'Bloco I',
      cutoffScore: 70,
      groupCutoffRisk: 'critical',
    });
    expect(urgGroupCritical.details.groupCutoff.urgencyBoost).toBeGreaterThan(0);
    expect(urgGroupCritical.recommendation).toContain('Bloco "Bloco I" abaixo do corte eliminatório');
  });

  it('2. adapts agilityPenalty and pacingTelemetry to real examDurationMinutes and examTotalQuestions', () => {
    const timedCat = {
      id: 'cat-pace',
      name: 'Raciocínio Lógico',
      weight: 10,
      tasks: [],
      simuladoStats: {
        history: [
          // 130 seconds per question (2600s for 20 questions)
          { date: '2026-11-10', score: 70, total: 20, correct: 14, timeSpent: 2600, timedQuestoes: 20 },
          { date: '2026-11-18', score: 72, total: 20, correct: 14, timeSpent: 2600, timedQuestoes: 20 },
        ],
      },
    };

    // Tight exam: 180 min for 120 questions => 90s/question budget => 130s/q is 1.44x (over_budget!)
    const tightUrg = calculateUrgency(timedCat, [], [], {
      now: '2026-11-20T12:00:00Z',
      minScore: 0,
      maxScore: 100,
      examDurationMinutes: 180,
      examTotalQuestions: 120,
    });
    expect(tightUrg.details.pacing).toMatchObject({
      hasExamBudget: true,
      budgetSeconds: 90,
      avgSeconds: 130,
      pacingStatus: 'over_budget',
    });
    expect(tightUrg.details.pacing.pacingRatio).toBeCloseTo(1.44, 2);
    expect(tightUrg.details.agilityPenalty).toBeGreaterThan(0.2);

    // Generous exam: 300 min for 60 questions => 300s/question budget => 130s/q is 0.43x (comfortable, 0 penalty!)
    const generousUrg = calculateUrgency(timedCat, [], [], {
      now: '2026-11-20T12:00:00Z',
      minScore: 0,
      maxScore: 100,
      examDurationMinutes: 300,
      examTotalQuestions: 60,
    });
    expect(generousUrg.details.pacing).toMatchObject({
      hasExamBudget: true,
      budgetSeconds: 300,
      avgSeconds: 130,
      pacingStatus: 'comfortable',
    });
    expect(generousUrg.details.agilityPenalty).toBe(0);
  });

  it('3. enforces sample-size guard (n >= 8) on questionTelemetry and detects overconfident errors & dominant errorType', () => {
    const cat = {
      id: 'cat-meta',
      name: 'Direito Administrativo',
      weight: 10,
      tasks: [],
      simuladoStats: {
        history: [{ date: '2026-11-15', score: 60, total: 10, correct: 6 }],
      },
    };

    // Small sample (5 items < 8): gated out to avoid small-sample noise
    const smallRows = [
      {
        id: 'r-small',
        categoryId: 'cat-meta',
        date: '2026-11-15',
        total: 5,
        correct: 2,
        validated: true,
        questionTelemetry: Array.from({ length: 5 }, (_, i) => ({
          id: `qs-${i}`,
          wasAnswered: true,
          correct: i < 2,
          confidence: 'certeza',
          errorType: 'teoria',
        })),
      },
    ];
    const urgSmall = calculateUrgency(cat, [], [], {
      now: '2026-11-20T12:00:00Z',
      simuladoRows: smallRows,
    });
    expect(urgSmall.details.metacognition).toBeNull();

    // Sufficient sample (10 items): 4 wrong with 'certeza' (40% overconfidenceRate) and 'atencao' dominant errorType
    const fullRows = [
      {
        id: 'r-full',
        categoryId: 'cat-meta',
        date: '2026-11-15',
        total: 10,
        correct: 6,
        validated: true,
        questionTelemetry: Array.from({ length: 10 }, (_, i) => ({
          id: `qf-${i}`,
          idx: i,
          wasAnswered: true,
          correct: i < 6,
          confidence: 'certeza',
          ...(i >= 6 ? { errorType: 'atencao' } : {}),
        })),
      },
    ];
    const urgFull = calculateUrgency(cat, [], [], {
      now: '2026-11-20T12:00:00Z',
      simuladoRows: fullRows,
    });
    expect(urgFull.details.metacognition).toMatchObject({
      hasSufficientSample: true,
      sampleSize: 10,
      overconfidenceRate: 0.4,
      dominantErrorType: 'atencao',
    });
    expect(urgFull.details.metacognition.urgencyBoost).toBeGreaterThan(0);
    expect(urgFull.details.metacognition.urgencyBoost).toBeLessThanOrEqual(3);
  });

  it('4. calibrates FSRS stability from empirical half-life without double counting and gates IRT/Correlation until stage N2+', () => {
    const history8 = [
      { date: '2026-09-01', score: 85, total: 20, correct: 17, difficulty: 'facil' },
      { date: '2026-09-10', score: 55, total: 20, correct: 11, difficulty: 'facil' },
      { date: '2026-09-20', score: 80, total: 20, correct: 16, difficulty: 'medio' },
      { date: '2026-09-30', score: 50, total: 20, correct: 10, difficulty: 'medio' },
      { date: '2026-10-10', score: 78, total: 20, correct: 16, difficulty: 'dificil' },
      { date: '2026-10-20', score: 52, total: 20, correct: 10, difficulty: 'dificil' },
      { date: '2026-10-30', score: 75, total: 20, correct: 15, difficulty: 'medio' },
      { date: '2026-11-10', score: 50, total: 20, correct: 10, difficulty: 'facil' },
    ];
    const cat = {
      id: 'cat-emp',
      name: 'Contabilidade',
      weight: 10,
      tasks: [],
      simuladoStats: { history: history8 },
    };
    const otherCat = {
      id: 'cat-other',
      name: 'Auditoria',
      weight: 10,
      tasks: [],
      simuladoStats: { history: history8 },
    };
    const multiRows = history8.flatMap((h, i) => [
      { id: `rc1-${i}`, date: h.date, categoryId: 'cat-emp', subject: 'Contabilidade', score: h.score, total: 20, correct: h.correct, validated: true },
      { id: `rc2-${i}`, date: h.date, categoryId: 'cat-other', subject: 'Auditoria', score: h.score, total: 20, correct: h.correct, validated: true },
    ]);

    // Stage 1 (N1 < N2): empiricalRetention calibrates half-life, but Group 2 (IRT + Correlation) stays gated!
    const urgStage1 = calculateUrgency(cat, [], [], {
      now: '2026-11-20T12:00:00Z',
      allCategories: [cat, otherCat],
      simuladoRows: multiRows,
      maturityStage: 1,
    });
    expect(urgStage1.details.empiricalRetention).not.toBeNull();
    expect(urgStage1.details.empiricalRetention.stabilityDays).toBeGreaterThan(0);
    expect(urgStage1.details.psychometrics).toBeNull();

    // Stage 3 (N3 >= N2): IRT and Correlation Regime unlock cleanly!
    const urgStage3 = calculateUrgency(cat, [], [], {
      now: '2026-11-20T12:00:00Z',
      allCategories: [cat, otherCat],
      simuladoRows: multiRows,
      maturityStage: 3,
    });
    expect(urgStage3.details.psychometrics).not.toBeNull();
    expect(urgStage3.details.psychometrics.irt).toMatchObject({
      recommendedDifficulty: expect.any(String),
    });
    expect(urgStage3.details.psychometrics.correlationRegime).toMatchObject({
      regime: expect.any(String),
    });
  });

  it('5. distills the 4 synthesized Evolution signals into explanationAgent and buildCoachExplanationPrompt', () => {
    const mockUrgencyResult = {
      normalizedScore: 78,
      recommendation: 'Treinar ritmo e revisar erros.',
      details: {
        averageScore: 62,
        trend: -1.2,
        mssdVolatility: 6.5,
        daysSinceLastStudy: 4,
        recencyUnknown: false,
        pacing: { pacingRatio: 1.32, pacingStatus: 'over_budget' },
        metacognition: { overconfidenceRate: 0.28, dominantErrorType: 'interpretacao' },
        groupCutoff: { groupCutoffRisk: 'critical' },
        monteCarlo: { probability: 38, riskLabel: 'danger', sampleSize: 9, calibrationPenalty: 0.02 },
      },
    };

    const normalized = normalizeCoachExplanationInput(mockUrgencyResult, {
      categoryName: 'Português',
      minScore: 0,
      maxScore: 100,
      targetScore: 75,
    });
    expect(normalized).toMatchObject({
      pacingRatio: 1.32,
      dominantErrorType: 'interpretacao',
      overconfidenceRate: 0.28,
      groupCutoffRisk: 'critical',
    });

    const det = deterministicCoachExplanation(normalized);
    expect(det.causes.some((c) => c.includes('corte eliminatória'))).toBe(true);
    expect(det.causes.some((c) => c.includes('1.32×'))).toBe(true);
    expect(det.causes.some((c) => c.includes('28%'))).toBe(true);

    const prompt = buildCoachExplanationPrompt(normalized);
    expect(prompt).toContain('"pacingRatio": 1.32');
    expect(prompt).toContain('"dominantErrorType": "interpretacao"');
    expect(prompt).toContain('"overconfidenceRate": 0.28');
    expect(prompt).toContain('"groupCutoffRisk": "critical"');
  });
});
