import { applyAIResultsToDraft } from './aiSaveHelper';
import { DEFAULT_SIMULADO_HISTORY_CAP } from './simuladoReconciler';
import { markStorageDirty } from './storageSafe';
import { reconcileContestCalibration } from './simuladoCalibration';

export function saveAISession(store, contestId, batchId, groups, summary = null) {
  store.setState(state => {
    // One Immer transaction covers all subject rows, their histories and the event.
    const contest = state.appState.contests[contestId];
    if (!contest) throw new Error('O concurso deste simulado não está disponível.');
    if (!groups.length) throw new Error('O simulado não contém questões.');
    for (const { form, correct, total, seconds } of groups) {
      applyAIResultsToDraft(contest, form, correct, total, seconds, Boolean(summary), batchId);
    }
    if (summary) {
      const events = Object.values(contest.simulados || {});
      contest.simulados = [...events, summary].slice(-DEFAULT_SIMULADO_HISTORY_CAP);
    }
    reconcileContestCalibration(contest, state.appState.mcEqualWeights ?? true);
    state.appState.version = (state.appState.version || 0) + 1;
    state.appState.lastUpdated = contest.lastUpdated;
  }, false, 'AI_SIMULADO_SAVE');
  markStorageDirty();
}
