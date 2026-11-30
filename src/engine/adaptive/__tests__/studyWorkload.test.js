import { describe, expect, it } from 'vitest';
import { computeACWR } from '../workloadACWR.js';

const now = new Date('2026-11-28T16:00:00Z');
const november = (day) => `2026-11-${String(day).padStart(2, '0')}`;

describe('Carga de estudo dos últimos 7 e 28 dias', () => {
  it('mantém a razão de equilíbrio para uma rotina constante de sessões curtas', () => {
    const logs = Array.from({ length: 28 }, (_, i) => ({ date: november(i + 1), minutes: 3 }));
    expect(computeACWR(logs, { now })).toMatchObject({ acwr: 1, zone: 'optimal' });
  });

  it('soma minutos fracionários antes de calcular as cargas', () => {
    const logs = Array.from({ length: 28 }, (_, i) => ({ date: november(i + 1), minutes: 0.4 }));
    const result = computeACWR(logs, { now });
    expect(result.acuteHours * 60).toBeCloseTo(2.8, 2);
    expect(result.chronicHours * 60).toBeCloseTo(2.8, 2);
    expect(result.acwr).toBe(1);
    expect(result.zone).toBe('optimal');
  });

  it('ignora registros do dia seguinte, inclusive na contagem de histórico', () => {
    const result = computeACWR([{ date: november(29), minutes: 90 }], { now });
    expect(result.totalValidLogs).toBe(0);
    expect(result.zone).toBe('inactive');
  });

  it('mostra a razão completa quando toda a carga mensal está na última semana', () => {
    const logs = [
      { date: '2026-10-30', minutes: 60 },
      { date: november(28), minutes: 120 },
    ];
    expect(computeACWR(logs, { now })).toMatchObject({
      acuteHours: 2, chronicHours: 0.5, acwr: 4, zone: 'burnout_risk',
    });
  });
});
