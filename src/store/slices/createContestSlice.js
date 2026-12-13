import { generateId } from '../../utils/idGenerator.js';
import { INITIAL_DATA } from '../../data/initialData.js';
import { safeClone } from '../../utils/safeClone.js';
import { current, isDraft } from 'immer';
import { markStorageDirty } from '../../utils/storageSafe.js';
import { sanitizePlainText } from '../../utils/sanitizeText.js';
import { normalizeContestNameInput } from '../../utils/contestNameHelper.js';
import { createRecoveredDireito, needsDireitoRecovery } from '../../data/legacyDireito.js';

// BUG-FIX: Pomodoro reset shape estava incompleto (mode/neuralQueue/neuralMode ausentes),
// causando crash silencioso no timer quando o concurso era trocado/deletado.
const RESET_POMODORO = {
    activeSubject: null,
    sessions: 1,
    targetCycles: 1,
    completedCycles: 0,
    accumulatedMinutes: 0,
    mode: 'work',
    neuralQueue: [],
    neuralMode: false,
    isRunning: false,
};

const resetPomodoroState = (state) => {
    state.appState.pomodoro = {
        ...RESET_POMODORO,
        targetCycles: state.appState.pomodoro?.targetCycles || 1
    };
    try { localStorage.removeItem('pomodoroState'); } catch { /* ignore */ }
    try { localStorage.removeItem('pomodoro-endsAt'); } catch { /* ignore */ }
};

export const createContestSlice = (set) => ({
    switchContest: (contestId) => set((state) => {
        const prevId = state.appState.activeId;
        const targetId = state.appState.contests[contestId] ? contestId : (Object.keys(state.appState.contests)[0] || 'default');
        let didMutate = prevId !== targetId;

        if (prevId !== targetId) {
            if (state.appState.pomodoro?.activeSubject || state.appState.pomodoro?.isRunning || (state.appState.pomodoro?.accumulatedMinutes || 0) > 0) {
                resetPomodoroState(state);
            }

            state.appState.activeId = targetId;
        }

        const nowIso = new Date().toISOString();
        const activeData = state.appState.contests[targetId];
        if (activeData) {
            if (needsDireitoRecovery(targetId, activeData)) {
                const recovered = createRecoveredDireito();
                activeData.categories = recovered.categories;
                activeData.user = { ...recovered.user, ...(activeData.user || {}) };
                activeData.contestName = 'Direito';
                activeData.lastUpdated = nowIso;
                didMutate = true;
            }
            if (!activeData.coachPlanner) {
                activeData.coachPlanner = { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] };
                didMutate = true;
            }
            if (!activeData.categories) { activeData.categories = []; didMutate = true; }
            if (!activeData.simuladoRows) { activeData.simuladoRows = []; didMutate = true; }
            if (!activeData.simulados) { activeData.simulados = []; didMutate = true; }
            if (!activeData.studyLogs) { activeData.studyLogs = []; didMutate = true; }
            if (!activeData.studySessions) { activeData.studySessions = []; didMutate = true; }
        }
        if (didMutate) {
            state.appState.version = (state.appState.version || 0) + 1;
            state.appState.lastUpdated = nowIso;
            markStorageDirty();
        }
    }),

    createNewContest: (initialName) => {
        const newId = generateId('contest');
        const cleanedInitial = sanitizePlainText(
            normalizeContestNameInput(typeof initialName === 'string' ? initialName : '')
        ) || 'Novo Concurso';
        set((state) => {
            const nowIso = new Date().toISOString();
            const initialClone = safeClone(INITIAL_DATA);
            const newContestData = {
                ...initialClone,
                id: newId,
                contestName: cleanedInitial,
                name: cleanedInitial,
                user: {
                    ...(initialClone.user || {}),
                    name: cleanedInitial,
                },
                simuladoRows: [],
                simulados: [],
                categories: [],
                mcWeights: {},
                historicalCutoffs: [],
                lastUpdated: nowIso
            };
            state.appState.contests[newId] = newContestData;
            state.appState.activeId = newId;
            if (state.appState.pomodoro?.activeSubject || state.appState.pomodoro?.isRunning || (state.appState.pomodoro?.accumulatedMinutes || 0) > 0) {
                resetPomodoroState(state);
            }
            state.appState.version = (state.appState.version || 0) + 1;
            state.appState.lastUpdated = nowIso;
            markStorageDirty();
        });
        return newId;
    },

    deleteContest: (contestId) => set((state) => {
        const nowIso = new Date().toISOString();
        const contestData = state.appState.contests[contestId];
        if (contestData) {
            if (!state.appState.trash) state.appState.trash = [];
            state.appState.trash.push({
                id: generateId('trash'),
                type: 'contest',
                contestId: contestId,
                data: safeClone(isDraft(contestData) ? current(contestData) : contestData),
                deletedAt: nowIso,
                reason: 'user-delete'
            });
        }
        if (contestId) {
            const prevDeleted = Array.isArray(state.appState.deletedContestIds)
                ? state.appState.deletedContestIds.filter(d => (typeof d === 'string' ? d : d?.contestId) !== contestId)
                : [];
            state.appState.deletedContestIds = [...prevDeleted, { contestId, deletedAt: nowIso }].slice(-50);
        }

        const wasActive = contestId === state.appState.activeId;
        delete state.appState.contests[contestId];
        const remainingIds = Object.keys(state.appState.contests);
        if (remainingIds.length === 0) {
            state.appState.contests['default'] = { ...safeClone(INITIAL_DATA), lastUpdated: nowIso };
            state.appState.activeId = 'default';
        } else if (wasActive) {
            state.appState.activeId = remainingIds[0];
        }

        if (wasActive || remainingIds.length === 0) {
            resetPomodoroState(state);
        }

        state.appState.version = (state.appState.version || 0) + 1;
        state.appState.lastUpdated = nowIso;
        markStorageDirty();
    }),

    setPaineis: (paineis) => set((state) => {
        if (!paineis || typeof paineis !== 'object') return;
        const nowIso = new Date().toISOString();
        const keys = Object.keys(paineis);
        if (keys.length === 0) {
            state.appState.contests = { default: { ...safeClone(INITIAL_DATA), lastUpdated: nowIso } };
            state.appState.activeId = 'default';
        } else {
            state.appState.contests = paineis;
            if (!paineis[state.appState.activeId]) {
                state.appState.activeId = keys[0];
            }
        }
        if (state.appState.pomodoro?.activeSubject || state.appState.pomodoro?.isRunning || (state.appState.pomodoro?.accumulatedMinutes || 0) > 0) {
            resetPomodoroState(state);
        }
        state.appState.version = (state.appState.version || 0) + 1;
        state.appState.lastUpdated = nowIso;
        markStorageDirty();
    }),

    renameContest: (contestId, newName) => set((state) => {
        const id = contestId || state.appState.activeId;
        const contest = state.appState.contests[id];
        const trimmed = sanitizePlainText(normalizeContestNameInput(newName));
        if (!contest || !trimmed) return;
        if (contest.contestName === trimmed && contest.name === trimmed && contest.user?.name === trimmed) return;
        const nowIso = new Date().toISOString();
        contest.contestName = trimmed;
        contest.name = trimmed;
        if (!contest.user) contest.user = {};
        contest.user.name = trimmed;
        contest.lastUpdated = nowIso;
        state.appState.version = (state.appState.version || 0) + 1;
        state.appState.lastUpdated = nowIso;
        markStorageDirty();
    }),
});

