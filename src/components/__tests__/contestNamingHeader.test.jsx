// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import Header from '../Header';
import {
  formatSmartContestTitle,
  getSmartContestTitleSuggestion,
  isPlaceholderContestName,
  normalizeContestNameInput,
} from '../../utils/contestNameHelper';
import { useAppStore } from '../../store/useAppStore';
import { useShallow } from 'zustand/react/shallow';

const initialStore = useAppStore.getState();

afterEach(() => {
  cleanup();
  useAppStore.setState(initialStore, true);
});

describe('Nomeação, formatação inteligente e seletor de concurso no Header', () => {
  it('formata títulos de concursos brasileiros preservando siglas, conectores e acentuação', () => {
    expect(formatSmartContestTitle('defensoria publica')).toBe('Defensoria Pública');
    expect(formatSmartContestTitle('defensoria   publica da uniao - dpu')).toBe('Defensoria Pública da União - DPU');
    expect(formatSmartContestTitle('tjsp escrevente tecnico judiciario')).toBe('TJSP Escrevente Técnico Judiciário');
    expect(formatSmartContestTitle('trf-1 analista administrativo')).toBe('TRF-1 Analista Administrativo');
    expect(formatSmartContestTitle('policia federal e prf')).toBe('Polícia Federal e PRF');
    expect(getSmartContestTitleSuggestion('Defensoria Pública')).toBeNull();
    expect(getSmartContestTitleSuggestion('defensoria publica')).toBe('Defensoria Pública');
    expect(isPlaceholderContestName('Novo Concurso')).toBe(true);
    expect(isPlaceholderContestName('Estudante')).toBe(true);
    expect(isPlaceholderContestName('Receita Federal')).toBe(false);
    expect(normalizeContestNameInput('  Auditor   Fiscal  ')).toBe('Auditor Fiscal');
  });

  it('convida a definir nome em concurso novo, exibe chips rápidos, suporta Enter/Esc e nunca deixa o cabeçalho vazio', () => {
    const onUpdateName = vi.fn();
    render(
      <Header
        user={{ name: 'Novo Concurso', avatar: '👤' }}
        contests={{ c1: 'Novo Concurso' }}
        activeContestId="c1"
        onUpdateName={onUpdateName}
      />
    );

    expect(screen.getAllByText('Definir nome do concurso...').length).toBeGreaterThan(0);

    // Clica para abrir edição: input começa limpo (sem obrigar apagar "Novo Concurso") e exibe sugestões rápidas
    fireEvent.click(screen.getByLabelText('Editar nome do concurso: Novo Concurso'));
    const inputs = screen.getAllByLabelText('Nome do concurso');
    const desktopInput = inputs[1] || inputs[0];
    expect(desktopInput.value).toBe('');
    expect(screen.getByText('Defensoria Pública')).toBeTruthy();

    // Se clicar fora com campo vazio, não apaga o nome nem chama onUpdateName('')
    fireEvent.mouseDown(document.body);
    expect(onUpdateName).not.toHaveBeenCalled();
    expect(screen.getAllByText('Definir nome do concurso...').length).toBeGreaterThan(0);

    // Seleciona um chip rápido com 1 clique
    fireEvent.click(screen.getByLabelText('Editar nome do concurso: Novo Concurso'));
    fireEvent.click(screen.getByText('Polícia Federal'));
    expect(onUpdateName).toHaveBeenCalledWith('Polícia Federal');
  });

  it('oferece padronização inteligente Aa para nomes em minúsculas e permite criar/trocar concurso pelo Header', () => {
    const onUpdateName = vi.fn();
    const onSwitchContest = vi.fn();

    function ConnectedHeader() {
      const activeId = useAppStore(s => s.appState.activeId);
      const contests = useAppStore(useShallow(s => {
        const map = {};
        for (const [k, v] of Object.entries(s.appState.contests)) {
          map[k] = v.contestName || v.name || 'Novo Concurso';
        }
        return map;
      }));
      const user = useAppStore(s => s.appState.contests[activeId]?.user);
      const updateUserName = useAppStore(s => s.updateUserName);
      const createNewContest = useAppStore(s => s.createNewContest);
      const switchContest = useAppStore(s => s.switchContest);
      return (
        <Header
          user={user}
          contests={contests}
          activeContestId={activeId}
          onUpdateName={(val) => {
            onUpdateName(val);
            updateUserName(val);
          }}
          onCreateContest={createNewContest}
          onSwitchContest={(id) => {
            onSwitchContest(id);
            switchContest(id);
          }}
        />
      );
    }

    useAppStore.setState(s => ({
      appState: {
        ...s.appState,
        activeId: 'c-dpe',
        contests: {
          'c-dpe': { id: 'c-dpe', contestName: 'defensoria publica', name: 'defensoria publica', user: { name: 'defensoria publica' }, categories: [] },
          'c-oab': { id: 'c-oab', contestName: 'OAB XLII', name: 'OAB XLII', user: { name: 'OAB XLII' }, categories: [] },
        },
      },
    }));

    render(<ConnectedHeader />);

    // Botão Aa visível quando o nome salvo está todo em minúsculas / sem acento
    fireEvent.click(screen.getByTitle('Padronizar escrita para "Defensoria Pública"'));
    expect(onUpdateName).toHaveBeenCalledWith('Defensoria Pública');
    expect(useAppStore.getState().appState.contests['c-dpe'].contestName).toBe('Defensoria Pública');

    // Abre seletor de concursos no Header e cria um novo concurso -> entra direto em modo de edição!
    fireEvent.click(screen.getByLabelText('Alternar entre concursos'));
    expect(screen.getByText('OAB XLII')).toBeTruthy();
    fireEvent.click(screen.getByText('Criar Novo Concurso'));

    const activeAfterCreate = useAppStore.getState().appState.activeId;
    expect(activeAfterCreate).not.toBe('c-dpe');

    // Já está em modo de edição para o novo concurso recém-criado
    const inputs = screen.getAllByLabelText('Nome do concurso');
    const desktopInput = inputs[1] || inputs[0];
    fireEvent.change(desktopInput, { target: { value: 'receita   federal' } });
    fireEvent.keyDown(desktopInput, { key: 'Enter' });

    expect(useAppStore.getState().appState.contests[activeAfterCreate].contestName).toBe('receita federal');
  });
});
