// O identificador de cada posição é usado pela Agenda e pelo Pomodoro, inclusive
// quando o mesmo assunto está em dois dias. O ID normalizado serve só para busca.
export function refreshScheduledTask(task, suggestion) {
    if (!suggestion || task.completed) return task;
    return {
        ...task,
        ...(suggestion.analysis ? { analysis: suggestion.analysis } : {}),
        ...(task.priority == null && suggestion.priority ? { priority: suggestion.priority } : {}),
        ...(task.sourceTaskId == null && suggestion.sourceTaskId != null ? { sourceTaskId: suggestion.sourceTaskId } : {}),
        ...(task.actionType == null && suggestion.actionType ? { actionType: suggestion.actionType } : {}),
    };
}

// O store troca essas referências em toda mudança de estado. Não sobrescrever
// conclusões, reordenações ou edições ocorridas depois do recálculo.
export function canUndoPlanRefresh(undo, contestId, contest) {
    return Boolean(undo && contest && undo.contestId === contestId &&
        undo.updatedPlan === contest.coachPlan && undo.updatedPlanner === contest.coachPlanner);
}
