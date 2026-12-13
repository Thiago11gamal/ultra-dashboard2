import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, renderHook } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import EvolutionChart from '../../../EvolutionChart';
import { DisciplinaCard } from '../DisciplinaCard';
import { computeEvolutionStatuses } from '../../../../utils/evolutionStatus';
import { generateEvolutionInsights } from '../../../../engine/insightGenerator';
import { sanitizeEvolutionUiPrefs } from '../../../../utils/evolutionUiPrefs';
import { useChartData } from '../../../../hooks/useChartData';
import { useSubjectAggData } from '../../../../hooks/useSubjectAggData';
import { useAppStore } from '../../../../store/useAppStore';

// Mock Recharts ResponsiveContainer for deterministic JSDOM rendering
vi.mock('recharts', async () => {
  const actual = await vi.importActual('recharts');
  return {
    ...actual,
    ResponsiveContainer: ({ children }) => (
      <div style={{ width: 800, height: 360 }}>{children}</div>
    ),
  };
});

function LocationProbe({ label }) {
  const loc = useLocation();
  return (
    <div data-testid="nav-probe">
      <span>{label}:{loc.pathname}</span>
      <span data-testid="nav-state">{JSON.stringify(loc.state || {})}</span>
    </div>
  );
}

describe('Evolution Menu - Organization, Scope Clarity & 7 High-Impact Improvements', () => {
  afterEach(() => {
    cleanup();
  });

  it('exclui matérias P0 (peso 0) de Matérias abaixo da meta, globalMetrics, useSubjectAggData e insightGenerator, e calcula Domínio global', () => {
    const categories = [
      {
        id: 'cat_const',
        name: 'Direito Constitucional',
        weight: 2,
        simuladoStats: {
          history: [
            {
              date: '2026-09-15',
              total: 20,
              correct: 18,
              score: 90,
              timeSpent: 1200,
              topics: [{ name: 'Controle de Constitucionalidade', total: 20, correct: 18, score: 90 }],
            },
          ],
        },
      },
      {
        id: 'cat_p0',
        name: 'Espanhol Opcional',
        weight: 0,
        simuladoStats: {
          history: [
            {
              date: '2026-09-15',
              total: 20,
              correct: 4,
              score: 20,
              timeSpent: 1800,
              topics: [{ name: 'Verbos Irregulares P0', total: 20, correct: 4, score: 20 }],
            },
          ],
        },
      },
    ];

    const mcWeights = { cat_const: 1, cat_p0: 0 };
    const { result: chartRes } = renderHook(() =>
      useChartData(categories, mcWeights, 100, 0, '2026-09-20')
    );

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

    // Novo status: Domínio global ponderado
    const globalLevelStatus = statuses.find((s) => s.id === 'global-level');
    expect(globalLevelStatus).toBeDefined();
    expect(globalLevelStatus?.scope).toBe('global');
    expect(globalLevelStatus?.tone).toBe('success');

    // insightGenerator também deve ignorar o subtópico da matéria P0 no diagnóstico global
    const subInsight = generateEvolutionInsights({
      timeline: chartRes.current.timeline,
      filteredChartData: chartRes.current.timeline,
      focusCategory: categories[0],
      activeEngine: 'subtopics',
      categories,
      mcWeights,
      targetScore: 80,
      studyDay: '2026-09-20',
    });
    expect(subInsight.text).not.toContain('Verbos Irregulares P0');
    expect(subInsight.type).toBe('success');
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
              source: 'manual-error-notebook',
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

  it('DisciplinaCard ignora manual-error-notebook, exibe status/P0/Peso% e evolutionUiPrefs sanitiza favoritos e ordenação', () => {
    const prefs = sanitizeEvolutionUiPrefs({
      disciplineSort: 'weight',
      pinnedEngines: ['irt_psychometric', 'invalid_engine', 'irt_psychometric'],
      engineGroup: 'favorites',
    });
    expect(prefs.disciplineSort).toBe('weight');
    expect(prefs.pinnedEngines).toEqual(['irt_psychometric']);
    expect(prefs.engineGroup).toBe('favorites');

    const emptyFavPrefs = sanitizeEvolutionUiPrefs({
      pinnedEngines: [],
      engineGroup: 'favorites',
    });
    expect(emptyFavPrefs.engineGroup).toBe('all');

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
        weightSharePct={35}
      />
    );

    expect(screen.getByText('Na meta')).toBeTruthy();
    expect(screen.getByText('P0')).toBeTruthy();
    expect(screen.getByText(/Peso 35%/i)).toBeTruthy();
    expect(screen.getByText('85%')).toBeTruthy();
    expect(screen.queryByText('10%')).toBeNull();
  });

  it('EvolutionChart ordena disciplinas por risco, foca clicando no Mapa de Calor, fixa favoritos, filtra por busca e atualiza data da prova inline', () => {
    const onUpdateGoalDate = vi.fn();
    useAppStore.setState({
      appState: {
        activeId: 'c_org_test',
        contests: {
          c_org_test: {
            mcWeights: { c_safe: 1, c_crit: 4 },
            mcEqualWeights: false,
            historicalCutoffs: [],
            user: { goalDate: '2026-08-01' },
          },
        },
      },
    });

    const sampleCats = [
      {
        id: 'c_safe',
        name: 'Informática Básica',
        color: '#3b82f6',
        weight: 1,
        simuladoStats: {
          history: [
            { date: '2026-09-05', total: 100, correct: 90, score: 90 },
            { date: '2026-09-18', total: 100, correct: 92, score: 92 },
          ],
        },
      },
      {
        id: 'c_crit',
        name: 'Direito Penal Crítico',
        color: '#ef4444',
        weight: 4,
        simuladoStats: {
          history: [
            {
              date: '2026-09-10',
              total: 20,
              correct: 8,
              score: 40,
              topics: [{ name: 'Teoria do Crime', total: 20, correct: 8, score: 40 }],
            },
            {
              date: '2026-09-19',
              total: 20,
              correct: 9,
              score: 45,
              topics: [{ name: 'Teoria do Crime', total: 20, correct: 9, score: 45 }],
            },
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
          onUpdateGoalDate={onUpdateGoalDate}
          minScore={0}
          maxScore={100}
          unit="%"
        />
      </MemoryRouter>
    );

    // 1. Ordenação padrão por Maior Risco coloca Direito Penal Crítico (peso 4, nota ~45%) antes de Informática Básica (volume maior, mas já em 92%)
    const cardButtons = screen.getAllByRole('button', { name: /Focar na disciplina/i });
    expect(cardButtons[0].getAttribute('aria-label')).toContain('Direito Penal Crítico');
    expect(cardButtons[1].getAttribute('aria-label')).toContain('Informática Básica');

    // Mudar ordenação para Maior volume inverte a ordem (Informática tem 200q vs 40q)
    fireEvent.change(screen.getByLabelText('Ordenar disciplinas'), { target: { value: 'volume' } });
    const reorderedCards = screen.getAllByRole('button', { name: /Focar na disciplina/i });
    expect(reorderedCards[0].getAttribute('aria-label')).toContain('Informática Básica');

    // 2. Clique direto na linha do Mapa de Calor foca "Direito Penal Crítico"
    fireEvent.click(screen.getByRole('button', { name: /Selecionar foco no mapa: Direito Penal Crítico/i }));
    expect(screen.getByText(/Disciplina em Foco: Direito Penal Crítico/i)).toBeTruthy();

    // 3. Fixar análise nos favoritos cria o grupo "★ Fixadas" e destaca no topo
    fireEvent.click(screen.getByRole('button', { name: /Fixar análise nos favoritos/i }));
    expect(screen.getByRole('button', { name: /★ Fixadas/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Desafixar análise dos favoritos/i })).toBeTruthy();

    // 4. Busca rápida filtra os 18 gráficos instantaneamente
    const searchInput = screen.getByLabelText('Buscar análise secundária');
    fireEvent.change(searchInput, { target: { value: 'TRI' } });
    expect(screen.getByRole('tab', { name: /TRI & Chute/i })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /Ritmo de Prova/i })).toBeNull();
    fireEvent.click(screen.getByLabelText('Limpar busca de análise'));
    expect(screen.getByRole('tab', { name: /Ritmo de Prova/i })).toBeTruthy();

    // 5. Edição inline da data da prova direto no diagnóstico de "Tempo até a prova"
    fireEvent.click(screen.getByRole('button', { name: /Tempo até a prova/i }));
    const dateInput = screen.getByLabelText('Definir data da prova');
    fireEvent.change(dateInput, { target: { value: '2026-12-15' } });
    fireEvent.click(screen.getByRole('button', { name: /Salvar data/i }));
    expect(onUpdateGoalDate).toHaveBeenCalledWith('2026-12-15');
  });

  it('conecta gargalos de assuntos diretamente a treino focado em /simulados com focusDrill', () => {
    const sampleCats = [
      {
        id: 'c_penal',
        name: 'Direito Penal',
        color: '#ef4444',
        weight: 2,
        simuladoStats: {
          history: [
            {
              date: '2026-09-18',
              total: 20,
              correct: 8,
              score: 40,
              topics: [{ name: 'Tipicidade Penal', total: 20, correct: 8, score: 40 }],
            },
          ],
        },
      },
    ];

    render(
      <MemoryRouter initialEntries={['/evolucao']}>
        <Routes>
          <Route
            path="/evolucao"
            element={
              <EvolutionChart
                categories={sampleCats}
                targetScore={80}
                studyDay="2026-09-20"
                minScore={0}
                maxScore={100}
                unit="%"
              />
            }
          />
          <Route path="/simulados" element={<LocationProbe label="SIMULADOS" />} />
        </Routes>
      </MemoryRouter>
    );

    // Abre Raio-X de Assuntos e clica em "Treinar gargalo: Tipicidade Penal"
    fireEvent.click(screen.getByRole('tab', { name: /Raio-X de Assuntos/i }));
    const drillBtn = screen.getByRole('button', {
      name: /Treinar gargalo: Tipicidade Penal \(40%\)/i,
    });
    fireEvent.click(drillBtn);

    expect(screen.getByTestId('nav-probe').textContent).toContain('SIMULADOS:/simulados');
    const navState = JSON.parse(screen.getByTestId('nav-state').textContent);
    expect(navState.focusDrill).toEqual({
      categoryId: 'c_penal',
      subject: 'Direito Penal',
      topic: 'Tipicidade Penal',
    });
  });
});
