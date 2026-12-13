import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, renderHook } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import EvolutionChart from '../../../EvolutionChart';
import { DisciplinaCard } from '../DisciplinaCard';
import { computeEvolutionStatuses } from '../../../../utils/evolutionStatus';
import { useChartData } from '../../../../hooks/useChartData';
import { useSubjectAggData } from '../../../../hooks/useSubjectAggData';
import { useAppStore } from '../../../../store/useAppStore';

// Mock Recharts ResponsiveContainer for deterministic JSDOM rendering
import { vi } from 'vitest';
vi.mock('recharts', async () => {
  const actual = await vi.importActual('recharts');
  return {
    ...actual,
    ResponsiveContainer: ({ children }) => (
      <div style={{ width: 800, height: 360 }}>{children}</div>
    ),
  };
});

describe('Evolution Menu - Organization, Scope Clarity & Status Calculation Fixes', () => {
  afterEach(() => {
    cleanup();
  });

  it('exclui matérias P0 (peso 0) de Matérias abaixo da meta, globalMetrics e useSubjectAggData', () => {
    const categories = [
      {
        id: 'cat_const',
        name: 'Direito Constitucional',
        weight: 2,
        simuladoStats: {
          history: [
            { date: '2026-09-15', total: 20, correct: 18, score: 90, timeSpent: 1200 },
          ],
        },
      },
      {
        id: 'cat_p0',
        name: 'Espanhol Opcional',
        weight: 0,
        simuladoStats: {
          history: [
            { date: '2026-09-15', total: 20, correct: 4, score: 20, timeSpent: 1800 },
          ],
        },
      },
    ];

    const mcWeights = { cat_const: 1, cat_p0: 0 };
    const { result: chartRes } = renderHook(() =>
      useChartData(categories, mcWeights, 100, 0, '2026-09-20')
    );

    // globalMetrics deve refletir apenas Direito Constitucional (18/20 = 90%), sem ser contaminado pela P0 (4/20)
    expect(chartRes.current.globalMetrics.totalQuestions).toBe(20);
    expect(chartRes.current.globalMetrics.totalCorrect).toBe(18);
    expect(chartRes.current.globalMetrics.globalAccuracy).toBeCloseTo(90, 1);

    const { result: aggRes } = renderHook(() =>
      useSubjectAggData({
        categories,
        showOnlyFocus: false,
        focusCategory: categories[0],
        timeWindow: 'all',
        maxScore: 100,
        minScore: 0,
        mcWeights,
        studyDay: '2026-09-20',
      })
    );
    expect(aggRes.current).toHaveLength(1);
    expect(aggRes.current[0].id).toBe('cat_const');
    expect(aggRes.current[0].accuracyPct).toBeCloseTo(90, 1);

    const statuses = computeEvolutionStatuses({
      timeline: chartRes.current.timeline,
      categories,
      focusCategory: categories[0],
      targetScore: 80,
      mcWeights,
      studyDay: '2026-09-20',
    });

    const subjectsStatus = statuses.find((s) => s.id === 'subjects');
    expect(subjectsStatus?.value).toBe('0/1');
    expect(subjectsStatus?.tone).toBe('success');
  });

  it('detecta "Rápido, mas com baixa precisão" via accuracyPct do useSubjectAggData e diferencia prova Encerrada vs 0 dias', () => {
    const fastInaccurateCat = [
      {
        id: 'cat_fast_err',
        name: 'Raciocínio Lógico',
        weight: 1,
        simuladoStats: {
          history: [
            { date: '2026-09-18', total: 20, correct: 8, score: 40, timeSpent: 800 }, // 40s/q, 40% precisão
            {
              date: '2026-09-19',
              total: 50,
              correct: 0,
              score: 0,
              source: 'manual-error-notebook', // deve ser ignorado!
            },
          ],
        },
      },
    ];

    const { result: aggRes } = renderHook(() =>
      useSubjectAggData({
        categories: fastInaccurateCat,
        showOnlyFocus: false,
        focusCategory: fastInaccurateCat[0],
        timeWindow: 'all',
        maxScore: 100,
        minScore: 0,
        studyDay: '2026-09-20',
      })
    );

    expect(aggRes.current[0].questoes).toBe(20);
    expect(aggRes.current[0].accuracyPct).toBeCloseTo(40, 1);

    const pastStatuses = computeEvolutionStatuses({
      timeline: [{ date: '2026-09-18', bay_cat_fast_err: 40, raw_cat_fast_err: 40, global_total: 20 }],
      categories: fastInaccurateCat,
      focusCategory: fastInaccurateCat[0],
      subjectAggData: aggRes.current,
      targetScore: 80,
      hasGoalDate: true,
      daysToExam: 0,
      examStatus: 'past',
      studyDay: '2026-09-20',
    });

    const timeStatus = pastStatuses.find((s) => s.id === 'time');
    expect(timeStatus?.value).toBe('40s');
    expect(timeStatus?.tone).toBe('warning');
    expect(timeStatus?.statusText).toBe('Rápido, mas com baixa precisão');

    const examPast = pastStatuses.find((s) => s.id === 'exam');
    expect(examPast?.value).toBe('Encerrada');
    expect(examPast?.tone).toBe('warning');

    const todayStatuses = computeEvolutionStatuses({
      timeline: [{ date: '2026-09-18', bay_cat_fast_err: 40, global_total: 20 }],
      categories: fastInaccurateCat,
      focusCategory: fastInaccurateCat[0],
      hasGoalDate: true,
      daysToExam: 0,
      examStatus: 'today',
      studyDay: '2026-09-20',
    });
    expect(todayStatuses.find((s) => s.id === 'exam')?.value).toBe('0 dias');
    expect(todayStatuses.find((s) => s.id === 'exam')?.tone).toBe('critical');
  });

  it('DisciplinaCard ignora manual-error-notebook no fallback da nota bruta e exibe badge explícito de status e P0', () => {
    const cat = {
      id: 'c_adm',
      name: 'Direito Administrativo',
      color: '#10b981',
      simuladoStats: {
        history: [
          { date: '2026-09-15', total: 20, correct: 17, score: 85 },
          { date: '2026-09-19', total: 30, correct: 3, score: 10, source: 'manual-error-notebook' },
        ],
      },
    };

    render(
      <DisciplinaCard
        cat={cat}
        level={85}
        metrics={null}
        target={80}
        unit="%"
        studyDay="2026-09-20"
        isZeroWeight
      />
    );

    expect(screen.getByText('Na meta')).toBeTruthy();
    expect(screen.getByText('P0')).toBeTruthy();
    expect(screen.getByText('85%')).toBeTruthy();
    expect(screen.queryByText('10%')).toBeNull();
  });

  it('EvolutionChart agrupa status por escopo, salta do status para o gráfico correspondente, limpa filtros e exibe seções e precisão real', () => {
    useAppStore.setState({
      appState: {
        activeId: 'c_org_test',
        contests: {
          c_org_test: {
            mcWeights: {},
            mcEqualWeights: true,
            historicalCutoffs: [],
          },
        },
      },
    });

    const sampleCats = [
      {
        id: 'c1',
        name: 'Direito Constitucional',
        color: '#3b82f6',
        weight: 2,
        simuladoStats: {
          history: [
            { date: '2026-09-05', total: 20, correct: 14, score: 70 },
            { date: '2026-09-18', total: 20, correct: 17, score: 85 },
          ],
        },
      },
      {
        id: 'c2',
        name: 'Português',
        color: '#ef4444',
        weight: 2,
        simuladoStats: {
          history: [
            { date: '2026-09-10', total: 20, correct: 10, score: 50 },
            { date: '2026-09-19', total: 20, correct: 11, score: 55 },
          ],
        },
      },
    ];

    render(
      <MemoryRouter>
        <EvolutionChart
          categories={sampleCats}
          targetScore={80}
          studyDay="2026-09-20"
          goalDate="2026-08-01"
          minScore={0}
          maxScore={100}
          unit="%"
        />
      </MemoryRouter>
    );

    // 1. Grupos visuais claros de status: Panorama do Concurso vs Disciplina em Foco
    expect(screen.getByText('Panorama do Concurso')).toBeTruthy();
    expect(screen.getByText(/Disciplina em Foco:/i)).toBeTruthy();
    expect(screen.getByText('Encerrada')).toBeTruthy();

    // 2. Seções categorizadas na barra de 18 gráficos secundários + métricas reais no rodapé
    expect(screen.getAllByText('Desempenho & Assuntos').length).toBeGreaterThan(0);
    expect(screen.getByText('Projeções & Riscos')).toBeTruthy();
    expect(screen.getByText('Velocidade & Prova')).toBeTruthy();
    expect(screen.getByText('Psicometria & Fadiga')).toBeTruthy();
    expect(screen.getByText(/Base amostral:/i)).toBeTruthy();
    expect(screen.getByText(/Margem IC 95%:/i)).toBeTruthy();

    // 3. Clicar em um status abre o diagnóstico com botão de salto direto para o gráfico correspondente
    fireEvent.click(screen.getByRole('button', { name: /Matérias abaixo da meta/i }));
    const jumpBtn = screen.getByRole('button', { name: /Ver no gráfico: Raio-X de Assuntos/i });
    fireEvent.click(jumpBtn);

    const subtopicsTab = screen.getByRole('tab', { name: /Raio-X de Assuntos/i });
    expect(subtopicsTab.getAttribute('aria-selected')).toBe('true');

    // 4. Botão "Limpar filtros" aparece ao ativar janela ou foco e reseta ambos
    fireEvent.click(screen.getByRole('button', { name: '30d' }));
    fireEvent.click(screen.getByRole('button', { name: /Alternar para ver apenas matéria em foco/i }));
    const clearBtn = screen.getByRole('button', { name: /Limpar filtros/i });
    expect(clearBtn).toBeTruthy();
    fireEvent.click(clearBtn);
    expect(screen.queryByRole('button', { name: /Limpar filtros/i })).toBeNull();
  });
});
