import { generateId, getSafeId } from '../../utils/idGenerator.js';
import { ensureCoachTaskId } from '../../utils/coachTaskId.js';
import { XP_CONFIG } from '../../config/gamification.js';
import { getTaskXP } from '../../utils/gamification.js';
import { markStorageDirty } from '../../utils/storageSafe.js';
import { normalizePriority } from '../../utils/colorHelper.js';
import { normalize, isSubjectMatch } from '../../utils/normalization.js';
import { matchesActiveSubjectTask } from '../../utils/pomodoroHelpers.js';
import { clearCoachCaches } from '../../utils/coachCaches.js';

const clearPomodoroSession = (state) => {
    const p = state.appState?.pomodoro;
    if (!p) return;
    p.activeSubject = null;
    p.isRunning = false;
    p.neuralMode = false;
    p.neuralQueue = [];
    p.mode = 'work';
    p.sessions = 1;
    p.completedCycles = 0;
    p.accumulatedMinutes = 0;
    try {
        localStorage.removeItem('pomodoroState');
        localStorage.removeItem('pomodoro-endsAt');
    } catch {
        // ignore storage removal errors
    }
};

export const createTaskSlice = (set, get) => ({
    toggleTask: (categoryId, taskId) => {
        let pendingXpChange = 0;
        set((state) => {
            const activeData = state.appState.contests[state.appState.activeId];
            if (!activeData) return;
            if (!Array.isArray(activeData.categories)) {
                activeData.categories = activeData.categories && typeof activeData.categories === 'object'
                    ? Object.values(activeData.categories)
                    : [];
            }

            const category = activeData.categories.find(c => c && (c.id === categoryId || c.name === categoryId));
            if (!category) return;
            if (!Array.isArray(category.tasks)) {
                category.tasks = category.tasks && typeof category.tasks === 'object'
                    ? Object.values(category.tasks)
                    : [];
            }

            const task = category.tasks.find(t => t && (t.id === taskId || t.text === taskId || t.title === taskId));
            if (!task) return;

            const completed = !task.completed;
            const xpChange = getTaskXP(task, completed);
            pendingXpChange = xpChange;

            const nowIso = new Date().toISOString();
            task.completed = completed;
            task.completedAt = completed ? nowIso : null;
            task.updatedAt = nowIso;

            if (completed) {
                task.lastStudiedAt = nowIso;
                // ✅ FIX N-03: Gravar o XP concedido como "recibo" imutável
                task.awardedXP = Math.abs(xpChange);
                if (task.status === 'studying') {
                    task.status = null;
                }
                const activeSubject = state.appState.pomodoro?.activeSubject;
                if (activeSubject && matchesActiveSubjectTask(category, task, activeSubject, taskId)) {
                    clearPomodoroSession(state);
                } else if (Array.isArray(state.appState.pomodoro?.neuralQueue) && state.appState.pomodoro.neuralQueue.length > 0) {
                    state.appState.pomodoro.neuralQueue = state.appState.pomodoro.neuralQueue.filter(qItem => {
                        if (!qItem) return false;
                        const qSubj = {
                            categoryId: qItem.categoryId || qItem.catId,
                            category: qItem.catName || qItem.category,
                            taskId: qItem.id || qItem.text || qItem.title,
                            task: qItem.title || qItem.text,
                        };
                        return !matchesActiveSubjectTask(category, task, qSubj, taskId);
                    });
                }
            } else {
                // ✅ FIX N-03: Ao desmarcar, usar o recibo gravado (não o XP atual da prioridade)
                // Isso impede o exploit de mudar prioridade após completar
                delete task.awardedXP;
            }

            // Sincronização bidirecional: propaga status da tarefa de edital para coachPlan e coachPlanner
            const normSyllabusTitle = normalize(String(task.topicName || task.topic || task.text || task.title || ''));
            const matchesCoachMirror = (ct) => {
                if (!ct) return false;
                if (task.id && ct.sourceTaskId && String(ct.sourceTaskId) === String(task.id)) return true;
                const sameCat = (category.id && ct.categoryId && String(ct.categoryId) === String(category.id)) ||
                    (category.name && (ct.category || ct.catName) && isSubjectMatch(category.name, ct.category || ct.catName));
                if (!sameCat || !normSyllabusTitle) return false;
                const rawCoachTopic = String(ct.topicName || '').replace(/^Avan[çc]o de Edital\s*[—-]\s*/i, '').trim();
                return Boolean(rawCoachTopic && normalize(rawCoachTopic) === normSyllabusTitle);
            };
            const syncCoachItem = (ct) => {
                if (!matchesCoachMirror(ct)) return;
                ct.completed = completed;
                ct.completedAt = completed ? nowIso : null;
                ct.updatedAt = nowIso;
                if (completed) {
                    ct.lastStudiedAt = nowIso;
                    if (ct.status === 'studying') ct.status = null;
                }
            };
            if (activeData.coachPlan) {
                const planList = Array.isArray(activeData.coachPlan) ? activeData.coachPlan : Object.values(activeData.coachPlan || {});
                planList.forEach(syncCoachItem);
            }
            if (activeData.coachPlanner && typeof activeData.coachPlanner === 'object') {
                Object.values(activeData.coachPlanner).forEach(rawDayTasks => {
                    const dayTasks = Array.isArray(rawDayTasks) ? rawDayTasks : Object.values(rawDayTasks || {});
                    dayTasks.forEach(syncCoachItem);
                });
            }
            if (Array.isArray(state.appState.pomodoro?.neuralQueue) && state.appState.pomodoro.neuralQueue.length > 0) {
                state.appState.pomodoro.neuralQueue.forEach(qItem => {
                    if (!qItem || typeof qItem !== 'object') return;
                    const qSubj = {
                        categoryId: qItem.categoryId || qItem.catId,
                        category: qItem.catName || qItem.category,
                        taskId: qItem.id || qItem.text || qItem.title,
                        task: qItem.title || qItem.text,
                    };
                    if (matchesActiveSubjectTask(category, task, qSubj, taskId) || matchesCoachMirror(qItem)) {
                        qItem.completed = completed;
                    }
                });
            }
            if (activeData.agenda) {
                const agendaList = Array.isArray(activeData.agenda) ? activeData.agenda : Object.values(activeData.agenda || {});
                agendaList.forEach(ev => {
                    if (!ev) return;
                    const matchesByTaskId = task.id && ev.taskId && String(ev.taskId) === String(task.id);
                    const matchesSyncedCoach = ev.coachSynced && matchesCoachMirror({
                        sourceTaskId: ev.taskId,
                        categoryId: ev.categoryId,
                        category: ev.subject,
                        topicName: ev.title,
                    });
                    if (matchesByTaskId || matchesSyncedCoach) {
                        ev.completed = completed;
                        ev.completedAt = completed ? nowIso : null;
                        if (!completed) ev.manuallyUnchecked = true;
                        else delete ev.manuallyUnchecked;
                    }
                });
            }

            activeData.lastUpdated = nowIso;
            state.appState.version = (state.appState.version || 0) + 1;
            state.appState.lastUpdated = nowIso;
            clearCoachCaches();
            markStorageDirty();
        });
        if (pendingXpChange !== 0 && get().awardExperience) {
            get().awardExperience(pendingXpChange, { skipVersionBump: true });
        }
    },

    toggleNeuralTask: (taskId) => {
        if (!taskId) return;
        let pendingXpChange = 0;
        set((state) => {
            const activeData = state.appState.contests[state.appState.activeId];
            if (!activeData) return;

            const nowIso = new Date().toISOString();
            const stripDupSuffix = (idVal) => String(idVal || '').replace(/(?:__q\d+|-dup\d+-[a-zA-Z0-9_-]+)+$/, '');
            const cleanTaskId = stripDupSuffix(taskId);

            const matchesTask = (t) => {
                if (!t) return false;
                const tIdStr = t.id != null ? stripDupSuffix(t.id) : '';
                const srcIdStr = t.sourceTaskId != null ? stripDupSuffix(t.sourceTaskId) : '';
                const safeIdStr = typeof getSafeId === 'function' ? stripDupSuffix(getSafeId(t)) : '';
                const ensuredIdStr = typeof ensureCoachTaskId === 'function' ? stripDupSuffix(ensureCoachTaskId(t)?.id) : '';
                return (
                    t.id === taskId ||
                    (cleanTaskId && tIdStr === cleanTaskId) ||
                    (cleanTaskId && srcIdStr === cleanTaskId) ||
                    t.text === taskId ||
                    t.title === taskId ||
                    (cleanTaskId && safeIdStr === cleanTaskId) ||
                    (cleanTaskId && ensuredIdStr === cleanTaskId)
                );
            };

            const matchedCoachSet = new Set();
            const addCoachMatch = (ct) => {
                if (ct && !matchedCoachSet.has(ct)) matchedCoachSet.add(ct);
            };

            const planList = activeData.coachPlan
                ? (Array.isArray(activeData.coachPlan) ? activeData.coachPlan : Object.values(activeData.coachPlan || {}))
                : [];
            planList.filter(matchesTask).forEach(addCoachMatch);

            const plannerDayLists = activeData.coachPlanner && typeof activeData.coachPlanner === 'object'
                ? Object.values(activeData.coachPlanner).map(raw => Array.isArray(raw) ? raw : Object.values(raw || {}))
                : [];
            plannerDayLists.forEach(dayTasks => {
                dayTasks.filter(matchesTask).forEach(addCoachMatch);
            });

            const initialCoachMatches = Array.from(matchedCoachSet);
            const sourceTaskIds = new Set(initialCoachMatches.map(ct => ct?.sourceTaskId ? String(ct.sourceTaskId) : '').filter(Boolean));
            const syllabusMirrors = initialCoachMatches
                .filter(ct => ct && (ct.sourceTaskId || /^Avan[çc]o de Edital\s*[—-]/i.test(String(ct.topicName || ''))))
                .map(ct => ({
                    categoryId: ct.categoryId,
                    categoryName: ct.category || ct.catName || ct.subjectName || '',
                    normTopic: normalize(String(ct.topicName || '').replace(/^Avan[çc]o de Edital\s*[—-]\s*/i, '').trim())
                }));

            const matchedSyllabusEntries = [];
            if (activeData.categories) {
                (Array.isArray(activeData.categories) ? activeData.categories : Object.values(activeData.categories)).forEach(cat => {
                    const catTasks = Array.isArray(cat?.tasks) ? cat.tasks : Object.values(cat?.tasks || {});
                    const task = catTasks.find(t => {
                        if (!t) return false;
                        if (matchesTask(t)) return true;
                        if (t.id && sourceTaskIds.has(String(t.id))) return true;
                        const tNorm = normalize(String(t.topicName || t.topic || t.text || t.title || ''));
                        if (!tNorm) return false;
                        return syllabusMirrors.some(m =>
                            m.normTopic === tNorm &&
                            ((m.categoryId && cat?.id && String(cat.id) === String(m.categoryId)) ||
                                (m.categoryName && cat?.name && isSubjectMatch(cat.name, m.categoryName)))
                        );
                    });
                    if (task) {
                        matchedSyllabusEntries.push({ cat, task });
                    }
                });
            }

            // Reverse propagation: if a syllabus task matched directly, also include all Coach mirror tasks
            matchedSyllabusEntries.forEach(({ cat, task }) => {
                const normSyllabusTitle = normalize(String(task.topicName || task.topic || task.text || task.title || ''));
                const matchesCoachMirror = (ct) => {
                    if (!ct) return false;
                    if (task.id && ct.sourceTaskId && String(ct.sourceTaskId) === String(task.id)) return true;
                    const sameCat = (cat?.id && ct.categoryId && String(ct.categoryId) === String(cat.id)) ||
                        (cat?.name && (ct.category || ct.catName || ct.subjectName) && isSubjectMatch(cat.name, ct.category || ct.catName || ct.subjectName));
                    if (!sameCat || !normSyllabusTitle) return false;
                    const rawCoachTopic = String(ct.topicName || '').replace(/^Avan[çc]o de Edital\s*[—-]\s*/i, '').trim();
                    return Boolean(rawCoachTopic && normalize(rawCoachTopic) === normSyllabusTitle);
                };
                planList.filter(matchesCoachMirror).forEach(addCoachMatch);
                plannerDayLists.forEach(dayTasks => {
                    dayTasks.filter(matchesCoachMirror).forEach(addCoachMatch);
                });
            });

            const matchedCoachTasks = Array.from(matchedCoachSet);
            const canonicalTask = matchedSyllabusEntries[0]?.task || matchedCoachTasks[0] || null;
            if (!canonicalTask) return;

            const targetCompleted = !canonicalTask.completed;
            pendingXpChange = getTaskXP(canonicalTask, targetCompleted);
            const receiptXp = Math.abs(pendingXpChange);

            const applyTaskMutation = (task) => {
                if (!task) return;
                task.completed = targetCompleted;
                task.completedAt = targetCompleted ? nowIso : null;
                task.updatedAt = nowIso;
                if (targetCompleted) {
                    task.lastStudiedAt = nowIso;
                    task.awardedXP = receiptXp;
                    if (task.status === 'studying') {
                        task.status = null;
                    }
                } else {
                    delete task.awardedXP;
                }
            };

            matchedSyllabusEntries.forEach(({ cat, task }) => {
                applyTaskMutation(task);
                const activeSubject = state.appState.pomodoro?.activeSubject;
                if (
                    targetCompleted === true &&
                    !state.appState.pomodoro?.neuralMode &&
                    activeSubject &&
                    matchesActiveSubjectTask(cat, task, activeSubject, taskId)
                ) {
                    clearPomodoroSession(state);
                }
            });
            matchedCoachTasks.forEach(applyTaskMutation);

            if (Array.isArray(state.appState.pomodoro?.neuralQueue) && state.appState.pomodoro.neuralQueue.length > 0) {
                state.appState.pomodoro.neuralQueue.forEach(qItem => {
                    if (!qItem || typeof qItem !== 'object') return;
                    const qSubj = {
                        categoryId: qItem.categoryId || qItem.catId,
                        category: qItem.catName || qItem.category,
                        taskId: qItem.id || qItem.text || qItem.title,
                        task: qItem.title || qItem.text,
                    };
                    const hitsSyllabus = matchedSyllabusEntries.some(({ cat, task }) => matchesActiveSubjectTask(cat, task, qSubj, task.id || taskId));
                    if (matchesTask(qItem) || hitsSyllabus) {
                        qItem.completed = targetCompleted;
                    }
                });
            }

            if (activeData.agenda && (matchedCoachTasks.length > 0 || matchedSyllabusEntries.length > 0)) {
                const coachIds = new Set(matchedCoachTasks.map(ct => ct?.id ? String(ct.id) : '').filter(Boolean));
                const sourceIds = new Set([
                    ...matchedCoachTasks.map(ct => ct?.sourceTaskId ? String(ct.sourceTaskId) : '').filter(Boolean),
                    ...matchedSyllabusEntries.map(({ task }) => task?.id ? String(task.id) : '').filter(Boolean),
                ]);
                const agendaList = Array.isArray(activeData.agenda) ? activeData.agenda : Object.values(activeData.agenda || {});
                agendaList.forEach(ev => {
                    if (!ev) return;
                    const matchById = (ev.coachPlannerTaskId && coachIds.has(String(ev.coachPlannerTaskId))) ||
                        (ev.taskId && (coachIds.has(String(ev.taskId)) || sourceIds.has(String(ev.taskId))));
                    const matchBySyncedMirror = ev.coachSynced && matchedSyllabusEntries.some(({ cat, task }) => {
                        const normTitle = normalize(String(task.topicName || task.topic || task.text || task.title || ''));
                        const sameCat = (cat?.id && ev.categoryId && String(ev.categoryId) === String(cat.id)) ||
                            (cat?.name && ev.subject && isSubjectMatch(cat.name, ev.subject));
                        const rawEvTopic = String(ev.title || '').replace(/^Avan[çc]o de Edital\s*[—-]\s*/i, '').trim();
                        return Boolean(sameCat && normTitle && rawEvTopic && normalize(rawEvTopic) === normTitle);
                    });
                    if (matchById || matchBySyncedMirror) {
                        ev.completed = targetCompleted;
                        ev.completedAt = targetCompleted ? nowIso : null;
                        if (!targetCompleted) ev.manuallyUnchecked = true;
                        else delete ev.manuallyUnchecked;
                    }
                });
            }

            activeData.lastUpdated = nowIso;
            state.appState.version = (state.appState.version || 0) + 1;
            state.appState.lastUpdated = nowIso;
            clearCoachCaches();
            markStorageDirty();
        });

        if (pendingXpChange !== 0 && get().awardExperience) {
            get().awardExperience(pendingXpChange, { skipVersionBump: true });
        }
    },

    addTask: (categoryId, title) => set((state) => {
        const trimmedTitle = typeof title === 'string' ? title.trim() : '';
        if (!trimmedTitle) return;

        const activeData = state.appState.contests[state.appState.activeId];
        if (!activeData) return;
        if (!Array.isArray(activeData.categories)) {
            activeData.categories = activeData.categories && typeof activeData.categories === 'object'
                ? Object.values(activeData.categories)
                : [];
        }

        const category = activeData.categories.find(c => c && (c.id === categoryId || c.name === categoryId));
        if (category) {
            if (!Array.isArray(category.tasks)) {
                category.tasks = category.tasks && typeof category.tasks === 'object'
                    ? Object.values(category.tasks)
                    : [];
            }
            // BUG-T04 FIX: Impedir duplicatas por nome normalizado.
            const normNew = normalize(trimmedTitle);
            const alreadyExists = category.tasks.some(t => {
                const existing = normalize(String(t.text || t.title || ''));
                return existing === normNew;
            });
            if (alreadyExists) return;
            const nowIso = new Date().toISOString();
            if (Array.isArray(category.deletedTaskIds) && category.deletedTaskIds.length > 0) {
                category.deletedTaskIds = category.deletedTaskIds.filter(
                    (entry) => entry && normalize(String(entry.text || '')) !== normNew
                );
            }
            category.tasks.push({
                id: generateId('task'),
                text: trimmedTitle,
                title: trimmedTitle,
                completed: false,
                priority: 'medium',
                createdAt: nowIso,
                updatedAt: nowIso
            });

            activeData.lastUpdated = nowIso;
            state.appState.version = (state.appState.version || 0) + 1;
            state.appState.lastUpdated = nowIso;
            clearCoachCaches();
            markStorageDirty();
        }
    }),

    updateTask: (categoryId, taskId, updates) => set((state) => {
        if (!updates || typeof updates !== 'object') return;
        const activeData = state.appState?.contests?.[state.appState?.activeId];
        if (!activeData) return;
        if (!Array.isArray(activeData.categories)) {
            activeData.categories = activeData.categories && typeof activeData.categories === 'object'
                ? Object.values(activeData.categories)
                : [];
        }

        const category = activeData.categories.find(c => c && (c.id === categoryId || c.name === categoryId));
        if (!category) return;
        if (!Array.isArray(category.tasks)) {
            category.tasks = category.tasks && typeof category.tasks === 'object'
                ? Object.values(category.tasks)
                : [];
        }

        const taskIndex = category.tasks.findIndex(t => t && (t.id === taskId || t.text === taskId || t.title === taskId));
        if (taskIndex === -1) return;

        const currentTask = category.tasks[taskIndex];
        const newTitle = typeof updates.title === 'string'
            ? updates.title.trim()
            : typeof updates.text === 'string'
                ? updates.text.trim()
                : (currentTask.title || currentTask.text);

        if (!newTitle) return;

        const normNew = normalize(newTitle);
        const isDuplicate = category.tasks.some((t, idx) => {
            if (idx === taskIndex) return false;
            return normalize(String(t?.text || t?.title || '')) === normNew;
        });
        if (isDuplicate) return;

        const newPriority = updates.priority !== undefined
            ? normalizePriority(updates.priority)
            : currentTask.priority;

        const newNotes = updates.notes !== undefined
            ? (typeof updates.notes === 'string' ? updates.notes.trim() : updates.notes)
            : currentTask.notes;

        const nowIso = new Date().toISOString();
        const sanitizedNotes = newNotes ? newNotes : undefined;
        category.tasks[taskIndex] = {
            ...currentTask,
            title: newTitle,
            text: newTitle,
            priority: newPriority,
            notes: sanitizedNotes,
            updatedAt: nowIso
        };
        if (!sanitizedNotes) {
            delete category.tasks[taskIndex].notes;
        }

        const activeSubject = state.appState.pomodoro?.activeSubject;
        if (activeSubject && matchesActiveSubjectTask(category, currentTask, activeSubject, taskId)) {
            state.appState.pomodoro.activeSubject = {
                ...activeSubject,
                task: newTitle,
                priority: newPriority
            };
        }

        // Sincroniza título/prioridade em espelhos do Coach vinculados por sourceTaskId
        if (currentTask.id) {
            const syncCoachTaskUpdate = (ct) => {
                if (!ct || !ct.sourceTaskId || String(ct.sourceTaskId) !== String(currentTask.id)) return;
                const hadPrefix = /^Avan[çc]o de Edital\s*[—-]\s*/i.test(String(ct.topicName || ''));
                ct.topicName = hadPrefix ? `Avanço de Edital — ${newTitle}` : newTitle;
                if (typeof ct.title === 'string' && ct.title.includes(':')) {
                    const prefix = ct.title.split(':')[0];
                    ct.title = `${prefix}: ${newTitle}`;
                } else if (ct.title) {
                    ct.title = newTitle;
                }
                if (ct.text) ct.text = newTitle;
                ct.priority = newPriority;
                ct.updatedAt = nowIso;
            };
            if (activeData.coachPlan) {
                const planList = Array.isArray(activeData.coachPlan) ? activeData.coachPlan : Object.values(activeData.coachPlan || {});
                planList.forEach(syncCoachTaskUpdate);
            }
            if (activeData.coachPlanner && typeof activeData.coachPlanner === 'object') {
                Object.values(activeData.coachPlanner).forEach(rawDayTasks => {
                    const dayTasks = Array.isArray(rawDayTasks) ? rawDayTasks : Object.values(rawDayTasks || {});
                    dayTasks.forEach(syncCoachTaskUpdate);
                });
            }
        }

        activeData.lastUpdated = nowIso;
        state.appState.version = (state.appState.version || 0) + 1;
        state.appState.lastUpdated = nowIso;
        clearCoachCaches();
        markStorageDirty();
    }),

    deleteTask: (categoryId, taskId) => {
        let pendingXpDeduction = 0;
        set((state) => {
            const activeData = state.appState.contests[state.appState.activeId];
            if (!activeData) return;
            if (!Array.isArray(activeData.categories)) {
                activeData.categories = activeData.categories && typeof activeData.categories === 'object'
                    ? Object.values(activeData.categories)
                    : [];
            }

            const category = activeData.categories.find(c => c && (c.id === categoryId || c.name === categoryId));
            if (category) {
                if (!Array.isArray(category.tasks)) {
                    category.tasks = category.tasks && typeof category.tasks === 'object'
                        ? Object.values(category.tasks)
                        : [];
                }
                const task = category.tasks.find(t => t && (t.id === taskId || t.text === taskId || t.title === taskId));
                if (task && task.completed) {
                    // BUG-T01 FIX: awardedXP === 0 é um valor válido gravado.
                    // Usar ?? em vez de || para não cair no fallback quando
                    // awardedXP é 0 (o que causaria dedução errada).
                    const rawAwarded = task.awardedXP;
                    if (rawAwarded !== undefined && rawAwarded !== null && Number.isFinite(Number(rawAwarded))) {
                        pendingXpDeduction = Math.abs(Number(rawAwarded));
                    } else {
                        pendingXpDeduction = Math.abs(getTaskXP(task, true));
                    }
                }
                const activeSubject = state.appState.pomodoro?.activeSubject;
                if (activeSubject && matchesActiveSubjectTask(category, task, activeSubject, taskId)) {
                    clearPomodoroSession(state);
                } else if (Array.isArray(state.appState.pomodoro?.neuralQueue) && state.appState.pomodoro.neuralQueue.length > 0) {
                    state.appState.pomodoro.neuralQueue = state.appState.pomodoro.neuralQueue.filter(qItem => {
                        if (!qItem) return false;
                        const qSubj = {
                            categoryId: qItem.categoryId || qItem.catId,
                            category: qItem.catName || qItem.category,
                            taskId: qItem.id || qItem.text || qItem.title,
                            task: qItem.title || qItem.text,
                        };
                        return !matchesActiveSubjectTask(category, task, qSubj, taskId);
                    });
                }
                const nowIso = new Date().toISOString();
                if (task) {
                    if (!Array.isArray(state.appState.trash)) state.appState.trash = [];
                    state.appState.trash = [
                        ...state.appState.trash,
                        {
                            id: generateId('trash'),
                            type: 'task',
                            contestId: state.appState.activeId,
                            deletedAt: nowIso,
                            data: {
                                task: { ...task },
                                categoryId: category.id,
                                categoryName: category.name,
                                categoryIcon: category.icon || '📚'
                            }
                        }
                    ].slice(-50);
                }
                category.tasks = category.tasks.filter(t => t && t.id !== taskId && t.text !== taskId && t.title !== taskId);

                const tombstoneId = task?.id != null ? String(task.id) : (taskId != null ? String(taskId) : '');
                const tombstoneText = normalize(String(task?.text || task?.title || ''));
                if (tombstoneId || tombstoneText) {
                    const prevDeleted = Array.isArray(category.deletedTaskIds) ? category.deletedTaskIds : [];
                    category.deletedTaskIds = [
                        ...prevDeleted.filter((e) => e && e.id !== tombstoneId && (!tombstoneText || e.text !== tombstoneText)),
                        { ...(tombstoneId ? { id: tombstoneId } : {}), ...(tombstoneText ? { text: tombstoneText } : {}), deletedAt: nowIso }
                    ].slice(-100);
                }
                if (task?.id) {
                    const deletedIdStr = String(task.id);
                    if (Array.isArray(activeData.coachPlan)) {
                        activeData.coachPlan = activeData.coachPlan.filter(
                            ct => !ct || !ct.sourceTaskId || String(ct.sourceTaskId) !== deletedIdStr
                        );
                    }
                    if (activeData.coachPlanner && typeof activeData.coachPlanner === 'object') {
                        Object.keys(activeData.coachPlanner).forEach(day => {
                            if (Array.isArray(activeData.coachPlanner[day])) {
                                activeData.coachPlanner[day] = activeData.coachPlanner[day].filter(
                                    ct => !ct || !ct.sourceTaskId || String(ct.sourceTaskId) !== deletedIdStr
                                );
                            }
                        });
                    }
                }
                activeData.lastUpdated = nowIso;
                state.appState.version = (state.appState.version || 0) + 1;
                state.appState.lastUpdated = nowIso;
                clearCoachCaches();
                markStorageDirty();
            }
        });
        if (pendingXpDeduction > 0 && get().awardExperience) {
            get().awardExperience(-pendingXpDeduction, { skipVersionBump: true });
        }
    },

    togglePriority: (categoryId, taskId) => {
        const priorities = ['low', 'medium', 'high'];
        let pendingXpDiff = 0;

        set((state) => {
            const activeData = state.appState.contests[state.appState.activeId];
            if (!activeData?.categories) return;

            const categories = Array.isArray(activeData.categories)
                ? activeData.categories
                : Object.values(activeData.categories || {});

            const category = categories.find(c => c && (c.id === categoryId || c.name === categoryId));
            if (!category) return;

            const tasks = Array.isArray(category.tasks)
                ? category.tasks
                : Object.values(category.tasks || {});

            const taskIndex = tasks.findIndex(t => t && ((t.id && t.id === taskId) || (t.text && t.text === taskId) || (t.title && t.title === taskId)));
            if (taskIndex !== -1) {
                let task = tasks[taskIndex];
                const oldPriority = normalizePriority(task.priority);
                const currentIndex = priorities.indexOf(oldPriority);
                const nextIndex = currentIndex === -1 ? 1 : (currentIndex + 1) % 3;
                const newPriority = priorities[nextIndex];
                task = { ...task, priority: newPriority, updatedAt: new Date().toISOString() };

                // BUG-T06 FIX: Se a tarefa já está completada, o XP concedido
                // foi baseado na prioridade antiga. Ajustar o XP e recibo via awardExperience.
                if (task.completed && task.awardedXP !== undefined) {
                    const oldXP = Number.isFinite(Number(task.awardedXP))
                        ? Number(task.awardedXP)
                        : (XP_CONFIG.task[oldPriority] || XP_CONFIG.task.medium);
                    const newXP = XP_CONFIG.task[newPriority] || XP_CONFIG.task.medium;
                    const diff = newXP - oldXP;
                    if (diff !== 0) {
                        // FIX-XP-01: acumular — múltiplas tarefas mudando de prioridade no mesmo
                        // tick sobrescreviam o delta e só a última era creditada.
                        pendingXpDiff += diff;
                        // FIX-XP-02: nova referência do objeto para shallow memo
                        task = { ...task, awardedXP: newXP };
                    }
                }

                tasks[taskIndex] = task;

                const activeSubject = state.appState.pomodoro?.activeSubject;
                if (activeSubject && matchesActiveSubjectTask(category, task, activeSubject, taskId)) {
                    state.appState.pomodoro.activeSubject = {
                        ...activeSubject,
                        priority: newPriority
                    };
                }

                // Garante novas referências de array e de objeto para Zustand / React shallow memoization
                category.tasks = [...tasks];
                activeData.categories = [...categories];

                const nowIso = new Date().toISOString();
                if (task?.id) {
                    const targetTaskIdStr = String(task.id);
                    const syncCoachPriority = (ct) => {
                        if (ct && ct.sourceTaskId && String(ct.sourceTaskId) === targetTaskIdStr) {
                            ct.priority = newPriority;
                            ct.updatedAt = nowIso;
                        }
                    };
                    if (activeData.coachPlan) {
                        const planList = Array.isArray(activeData.coachPlan) ? activeData.coachPlan : Object.values(activeData.coachPlan || {});
                        planList.forEach(syncCoachPriority);
                    }
                    if (activeData.coachPlanner && typeof activeData.coachPlanner === 'object') {
                        Object.values(activeData.coachPlanner).forEach(rawDayTasks => {
                            const dayTasks = Array.isArray(rawDayTasks) ? rawDayTasks : Object.values(rawDayTasks || {});
                            dayTasks.forEach(syncCoachPriority);
                        });
                    }
                }
                activeData.lastUpdated = nowIso;
                state.appState.version = (state.appState.version || 0) + 1;
                state.appState.lastUpdated = nowIso;
                clearCoachCaches();
                markStorageDirty();
            }
        });

        if (pendingXpDiff !== 0 && typeof get().awardExperience === 'function') {
            get().awardExperience(pendingXpDiff, { skipVersionBump: true });
        }
    },
});

