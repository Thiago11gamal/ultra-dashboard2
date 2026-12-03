import { describe, expect, it } from 'vitest';
import { backfillObservedFromSimulados, recordPredictionEvent } from '../calibration.js';
import { applyAIResultsToDraft } from '../aiSaveHelper.js';

const categories = [{ id: 'a', name: 'A', weight: 3 }, { id: 'b', name: 'B', weight: 1 }];
const prediction = { category: 'global', timestamp: 1000, targetScore: 70, observed: null };
const row = (categoryId, scorePct, total, time) => ({ categoryId, scorePct, total, createdAt: new Date(time).toISOString() });
const evaluate = (events, rows) => backfillObservedFromSimulados(events, rows, categories);

describe('calibration exam evidence', () => {
  it('keeps forecasts without a target pending and preserves binary zero observations', () => {
    const recorded = recordPredictionEvent({ ...prediction, targetScore: null, probability: 0.6, probabilityRaw: null });
    expect(recorded).toMatchObject({ targetScore: null, probabilityRaw: 0.6 });
    expect(evaluate([recorded], [row('a', 100, 1, 2000), row('b', 100, 2, 3000)])[0]).toBe(recorded);
    expect(recordPredictionEvent({ observed: '0' }).observed).toBe(0);
  });

  it('pools by trial count within each discipline and then by exam weight across disciplines', () => {
    const early = row('a', 100, 10, 2000);
    expect(evaluate([prediction], [early])[0].observed).toBeNull();
    const data = [early, row('a', 0, 10, 3000), row('b', 100, 200, 4000)];
    const [result] = evaluate([prediction], data);
    expect(result.observedScore).toBe(62.5);
    expect(result.observedAt).toBe(4000);
    expect(result.observed).toBe(0);
    expect(evaluate([result], data)[0]).toBe(result);
  });

  it('can skip an isolated practice session and never counts a backdated exam entered after the forecast', () => {
    const day = 86400000;
    const tooEarly = { ...row('a', 100, 1, 6 * day), date: '1970-01-01' };
    const laterExam = [row('a', 0, 2, 10 * day), row('b', 100, 2, 11 * day)];
    const [result] = evaluate([{ ...prediction, timestamp: 2 * day }], [tooEarly, row('a', 100, 100, 3 * day), ...laterExam]);
    expect(result.observedScore).toBe(25);
    expect(result.observedAt).toBe(11 * day);
    expect(evaluate([{ ...prediction, timestamp: 2 * day }], [tooEarly, row('b', 100, 2, 7 * day)])[0].observed).toBeNull();
  });

  it('reopens or corrects derived outcomes while retaining manual and legacy observations', () => {
    const rows = [row('a', 100, 10, 2000), row('b', 0, 10, 3000)];
    const [settled] = evaluate([prediction], rows);
    const [corrected] = evaluate([settled], [{ ...rows[0], scorePct: 0 }, rows[1]]);
    expect(corrected).toMatchObject({ observed: 0, observedScore: 0 });
    const manual = { ...prediction, observed: 1, observedScore: 90 };
    const legacy = { ...manual, backfilled: true };
    const [pending, keptManual, keptLegacy] = evaluate([settled, manual, legacy], []);
    expect(pending).toMatchObject({ observed: null, observedAt: null, backfilled: false });
    expect(keptManual).toBe(manual);
    expect(keptLegacy).toBe(legacy);
    expect(evaluate([pending], rows)[0]).toMatchObject({ observed: 1, observedScore: 75 });
  });

  it('stores the subject scale, exam time and net score in a single AI exam event', () => {
    const draft = { categories: [{ id: 'a', name: 'A', minScore: -10, maxScore: 20 }], penaltyPerWrong: 1 };
    applyAIResultsToDraft(draft, { categoryId: 'a', materia: 'A', assunto: 'Tema', blanks: 2 }, 2, 10, 180, false, 'batch-test');
    expect(draft.simulados[0]).toMatchObject({ batchId: 'batch-test', blanks: 2, wrong: 6, penaltyPerWrong: 1, netPoints: -4,
      minScore: -10, maxScore: 20, scorePoints: -8, timeSpent: 180, timedQuestoes: 10,
      createdAt: draft.simuladoRows[0].createdAt, lastUpdated: draft.simuladoRows[0].createdAt });
  });
});
