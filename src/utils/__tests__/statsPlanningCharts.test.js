import { describe, expect, it } from 'vitest';
import { getAppTimezone, setAppTimezone } from '../dateHelper.js';
import { buildSyllabusBurndownData } from '../advancedChartHelpers.js';
import { computeEfficientAllocation } from '../../engine/adaptive/allocationOptimizer.js';

describe('projeções do menu Estatísticas', () => {
  it('mantém a linha ideal e o ritmo histórico mesmo quando o início fica fora da área visível', () => {
    const categories = [{ tasks: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, completed: i < 52 })) }];
    const result = buildSyllabusBurndownData(categories, {
      startDate: '2025-01-01', goalDate: '2027-01-01',
    }, { now: new Date('2026-01-01T16:00:00Z') });

    expect(result.series[0].date).toBe('2025-07-05');
    expect(result.series.find(point => point.isToday).idealCompleted).toBe(50);
    expect(result.currentWeeklyPace).toBe(1);
  });

  it('mantém o dia da prova e a janela de 14 dias na mudança do horário de verão', () => {
    const timezone = getAppTimezone();
    try {
      setAppTimezone('America/New_York');
      const result = buildSyllabusBurndownData([{ tasks: [
        { id: 1, completed: true, completedAt: '2026-10-19' },
        { id: 2, completed: false },
      ] }], { startDate: '2026-10-01', goalDate: '2026-11-02' }, {
        now: new Date('2026-10-31T16:00:00Z'),
      });
      expect(result.daysUntilGoal).toBe(2);
      expect(result.currentWeeklyPace).toBe(0.5);
      expect(result.series.at(-1).date).toBe('2026-11-02');
    } finally {
      setAppTimezone(timezone);
    }
  });

  it('distingue uma previsão longa de um período sem avanço', () => {
    const categories = [{ tasks: Array.from({ length: 100 }, (_, i) => ({
      id: i + 1, completed: i === 0, completedAt: i === 0 ? '2026-01-01' : null,
    })) }];
    const result = buildSyllabusBurndownData(categories, {
      startDate: '2025-11-01', goalDate: '2026-12-01',
    }, { now: new Date('2026-01-01T16:00:00Z') });

    expect(result.currentWeeklyPace).toBe(0.5);
    expect(result.projectedFinishKey).toBeNull();
    expect(result.status).toBe('behind');
  });

  it('usa os últimos 28 dias do calendário do concurso para estimar as horas de cada matéria', () => {
    const cats = [{ id: 'cat', name: 'História', simuladoStats: { history: [
      { date: '2026-09-02T05:00:00Z', score: 99 },
    ] } }];
    const logs = [
      { date: '2026-08-04T23:00:00Z', minutes: 240, categoryId: 'cat' },
      { date: '2026-08-05T04:05:00Z', minutes: 240, categoryId: 'cat' },
      { date: '2026-09-02T02:00:00Z', minutes: 240, categoryId: 'cat' },
      { date: '2026-09-02T05:00:00Z', minutes: 240, categoryId: 'cat' },
    ];

    const result = computeEfficientAllocation(cats, logs, { now: new Date('2026-09-02T03:00:00Z') });
    expect(result.subjects[0].currentHours).toBe(2);
    expect(result.subjects[0].hasSimuladoHistory).toBe(false);
  });

  it('preserva a distribuição observada de sessões curtas antes de arredondar as horas para exibição', () => {
    const cats = [{ id: 'a', name: 'Português' }, { id: 'b', name: 'Direito' }];
    const logs = cats.map(cat => ({ categoryId: cat.id, date: '2026-09-01', minutes: 10 }));
    const result = computeEfficientAllocation(cats, logs, {
      now: new Date('2026-09-01T16:00:00Z'), weeklyBudgetHours: 5,
    });

    expect(result.currentPortfolio.currentWeeklyHoursTotal).toBe(0.1);
    expect(result.currentPortfolio.evaluatedWeeklyHours).toBe(5);
    expect(result.currentPortfolio.expectedGainPct).toBeGreaterThan(0);
  });
});
