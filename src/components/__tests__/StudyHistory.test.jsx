import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeContest } from '../../store/schemas';
import { getAppTimezone, setAppTimezone } from '../../utils/dateHelper';
import StudyHistory from '../StudyHistory';
import Sessions from '../../pages/Sessions';
import Activity from '../../pages/Activity';
import { useAppStore } from '../../store/useAppStore';

describe('histórico semanal das sessões', () => {
  const previousTimezone = getAppTimezone();
  const initialState = useAppStore.getState().appState;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T17:00:00Z'));
    setAppTimezone('America/Manaus');
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState({ appState: initialState });
    setAppTimezone(previousTimezone);
    vi.useRealTimers();
  });

  it('mostra o mesmo tempo líquido em Atividade e Sessões e mantém a exclusão vinculada ao concurso', () => {
    const date = '2026-12-13';
    const data = {
      studyLogs: [
        { id: 'log', date, minutes: 25, subject: 'Direito' },
        { id: 'avulso', date, minutes: 15, subject: 'Inglês' },
        { id: 'fc', date, type: 'flashcard', minutes: 10 },
      ],
      studySessions: [
        { id: 'sessao', date, duration: 25, logReferenceId: 'log', studyMode: 'teoria' },
        { id: 'importada', date, minutos: 10, categoryId: 0, studyMode: 'questoes' },
        { id: 'futura', date: '2026-12-14', duration: 30 },
        { id: 'sem-dia', duration: 30 },
      ],
      categories: [{ id: '0', name: 'Português' }],
    };
    const contests = { a: data, b: { studySessions: [{ id: 'sessao', date, duration: 20 }] } };
    useAppStore.setState({ appState: { ...initialState, activeId: 'a', contests } });
    const activity = render(<Activity />);
    expect(screen.getByRole('gridcell', { name: /13 de dezembro: 50 minutos estudados/i })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Filtrar mapa de atividade por modalidade'), { target: { value: 'questoes' } });
    expect(screen.getByRole('gridcell', { name: /13 de dezembro: 10 minutos estudados/i })).toBeTruthy();
    activity.unmount();

    render(<Sessions />);
    expect(screen.getByText('Sessões da Semana (3)')).toBeTruthy();
    expect(screen.getAllByText('0h50').length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText('Português')).toBeTruthy();
    expect(screen.getByText('Inglês')).toBeTruthy();
    expect(screen.getAllByTitle('Excluir Sessão')).toHaveLength(2);
    fireEvent.click(screen.getAllByTitle('Excluir Sessão')[0]);
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => useAppStore.setState({ appState: { ...initialState, activeId: 'b', contests } }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Sessões da Semana (1)')).toBeTruthy();
  });

  it('usa o dia registrado para localizar, ordenar e exibir sessões antigas', () => {
    const contest = sanitizeContest({ studySessions: {
      first: { id: '1', date: '2026-12-11', duration: 20, taskTitle: 'Somente data' },
      second: { id: '2', createdAt: '2026-12-13T03:30:00Z', duration: 30, taskTitle: 'Sábado à noite' },
      third: { id: '3', timestamp: '2026-12-12T14:15:00Z', duration: 10, taskTitle: 'Sábado de manhã' }
    } });
    render(<StudyHistory mode="sessions" studySessions={contest.studySessions} />);

    fireEvent.click(screen.getByRole('button', { name: 'Semana 1' }));
    expect(screen.getByText('Sessões da Semana (3)')).toBeTruthy();
    expect(screen.getAllByText(/^(Sábado à noite|Sábado de manhã|Somente data)$/).map(node => node.textContent))
      .toEqual(['Sábado à noite', 'Sábado de manhã', 'Somente data']);
    expect(screen.getByText('12/12 · 23:30')).toBeTruthy();
    expect(screen.getByText('12/12 · 10:15')).toBeTruthy();
    expect(screen.getByText('11/12', { selector: 'time' })).toBeTruthy();
    expect(screen.getByText('Semana selecionada')).toBeTruthy();
  });

  it('permite consultar sessões com mais de oito semanas e voltar à semana atual', () => {
    render(<StudyHistory mode="sessions" studySessions={[
      { id: 'antiga', startTime: '2026-10-12T16:00:00Z', duration: 25, taskTitle: 'Primeira revisão' },
      { id: 'atual', startTime: '2026-12-13T16:00:00Z', duration: 25, taskTitle: 'Revisão de hoje' }
    ]} />);

    fireEvent.click(screen.getByRole('button', { name: 'Semanas anteriores' }));
    fireEvent.click(screen.getByRole('button', { name: 'Semana 1' }));
    expect(screen.getByText('Primeira revisão')).toBeTruthy();
    expect(screen.queryByText('Revisão de hoje')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Semanas mais recentes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Semana Atual' }));
    expect(screen.getByText('Revisão de hoje')).toBeTruthy();
  });

  it('limita o número de botões e ajusta a semana quando o histórico fica mais curto', () => {
    const recent = { id: 'nova', startTime: '2026-12-13T16:00:00Z', duration: 10, taskTitle: 'Atual' };
    const { rerender } = render(<StudyHistory mode="sessions" studySessions={[
      { id: 'antiga', startTime: '1970-01-01', duration: 10 },
      recent
    ]} />);
    expect(screen.getAllByRole('button', { name: /^Semana (Atual|\d+)$/ })).toHaveLength(8);
    fireEvent.click(screen.getByRole('button', { name: 'Semanas anteriores' }));

    rerender(<StudyHistory mode="sessions" studySessions={[recent]} />);
    expect(screen.getByRole('button', { name: 'Semana Atual' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Atual')).toBeTruthy();
  });
});
