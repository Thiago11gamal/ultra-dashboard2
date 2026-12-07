// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import {
  mergeAppStatePure,
  mergeContestPayloadPure,
  mergeStudyNotesPure,
  reconcileUndoState,
  safeguardContest,
  stateStringForSync,
} from '../cloudSyncMerge';
import { clearClientSessionKeys } from '../storageSafe';
import { secureLogout } from '../../services/firebase';
import { useAppStore } from '../../store/useAppStore';
import { createTrashSlice } from '../../store/slices/createTrashSlice';
import { _urgencyCache, cacheSet } from '../coachCaches';
import CommandPaletteModal from '../../components/CommandPaletteModal';
import Notes from '../../pages/Notes';
import Simulados from '../../pages/Simulados';
import { resolveReturnPath } from '../pomodoroHelpers';

vi.mock('../../components/ai/AIGeneratedSimulado', () => ({ default: () => null }));
vi.mock('../../components/StudyHistory', () => ({ default: () => null }));
vi.mock('../../components/ai/ErrorNotebook', () => ({ default: () => null }));

function LocationProbe() {
  const loc = useLocation();
  return (
    <div
      data-testid="loc-probe"
      data-from={loc.state?.from || ''}
    >
      {`${loc.pathname}${loc.search}`}
    </div>
  );
}

