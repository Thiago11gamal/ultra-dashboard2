import { describe, expect, it } from 'vitest';
import { isSubjectAlreadyActiveInPomodoro, matchesActiveSubjectTask } from '../pomodoroHelpers';
import { recordPredictionEvent, backfillObservedFromSimulados } from '../calibration';
import { calibrationCohort, evaluateForecasts, trimForecastHistory } from '../forecastHistory';
import { reconcileStudyRecords } from '../studyRecords';
import { mapRetentionData } from '../chartDataMappers';

const prediction = overrides => recordPredictionEvent({
  timestamp: Date.parse('2025-01-01T23:00:00-04:00'), category: 'global',
  targetScore: 60, probability: 0.8, minScore: 0, maxScore: 100, horizonDays: 30,
  forecastMean: 75, forecastLow: 60, forecastHigh: 90, ...overrides,
});
const row = (categoryId, scorePct, date = '2025-01-31') => ({ categoryId, scorePct, date, total: 10 });
const cats = [{ id: 0, name: 'Direito', weight: 1 }, { id: 'b', name: 'Direito', weight: 3 }];

describe('Calendário, projeções e execução', () => {
  it('não avalia um horizonte mensal com a nota de uma semana ou uma data posterior', () => {
    const event = prediction({ category: 'Direito', categoryId: 0 });
    expect(event.forecastDay).toBe('2025-01-31');
    expect(event.minBackfillDays).toBe(30);
    const wrong = [row(0, 100, '2025-01-08'), row('b', 0), row(0, 80, '2025-02-01')];
    const [pending] = backfillObservedFromSimulados([event], wrong, cats);
    expect(pending.observed).toBeNull();
    const [settled] = backfillObservedFromSimulados([event], [...wrong, row('0', 70)], cats);
    expect(settled).toMatchObject({ observedScore: 70, observed: 1 });
    expect(evaluateForecasts([settled], 'id:0', 30)).toMatchObject({ mae: 5, bias: 5, intervals: 1, covered: 1 });
    const [removed] = backfillObservedFromSimulados([settled], wrong, cats);
    expect(removed.observed).toBeNull();
  });

  it('preserva a composição original da prova e separa horizontes e escalas', () => {
    const ev = prediction({ subjects: [{ id: 0, weight: 3 }, { id: 'b', weight: 1 }] });
    const [pending] = backfillObservedFromSimulados([ev], [row(0, 100)], cats);
    expect(pending.observed).toBeNull();
    const [settled] = backfillObservedFromSimulados([ev], [row(0, 100), row('b', 0)], cats);
    expect(settled.observedScore).toBe(75);
    expect(calibrationCohort([settled, { ...settled, horizonDays: 7 }], 30)).toEqual([settled]);
    const legacy = recordPredictionEvent({ category: 'global', targetScore: 10 });
    expect(evaluateForecasts([legacy], 'global', 30).mae).toBeNull();
    const series = trimForecastHistory([settled, ...Array.from({ length: 10 }, (_, i) => ({ category: i }))], 5);
    expect(series).toHaveLength(5);
    expect(series).toContain(settled);
  });

  it('distingue homônimas, blocos e tarefas com identificadores diferentes', () => {
    const activeSubject = { categoryId: 0, category: 'Direito', taskId: 't1', task: 'Atos', agendaEventId: 'one' };
    expect(matchesActiveSubjectTask(cats[1], { id: 't1', title: 'Atos' }, activeSubject)).toBe(false);
    expect(matchesActiveSubjectTask(cats[0], { id: 't2', title: 'Atos' }, activeSubject)).toBe(false);
    expect(matchesActiveSubjectTask(cats[0], { id: 't1', title: 'Renomeado' }, activeSubject)).toBe(true);
    expect(isSubjectAlreadyActiveInPomodoro({ activeSubject }, { ...activeSubject, agendaEventId: 'two' })).toBe(false);
    expect(matchesActiveSubjectTask(cats[0], { title: 'Atos' }, { category: 'Direito', task: 'Atos' })).toBe(true);
  });

  it('considera sessões avulsas uma única vez sem emprestar revisões a outra disciplina', () => {
    const logs = reconcileStudyRecords([], [{ id: 's', date: '2025-01-01', categoryId: 0, subject: 'Direito', minutes: 25 }], '2025-01-02');
    const data = mapRetentionData(cats, { studyLogs: logs, now: Date.parse('2025-01-02T18:00Z') });
    expect(data.map(item => item.id)).toEqual([0]);
    const [week, half, month] = data[0].forecast;
    expect(month).toBeLessThanOrEqual(half);
    expect(half).toBeLessThanOrEqual(week);
    expect(week).toBeLessThan(data[0].retencao);
  });
});
