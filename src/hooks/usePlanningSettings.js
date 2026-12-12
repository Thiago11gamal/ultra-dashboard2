import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../store/useAppStore';

export function usePlanningSettings(contestId) {
  return useAppStore(useShallow(state => {
    const app = state.appState;
    const contest = app?.contests?.[contestId ?? app.activeId];
    return {
      mcWeights: contest?.mcWeights,
      mcEqualWeights: contest?.mcEqualWeights ?? app?.mcEqualWeights ?? true,
      examGroupCutoffs: contest?.examGroupCutoffs,
      examDurationMinutes: contest?.examDurationMinutes,
      examTotalQuestions: contest?.examTotalQuestions,
      examBoard: contest?.examBoard,
    };
  }));
}