describe('Menu & Data Integration Audit Fixes', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    _urgencyCache.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('1. Cloud Sync: studyNotes + deletedStudyNoteIds + fingerprint + safeguard', () => {
    it('merges offline local notes and cloud notes without overwriting and respects tombstones', () => {
      const localContest = {
        lastUpdated: '2026-11-28T12:00:00.000Z',
        categories: [],
        studyNotes: [
          {
            id: 'note-local-only',
            title: 'Controle Difuso',
            subject: 'Direito Constitucional',
            content: 'Resumo criado no dispositivo A',
            createdAt: '2026-11-28T11:50:00.000Z',
            updatedAt: '2026-11-28T11:50:00.000Z',
          },
          {
            id: 'note-shared',
            title: 'Atos Administrativos',
            subject: 'Direito Administrativo',
            content: 'Versão antiga local',
            createdAt: '2026-11-20T10:00:00.000Z',
            updatedAt: '2026-11-20T10:00:00.000Z',
          },
        ],
        deletedStudyNoteIds: [
          { id: 'note-deleted-locally', deletedAt: '2026-11-28T11:55:00.000Z' },
        ],
      };

      const cloudContest = {
        lastUpdated: '2026-11-28T11:30:00.000Z',
        categories: [],
        studyNotes: [
          {
            id: 'note-cloud-only',
            title: 'Licitações (Lei 14.133)',
            subject: 'Direito Administrativo',
            content: 'Resumo criado em outro dispositivo',
            createdAt: '2026-11-28T11:00:00.000Z',
            updatedAt: '2026-11-28T11:00:00.000Z',
          },
          {
            id: 'note-shared',
            title: 'Atos Administrativos',
            subject: 'Direito Administrativo',
            content: 'Versão editada mais recente na nuvem',
            createdAt: '2026-11-20T10:00:00.000Z',
            updatedAt: '2026-11-28T11:25:00.000Z',
          },
          {
            id: 'note-deleted-locally',
            title: 'Resumo Obsoleto',
            subject: 'Português',
            content: 'Não deve ressuscitar',
            createdAt: '2026-11-25T09:00:00.000Z',
            updatedAt: '2026-11-25T09:00:00.000Z',
          },
        ],
      };

      // preferCloudBase = false (local contest has newer lastUpdated)
      const merged = mergeContestPayloadPure(localContest, cloudContest, false, [], 'c1');

      expect(merged.studyNotes.map((n) => n.id)).toEqual([
        'note-local-only',
        'note-shared',
        'note-cloud-only',
      ]);
      expect(merged.studyNotes.find((n) => n.id === 'note-shared')?.content).toBe(
        'Versão editada mais recente na nuvem'
      );
      expect(merged.studyNotes.some((n) => n.id === 'note-deleted-locally')).toBe(false);
      expect(merged.deletedStudyNoteIds).toHaveLength(1);
      expect(merged.deletedStudyNoteIds[0].id).toBe('note-deleted-locally');
    });

    it('keeps a study_note restored from Trash alive even when cloud still holds an older tombstone', () => {
      const state = {
        appState: {
          activeId: 'c1',
          version: 1,
          trash: [],
          contests: {
            c1: {
              id: 'c1',
              studyNotes: [],
              deletedStudyNoteIds: [{ id: 'n-restore', deletedAt: '2026-10-01T10:00:00.000Z' }],
            },
          },
        },
      };
      const set = (updater) => updater(state);
      const trashSlice = createTrashSlice(set);

      trashSlice.archiveToTrash({
        id: 'tr-note-1',
        type: 'study_note',
        contestId: 'c1',
        data: {
          id: 'n-restore',
          title: 'Poderes Administrativos',
          subject: 'Direito Administrativo',
          content: 'Conteúdo importante',
          createdAt: '2026-09-15T10:00:00.000Z',
          updatedAt: '2026-09-15T10:00:00.000Z',
        },
      });

      trashSlice.restoreFromTrash('tr-note-1');

      const restoredContest = state.appState.contests.c1;
      expect(restoredContest.studyNotes).toHaveLength(1);

      const staleCloud = {
        studyNotes: [],
        deletedStudyNoteIds: [{ id: 'n-restore', deletedAt: '2026-10-01T10:00:00.000Z' }],
      };
      const syncedNotes = mergeStudyNotesPure(
        restoredContest.studyNotes,
        staleCloud.studyNotes,
        staleCloud.deletedStudyNoteIds,
        { preferCloudBase: true }
      );
      expect(syncedNotes).toHaveLength(1);
      expect(syncedNotes[0].id).toBe('n-restore');
    });

    it('tracks studyNotes, deletedStudyNoteIds and studySessions in stateStringForSync and caps >300 notes', () => {
      const baseState = {
        activeId: 'c1',
        version: 1,
        lastUpdated: '2026-11-28T10:00:00.000Z',
        contests: {
          c1: {
            contestName: 'TCU',
            categories: [],
            studyNotes: [{ id: 'n1', title: 'Resumo A', updatedAt: '2026-11-28T10:00:00.000Z' }],
            deletedStudyNoteIds: [],
            studySessions: [],
          },
        },
      };

      const fp1 = stateStringForSync(baseState);
      const fp2 = stateStringForSync({
        ...baseState,
        contests: {
          c1: {
            ...baseState.contests.c1,
            studyNotes: [
              { id: 'n1', title: 'Resumo A', updatedAt: '2026-11-28T10:05:00.000Z' },
              { id: 'n2', title: 'Resumo B', updatedAt: '2026-11-28T10:06:00.000Z' },
            ],
          },
        },
      });
      const fp3 = stateStringForSync({
        ...baseState,
        contests: {
          c1: {
            ...baseState.contests.c1,
            studySessions: [{ id: 's1', duration: 25 }],
          },
        },
      });

      expect(fp2).not.toBe(fp1);
      expect(fp3).not.toBe(fp1);

      const manyNotes = Array.from({ length: 310 }, (_, idx) => ({
        id: `n-${idx}`,
        title: `Nota ${idx}`,
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, idx)).toISOString(),
      }));
      const safe = safeguardContest({ categories: [], studyNotes: manyNotes });
      expect(safe.studyNotes).toHaveLength(300);
      expect(safe.studyNotes[0].id).toBe('n-309');
    });

    it('caps real simulations and error-notebook rows independently before cloud sync', () => {
      const rows = [
        ...Array.from({ length: 350 }, (_, idx) => ({ id: `real-${idx}` })),
        ...Array.from({ length: 250 }, (_, idx) => ({
          id: `error-${idx}`,
          source: 'manual-error-notebook',
        })),
      ];

      const safeRows = safeguardContest({ categories: [], simuladoRows: rows }).simuladoRows;

      expect(safeRows.filter(row => row.source !== 'manual-error-notebook')).toHaveLength(300);
      expect(safeRows.filter(row => row.source === 'manual-error-notebook')).toHaveLength(200);
      expect(safeRows.some(row => row.id === 'real-349')).toBe(true);
      expect(safeRows.some(row => row.id === 'error-249')).toBe(true);
    });

    it('keeps restored contests and items newer than already-synced tombstones after undo', () => {
      const preUndo = {
        activeId: 'c1',
        version: 3,
        deletedContestIds: [{ contestId: 'c2', deletedAt: '2026-11-28T12:00:00.000Z' }],
        contests: {
          c1: {
            studyNotes: [],
            deletedStudyNoteIds: [{ id: 'n1', deletedAt: '2026-11-28T12:00:00.000Z' }],
          },
        },
      };
      const postUndo = {
        ...preUndo,
        contests: {
          c1: {
            ...preUndo.contests.c1,
            studyNotes: [{ id: 'n1', title: 'Restaurada', createdAt: '2026-11-20T12:00:00.000Z' }],
          },
          c2: { contestName: 'Restaurado', lastUpdated: '2026-11-20T12:00:00.000Z', categories: [] },
        },
      };

      const reconciled = reconcileUndoState(preUndo, postUndo, '2026-11-29T12:00:00.000Z');

      expect(reconciled.deletedContestIds).toEqual([]);
      expect(Date.parse(reconciled.contests.c2.lastUpdated)).toBeGreaterThan(Date.parse('2026-11-28T12:00:00.000Z'));
      expect(reconciled.contests.c1.deletedStudyNoteIds).toEqual([]);
      expect(Date.parse(reconciled.contests.c1.studyNotes[0].updatedAt)).toBeGreaterThan(Date.parse('2026-11-28T12:00:00.000Z'));
    });

    it('dismisses undone trash entries so cloud sync does not re-import ghost trash items, and stamps cards on deck restore', () => {
      const preUndo = {
        activeId: 'c1',
        version: 4,
        trash: [
          {
            id: 'tr-undone-note',
            type: 'study_note',
            contestId: 'c1',
            deletedAt: '2026-11-28T12:00:00.000Z',
            data: { id: 'n1', title: 'Nota Desfeita' },
          },
        ],
        contests: { c1: { studyNotes: [] } },
      };
      const postUndo = {
        activeId: 'c1',
        version: 3,
        trash: [],
        contests: {
          c1: { studyNotes: [{ id: 'n1', title: 'Nota Desfeita', createdAt: '2026-11-20T12:00:00.000Z' }] },
        },
      };

      const reconciled = reconcileUndoState(preUndo, postUndo, '2026-11-29T12:00:00.000Z');
      expect(reconciled.dismissedTrashIds).toContain('tr-undone-note');

      const mergedWithStaleCloud = mergeAppStatePure(reconciled, {
        activeId: 'c1',
        version: 4,
        lastUpdated: '2026-11-28T12:00:05.000Z',
        trash: preUndo.trash,
        contests: { c1: { studyNotes: [] } },
      });
      expect(mergedWithStaleCloud.trash).toHaveLength(0);

      // Individual flashcard_deck restore stamps cards and clears deletedFlashcardCardIds
      const trashState = {
        appState: {
          activeId: 'c1',
          version: 1,
          trash: [
            {
              id: 'tr-deck-1',
              type: 'flashcard_deck',
              contestId: 'c1',
              deletedAt: '2026-11-28T12:00:00.000Z',
              data: {
                id: 'deck-1',
                name: 'Penal',
                cards: [{ id: 'card-1', front: 'P1', back: 'R1', updatedAt: '2026-11-01T00:00:00.000Z' }],
              },
            },
          ],
          contests: {
            c1: {
              id: 'c1',
              flashcardDecks: [],
              deletedFlashcardDeckIds: [{ id: 'deck-1', deletedAt: '2026-11-28T12:00:00.000Z' }],
              deletedFlashcardCardIds: [{ id: 'card-1', deletedAt: '2026-11-28T12:00:00.000Z' }],
            },
          },
        },
      };
      const slice = createTrashSlice((updater) => updater(trashState));
      slice.restoreFromTrash('tr-deck-1');

      const restoredContest = trashState.appState.contests.c1;
      expect(restoredContest.deletedFlashcardCardIds).toEqual([]);
      expect(Date.parse(restoredContest.flashcardDecks[0].cards[0].updatedAt)).toBeGreaterThan(
        Date.parse('2026-11-28T12:00:00.000Z')
      );

      const mergedContest = mergeContestPayloadPure(
        restoredContest,
        {
          flashcardDecks: [],
          deletedFlashcardDeckIds: [{ id: 'deck-1', deletedAt: '2026-11-28T12:00:00.000Z' }],
          deletedFlashcardCardIds: [{ id: 'card-1', deletedAt: '2026-11-28T12:00:00.000Z' }],
        },
        true
      );
      expect(mergedContest.flashcardDecks).toHaveLength(1);
      expect(mergedContest.flashcardDecks[0].cards).toHaveLength(1);
    });
  });

  describe('2. Category Slice: safelyMergeDuplicates migrates all cross-menu entities', () => {
    it('migrates studyNotes, flashcardDecks, agenda and active Pomodoro references to primary category', () => {
      const store = useAppStore.getState();
      store.setAppState({
        activeId: 'c1',
        version: 1,
        pomodoro: {
          isRunning: false,
          activeSubject: {
            categoryId: 'cat-dup',
            category: 'direito constitucional',
            taskId: 't2',
            task: 'Direitos Fundamentais',
          },
          neuralQueue: [{ id: 't2', categoryId: 'cat-dup', catId: 'cat-dup' }],
        },
        contests: {
          c1: {
            contestName: 'Audit Merge',
            categories: [
              {
                id: 'cat-primary',
                name: 'Direito Constitucional',
                tasks: [{ id: 't1', title: 'Poder Constituinte' }],
              },
              {
                id: 'cat-dup',
                name: 'direito constitucional',
                tasks: [{ id: 't2', title: 'Direitos Fundamentais' }],
              },
            ],
            studyNotes: [
              { id: 'note-1', categoryId: 'cat-dup', subject: 'direito constitucional', title: 'Art. 5º' },
            ],
            flashcardDecks: [
              { id: 'deck-1', categoryId: 'cat-dup', subject: 'direito constitucional', title: 'Remédios', cards: [] },
            ],
            agenda: [
              { id: 'ag-1', categoryId: 'cat-dup', subject: 'direito constitucional', date: '2026-11-28', title: 'Bloco' },
            ],
          },
        },
      });

      cacheSet(_urgencyCache, 80, 'stale-key', { urgencyScore: 50 });
      useAppStore.getState().safelyMergeDuplicates();

      const nextState = useAppStore.getState().appState;
      const c1 = nextState.contests.c1;

      expect(c1.categories).toHaveLength(1);
      expect(c1.categories[0].id).toBe('cat-primary');
      expect(c1.studyNotes[0].categoryId).toBe('cat-primary');
      expect(c1.studyNotes[0].subject).toBe('Direito Constitucional');
      expect(c1.flashcardDecks[0].categoryId).toBe('cat-primary');
      expect(c1.flashcardDecks[0].subject).toBe('Direito Constitucional');
      expect(c1.agenda[0].categoryId).toBe('cat-primary');
      expect(c1.agenda[0].subject).toBe('Direito Constitucional');
      expect(nextState.pomodoro.activeSubject.categoryId).toBe('cat-primary');
      expect(nextState.pomodoro.activeSubject.category).toBe('Direito Constitucional');
      expect(nextState.pomodoro.neuralQueue[0].categoryId).toBe('cat-primary');
      expect(_urgencyCache.size).toBe(0);
    });
  });

  describe('3. Notes page keeps mapped study notes intact', () => {
    it('preserves sibling notes and clears categoryId when a note is moved to Geral', () => {
      const prevState = useAppStore.getState();
      useAppStore.setState({
        ...prevState,
        appState: {
          ...(prevState.appState || {}),
          activeId: 'c-notes-map',
          contests: {
            'c-notes-map': {
              contestName: 'Notas',
              categories: [{ id: 'cat-port', name: 'Português', tasks: [] }],
              studyNotes: {
                0: { id: 'n1', title: 'Resumo A', subject: 'Português', categoryId: 'cat-port', content: 'Texto A' },
                1: { id: 'n2', title: 'Resumo B', subject: 'Português', categoryId: 'cat-port', content: 'Texto B' },
              },
            },
          },
        },
      });

      const { getByText, getAllByTitle, getByDisplayValue, unmount } = render(
        <MemoryRouter>
          <Notes />
        </MemoryRouter>
      );

      fireEvent.click(getByText(/Caderno de Resumos/));
      fireEvent.click(getAllByTitle('Editar resumo')[0]);
      fireEvent.change(getByDisplayValue('Português'), { target: { value: 'Geral' } });
      fireEvent.click(getByText('Salvar Resumo'));

      const notes = useAppStore.getState().appState.contests['c-notes-map'].studyNotes;
      expect(notes).toHaveLength(2);
      expect(notes.find(note => note.id === 'n1').categoryId).toBeNull();
      expect(notes.find(note => note.id === 'n2').title).toBe('Resumo B');

      unmount();
      useAppStore.setState(prevState);
    });
  });

  describe('4. Manual simulator save button', () => {
    it('saves correct, blank, and total counts from the manual form', async () => {
      const prevState = useAppStore.getState();
      useAppStore.setState({
        ...prevState,
        appState: {
          ...(prevState.appState || {}),
          activeId: 'c-manual-sim',
          contests: {
            'c-manual-sim': {
              contestName: 'Manual',
              categories: [{
                id: 'cat-manual',
                name: 'Noções de Administração',
                tasks: [{ id: 'topic-ethics', title: 'Ética no serviço público e transparência' }],
                simuladoStats: { history: [] },
              }],
              simuladoRows: [],
              simulados: [],
              penaltyPerWrong: 1,
              examBoard: 'CEBRASPE',
              mcEqualWeights: true,
            },
          },
        },
      });

      const { getByRole, getAllByRole, unmount } = render(
        <MemoryRouter>
          <Simulados />
        </MemoryRouter>
      );

      fireEvent.click(getByRole('button', { name: 'Simulado Manual' }));
      const [correctInput, blankInput, totalInput] = getAllByRole('spinbutton');
      fireEvent.change(correctInput, { target: { value: '10' } });
      fireEvent.change(blankInput, { target: { value: '1' } });
      fireEvent.change(totalInput, { target: { value: '40' } });
      fireEvent.click(getByRole('button', { name: /SALVAR SIMULADO MANUAL/i }));

      await waitFor(() => {
        const rows = useAppStore.getState().appState.contests['c-manual-sim'].simuladoRows;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          source: 'manual',
          categoryId: 'cat-manual',
          topicId: 'topic-ethics',
          correct: 10,
          blanks: 1,
          total: 40,
        });
      });

      unmount();
      useAppStore.setState(prevState);
    });

    it('warns when blanks are filled without a total in the manual form', () => {
      const prevState = useAppStore.getState();
      useAppStore.setState({
        ...prevState,
        appState: {
          ...(prevState.appState || {}),
          activeId: 'c-manual-blanks-only',
          contests: {
            'c-manual-blanks-only': {
              contestName: 'Manual Blanks',
              categories: [{
                id: 'cat-manual',
                name: 'Direito Constitucional',
                tasks: [{ id: 'topic-cf', title: 'Controle de Constitucionalidade' }],
                simuladoStats: { history: [] },
              }],
              simuladoRows: [],
              simulados: [],
              penaltyPerWrong: 1,
              examBoard: 'CEBRASPE',
              mcEqualWeights: true,
            },
          },
        },
      });

      const { getByRole, getAllByRole, getByRole: queryAlert, unmount } = render(
        <MemoryRouter>
          <Simulados />
        </MemoryRouter>
      );

      fireEvent.click(getByRole('button', { name: 'Simulado Manual' }));
      const [, blankInput] = getAllByRole('spinbutton');
      fireEvent.change(blankInput, { target: { value: '4' } });
      fireEvent.click(getByRole('button', { name: /SALVAR SIMULADO MANUAL/i }));

      expect(queryAlert('alert').textContent).toContain('O campo "Total" deve ser preenchido');

      unmount();
      useAppStore.setState(prevState);
    });
  });

  describe('5. CommandPaletteModal -> Pomodoro return path preservation', () => {
    it('passes origin route in returnTo and navigation state when launching task from Ctrl+K', () => {
      const startSpy = vi.fn();
      const prevState = useAppStore.getState();
      useAppStore.setState({
        ...prevState,
        startPomodoroSession: startSpy,
        appState: {
          ...(prevState.appState || {}),
          activeId: 'c-cmd',
          contests: {
            'c-cmd': {
              id: 'c-cmd',
              categories: [
                {
                  id: 'cat-1',
                  name: 'Direito Administrativo',
                  tasks: [{ id: 't-1', title: 'Poder de Polícia', priority: 'high', completed: false }],
                },
              ],
            },
          },
        },
      });

      const onClose = vi.fn();
      const { getByPlaceholderText, getByText, getByTestId } = render(
        <MemoryRouter initialEntries={['/evolution?engine=tornado_whatif']}>
          <CommandPaletteModal isOpen={true} onClose={onClose} />
          <Routes>
            <Route path="*" element={<LocationProbe />} />
          </Routes>
        </MemoryRouter>
      );

      const input = getByPlaceholderText(/Ir para menu/i);
      fireEvent.change(input, { target: { value: 'Poder de Polícia' } });
      fireEvent.click(getByText(/Direito Administrativo: Poder de Polícia/i).closest('button'));

      expect(startSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          categoryId: 'cat-1',
          taskId: 't-1',
          source: 'command_palette',
          returnTo: '/evolution?engine=tornado_whatif',
        })
      );
      expect(getByTestId('loc-probe').textContent).toBe('/pomodoro');
      expect(getByTestId('loc-probe').getAttribute('data-from')).toBe('/evolution?engine=tornado_whatif');

      expect(resolveReturnPath('/evolution?engine=tornado_whatif')).toBe('/evolution?engine=tornado_whatif');
      expect(resolveReturnPath('/notes')).toBe('/notes');
      expect(resolveReturnPath('dashboard')).toBe('/');
      expect(resolveReturnPath('command_palette')).toBe('/pomodoro');
      expect(resolveReturnPath('/unknown_route')).toBe('/pomodoro');

      useAppStore.setState(prevState);
    });

    it('shows a recently used task even when it appears after the initial task collection limit', () => {
      const prevState = useAppStore.getState();
      const tasks = Array.from({ length: 50 }, (_, index) => ({
        id: `task-${index}`,
        title: `Tópico ${index}`,
        completed: false,
      }));
      useAppStore.setState({
        ...prevState,
        appState: {
          ...(prevState.appState || {}),
          activeId: 'c-recent',
          contests: {
            'c-recent': {
              categories: [{ id: 'cat-recent', name: 'Direito', tasks }],
            },
          },
        },
      });
      localStorage.setItem('ultra-command-palette-recent-v1', JSON.stringify(['t-cat-recent-task-49']));

      const { getByText, unmount } = render(
        <MemoryRouter>
          <CommandPaletteModal isOpen={true} onClose={vi.fn()} />
        </MemoryRouter>
      );

      expect(getByText('Direito: Tópico 49')).toBeTruthy();
      unmount();
      useAppStore.setState(prevState);
    });
  });

  describe('6. Unified Session Cleanup on Logout', () => {
    it('clears pomodoro_study_mode_v1, evolution_ui_prefs_v1:* and route restoration keys', async () => {
      localStorage.setItem('pomodoro_study_mode_v1', 'questoes');
      localStorage.setItem('ultra-command-palette-recent-v1', '["task-1"]');
      localStorage.setItem('ai_simulado_draft:c1', '{}');
      localStorage.setItem('lastRoute_u1', '/notes');
      localStorage.setItem('quarantine:bad:123', 'corrupt');
      sessionStorage.setItem('evolution_ui_prefs_v1:c1', '{"activeEngine":"compare"}');
      sessionStorage.setItem('hasRestoredInitialRoute_u1', 'true');
      sessionStorage.setItem('navigateToDashboard', 'true');

      clearClientSessionKeys();

      expect(localStorage.getItem('pomodoro_study_mode_v1')).toBeNull();
      expect(localStorage.getItem('ultra-command-palette-recent-v1')).toBeNull();
      expect(localStorage.getItem('ai_simulado_draft:c1')).toBeNull();
      expect(localStorage.getItem('lastRoute_u1')).toBeNull();
      expect(localStorage.getItem('quarantine:bad:123')).toBeNull();
      expect(sessionStorage.getItem('evolution_ui_prefs_v1:c1')).toBeNull();
      expect(sessionStorage.getItem('hasRestoredInitialRoute_u1')).toBeNull();
      expect(sessionStorage.getItem('navigateToDashboard')).toBeNull();

      // Verify secureLogout also delegates cleanly
      sessionStorage.setItem('evolution_ui_prefs_v1:c2', '{"activeEngine":"raw"}');
      localStorage.setItem('pomodoro_study_mode_v1', 'revisao');
      const res = await secureLogout();
      expect(res.ok).toBe(true);
      expect(sessionStorage.getItem('evolution_ui_prefs_v1:c2')).toBeNull();
      expect(localStorage.getItem('pomodoro_study_mode_v1')).toBeNull();
    });
  });
});
