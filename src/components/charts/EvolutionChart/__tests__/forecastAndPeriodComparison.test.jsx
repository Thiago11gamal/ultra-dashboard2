// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as monteCarlo from '../../../../engine/monteCarlo';
import { buildProjectionFanData } from '../../../../utils/advancedChartHelpers';
import { compareClosedWeeks, compareRadarPeriods } from '../periodComparison';
import { TornadoWhatIfChart } from '../TornadoWhatIfChart';
import { ProjectionFanChart } from '../ProjectionFanChart';
import { RadarAnalysis } from '../RadarAnalysis';

vi.mock('../../ChartFrame', () => ({ ChartFrame: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const day = n => '2025-01-' + String(n).padStart(2, '0');
const cat = (id, weight, scores) => ({
  id, weight, name: id, tasks: [], simuladoStats: { history: scores.map((score, i) =>
    ({ date: day(1 + 4 * i), total: 100, correct: score })) }
});

describe('Evolução e simulações', () => {
  it('preserva proporções fracionárias e exclui P0 no Tornado', () => {
    const spy = vi.spyOn(monteCarlo, 'runTornadoSensitivity');
    render(<TornadoWhatIfChart categories={[cat('A', '0,001', [20]), cat('B', 0.003, [80]), cat('C', 0, [0])]} />);
    expect(spy.mock.calls[0][0].subjects.map(s => s.weight)).toEqual([0.001, 0.003]);
    expect(spy.mock.results[0].value.baseMean).toBeCloseTo(65, 0);
    expect(screen.getByText('Adicionar horas').disabled).toBe(true);
  });

  it('simula horas só com histórico de retorno e não modifica os registros', () => {
    const spy = vi.spyOn(monteCarlo, 'runTornadoSensitivity');
    const logs = [2, 6, 10].map(i => ({ categoryId: 'A', date: day(i), minutes: 120 }));
    render(<TornadoWhatIfChart categories={[cat('A', 1, [50, 52, 54, 56]), cat('B', 1, [40])]} studyLogs={logs} />);
    fireEvent.click(screen.getByText('Adicionar horas'));
    expect(screen.queryByLabelText('Horas adicionais de B')).toBeNull();
    fireEvent.change(screen.getByLabelText('Horas adicionais de A'), { target: { value: '1.5' } });
    expect(spy.mock.lastCall[0].overrides.A).toBeGreaterThan(0);
    expect(logs.map(item => item.minutes)).toEqual([120, 120, 120]);
  });

  it.each(['missing', 'today', 'past', 'distant'])('separa o cenário de uma prova com estado %s', examStatus => {
    render(<ProjectionFanChart timeline={[{ date: day(1), global_raw: 65 }]} examStatus={examStatus} />);
    expect(screen.queryByText(/^Prova \(/)).toBeNull();
    expect(screen.getByText(/Cenário hipotético de 30 dias/)).toBeTruthy();
    fireEvent.click(screen.getByText('90d'));
    expect(screen.getByText(/Cenário hipotético de 90 dias/)).toBeTruthy();
  });

  it('preserva o prazo de 500 dias e não desloca o cruzamento ao mudar o zoom', () => {
    const timeline = [1, 4, 7, 10, 13].map((n, i) => ({ date: day(n), global_raw: 45 + 3 * i }));
    const fan = horizonDays => buildProjectionFanData(null, timeline, {
      now: new Date(day(15) + 'T14:00:00Z'), targetScore: 58, horizonDays, mcHorizonDays: 500
    });
    expect(fan(500).series.at(-1).daysAhead).toBe(500);
    expect(fan(500).targetCrossingDate).toEqual(fan(180).targetCrossingDate);
    render(<ProjectionFanChart timeline={timeline} projectDays={500} examStatus="future" />);
    expect(screen.getByText('Prova (500d)')).toBeTruthy();
  });

  it('compara períodos de mesmo tamanho sem sobreposição e distingue nota zero de dado ausente', () => {
    const subject = { minScore: 0, maxScore: 100, simuladoStats: { history: [
      { date: day(1), score: 100 }, { date: day(2), score: 0 }, { date: day(4), score: 0 },
      { date: day(5), score: 80, total: 10 }, { date: day(7), score: 60, total: 30 },
      { date: day(8), score: 100 }
    ] } };
    expect(compareRadarPeriods(subject, 3, day(7), 200, 1000)).toEqual([720, 200]);
    expect(compareRadarPeriods(subject, 3, day(14), 200, 1000)).toEqual([null, null]);
    render(<RadarAnalysis timeWindow="30" radarData={['A','B','C'].map((subject, i) =>
      ({ subject, nivel: 80, meta: 70, anterior: i === 1 ? null : 0 }))} />);
    expect(screen.getByText(/2 de 3 matérias com dados/)).toBeTruthy();
  });

  it('ignora semana aberta, séries ocultas e semanas sem dados', () => {
    const rows = [{ week: day(6), a: 0, b: 70 }, { week: day(13), a: 30, b: 0, c: 80 }, { week: day(20), a: 99 }];
    const result = compareClosedWeeks(rows, ['a', 'b', 'c'], { b: true }, 1, day(23));
    expect(result).toMatchObject({ previous: 0, current: 30, delta: 30, matched: 1 });
    expect(compareClosedWeeks(rows, ['a'], {}, 2, day(23))).toBeNull();
  });
});
