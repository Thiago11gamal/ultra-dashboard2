import React, { useState, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAppStore } from '../store/useAppStore';
import { useToast } from '../hooks/useToast';
import { Calendar, Plus, Trash2, Clock, Target, ChevronLeft, ChevronRight, Sparkles, RefreshCw, Play, CheckCircle2, BrainCircuit } from 'lucide-react';
import { format, addMonths, subMonths, startOfMonth, endOfMonth, eachDayOfInterval, isSameDay, addDays } from 'date-fns';
import { ptBR } from 'date-fns/locale';
import { generateId } from '../utils/idGenerator';
import { getDateKey, parseNoonLocal, normalizeDate } from '../utils/dateHelper';
import { isSubjectMatch, normalize } from '../utils/normalization';
import { parseCoachTask, isSystemAlertTask } from '../utils/coachText';
import { PageErrorBoundary } from '../components/ErrorBoundary';
import ConfirmModal from '../components/ConfirmModal';
import ModalPortal from '../components/ModalPortal';
import { generateOptimalWeeklySchedule, rebalanceRemainingWeekSchedule } from '../engine/adaptive/allocationOptimizer';
import { agendaStart, dailyAvailability } from '../engine/adaptive/agendaWindows';
import { PlannedStudyChart } from '../components/charts/Analytics/PlannedStudyChart';
import { reconcileStudyRecords } from '../utils/studyRecords';
import { useStudyDay, useExamHistory } from '../hooks/useExamHistory';
import { usePlanningSettings } from '../hooks/usePlanningSettings';
import { applyPlanningWeights } from '../utils/weightedSubjectScore';
import { resolveUserTargetScorePoints } from '../utils/scoreHelper';
import { isSubjectAlreadyActiveInPomodoro } from '../utils/pomodoroHelpers';

const EMPTY_ARRAY = Object.freeze([]);
const hasId = id => id != null && id !== '';
const sameId = (left, right) => hasId(left) && hasId(right) && String(left) === String(right);
const findSubject = (categories, id, name) => hasId(id)
  ? categories.find(category => sameId(category.id, id))
  : categories.find(category => name && isSubjectMatch(name, category.name));
const eventKey = (title, id, name) =>
  JSON.stringify([normalize(title || ''), hasId(id) ? 'id' : 'name', hasId(id) ? String(id) : normalize(name || '')]);

function getActiveContest(state) {
  const id = state.appState?.activeId || 'default';
  return state.appState?.contests?.[id] || {};
}

export default function Agenda() {
  const activeId = useAppStore(state => state.appState?.activeId || 'default');
  return <ContestAgenda key={activeId} activeId={activeId} />;
}

function ContestAgenda({ activeId }) {
  const navigate = useNavigate();
  const location = useLocation();
  const rawAgenda = useAppStore(state => getActiveContest(state).agenda || EMPTY_ARRAY);
  const agenda = useMemo(() => (Array.isArray(rawAgenda) ? rawAgenda : Object.values(rawAgenda || {})).filter(Boolean), [rawAgenda]);
  const rawCoachPlanner = useAppStore(state => getActiveContest(state).coachPlanner || null);
  const rawCoachPlan = useAppStore(state => getActiveContest(state).coachPlan || EMPTY_ARRAY);
  const rawCategories = useAppStore(state => getActiveContest(state).categories || EMPTY_ARRAY);
  const rawStudyLogs = useAppStore(state => getActiveContest(state).studyLogs || EMPTY_ARRAY);
  const rawStudySessions = useAppStore(state => getActiveContest(state).studySessions || EMPTY_ARRAY);
  const studySessions = useMemo(() => (Array.isArray(rawStudySessions) ? rawStudySessions : Object.values(rawStudySessions || {})).filter(Boolean), [rawStudySessions]);
  const rawSimuladoRows = useAppStore(state => getActiveContest(state).simuladoRows || EMPTY_ARRAY);
  const contestMaxScore = useAppStore(state => getActiveContest(state).maxScore ?? getActiveContest(state).settings?.maxScore);
  const contestMinScore = useAppStore(state => getActiveContest(state).minScore ?? getActiveContest(state).settings?.minScore);
  const contestPenalty = useAppStore(state => getActiveContest(state).penaltyPerWrong ?? 0);
  const user = useAppStore(state => getActiveContest(state).user);
  const historicalCutoffs = useAppStore(state => getActiveContest(state).historicalCutoffs);
  const dayTick = useStudyDay();
  const records = useMemo(() => reconcileStudyRecords(rawStudyLogs, rawStudySessions, dayTick),
    [rawStudyLogs, rawStudySessions, dayTick]);
  const { categories, simuladoRows, maxScore, minScore } = useExamHistory(
    rawCategories, rawSimuladoRows, contestMaxScore, contestMinScore, contestPenalty, dayTick
  );
  const { mcWeights, mcEqualWeights } = usePlanningSettings(activeId);
  const reconciledCategories = useMemo(() => applyPlanningWeights(categories, mcWeights, mcEqualWeights),
    [categories, mcWeights, mcEqualWeights]);
  const targetScore = resolveUserTargetScorePoints(user, minScore, maxScore, 0.8, historicalCutoffs);
  const setData = useAppStore(state => state.setData);
  const startPomodoroSession = useAppStore(state => state.startPomodoroSession);
  const showToast = useToast();

  const [eventToDelete, setEventToDelete] = useState(null);
  const savedHours = useAppStore(state => getActiveContest(state).settings?.agendaDailyHours);
  const savedBudget = useAppStore(state => getActiveContest(state).settings?.agendaWeeklyBudget);
  const incoming = location.state?.previewContestId === activeId ? location.state : null;
  const [showAutoModal, setShowAutoModal] = useState(Boolean(incoming));
  const [dailyHours, setDailyHours] = useState(() => dailyAvailability(savedHours));
  const [budget, setBudget] = useState(incoming?.weeklyBudget ?? savedBudget ?? null);
  const [previewTick, setPreviewTick] = useState(0);
  const availableHours = dailyAvailability(dailyHours).reduce((sum, h) => sum + h, 0);
  const effectiveBudget = budget == null ? availableHours : Math.min(56, Math.floor(Math.max(0, Number(budget) || 0) * 2) / 2);

  const optimalPreview = useMemo(() => {
    if (!showAutoModal) return null;
    void previewTick;
    return generateOptimalWeeklySchedule(reconciledCategories, rawStudyLogs, rawStudySessions, simuladoRows,
      { dailyHours, minScore, maxScore, targetScore, existingEvents: agenda, weeklyBudgetHours: effectiveBudget,
        preserveHalfHours: Boolean(incoming), coachPlan: rawCoachPlan, coachPlanner: rawCoachPlanner });
  }, [showAutoModal, reconciledCategories, rawStudyLogs, rawStudySessions, simuladoRows, dailyHours, minScore,
    maxScore, targetScore, agenda, effectiveBudget, incoming, rawCoachPlan, rawCoachPlanner, previewTick]);

  const closePreview = () => {
    setShowAutoModal(false);
    setDailyHours(dailyAvailability(savedHours));
    setBudget(savedBudget ?? null);
    if (incoming) navigate(location.pathname, { replace: true, state: null });
  };

  const applyOptimalSchedule = () => {
    if (!optimalPreview?.events?.length) {
      showToast('Confira se há horas disponíveis e ao menos uma disciplina com peso positivo.', 'warning');
      return;
    }
    if (optimalPreview.events.some(event => agendaStart(event) < Date.now())) {
      setPreviewTick(tick => tick + 1);
      showToast('Um horário da prévia já passou. Confira a nova grade.', 'info');
      return;
    }
    const next = [...optimalPreview.preservedEvents, ...optimalPreview.events];
    const settings = { agendaDailyHours: dailyAvailability(dailyHours), agendaWeeklyBudget: effectiveBudget };
    persistAgenda(next, optimalPreview.replacedIds, settings);
    setShowAutoModal(false);
    if (incoming) navigate(location.pathname, { replace: true, state: null });
    showToast(`${optimalPreview.events.length} blocos otimizados aplicados à Agenda!`, 'success');
  };

  const handleRebalanceRemainingWeek = () => {
    if (!reconciledCategories.length) {
      showToast('Cadastre ao menos 1 disciplina para rebalancear a semana.', 'warning');
      return;
    }
    const res = rebalanceRemainingWeekSchedule(agenda, reconciledCategories, rawStudyLogs, rawStudySessions, simuladoRows,
      { dailyHours: dailyAvailability(savedHours), minScore, maxScore, targetScore, weeklyBudgetHours: savedBudget,
        coachPlan: rawCoachPlan, coachPlanner: rawCoachPlanner });
    if (!res.addedCount) {
      showToast('Nenhum bloco pendente para rebalancear hoje.', 'info');
      return;
    }
    const nextIds = new Set((res.events || []).map((ev) => ev?.id).filter(Boolean));
    const removedIds = agenda.filter((ev) => ev && ev.id && !nextIds.has(ev.id)).map((ev) => ev.id);
    persistAgenda(res.events, removedIds);
    showToast(
      `Semana rebalanceada. ${res.addedCount} blocos nos próximos ${res.daysRemaining} dia(s)${res.missedBlocksDetected > 0 ? ` · ${res.missedBlocksDetected} bloco(s) em atraso` : ''}.`,
      'success'
    );
  };

  // Sincronização Coach IA -> Agenda: importa os cards das colunas mon..sun do Kanban do Coach para os dias da semana atual
  const handleSyncFromCoachPlanner = () => {
    if (!rawCoachPlanner || typeof rawCoachPlanner !== 'object') {
      showToast('Abra o Coach IA primeiro para gerar ou organizar seu Planner semanal.', 'info');
      return;
    }
    const baseToday = getTodayAlignedDate();
    const todayStr = format(baseToday, 'yyyy-MM-dd');
    const currentJsDay = baseToday.getDay();
    const mondayOffset = currentJsDay === 0 ? -6 : 1 - currentJsDay;
    const weekMonday = addDays(baseToday, mondayOffset);

    const plannerCompletionById = new Map();
    const plannerCompletionBySig = new Map();
    const orderedKeys = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

    const plannerEntries = orderedKeys.flatMap((colKey, colIdx) => {
      const rawDateStr = format(addDays(weekMonday, colIdx), 'yyyy-MM-dd');
      const column = rawCoachPlanner[colKey];
      const tasks = Array.isArray(column) ? column : Object.entries(column || {}).map(([id, task]) =>
        task && { ...task, id: task.id ?? id });
      return tasks.filter(task => task && !isSystemAlertTask(task)).map((task, idx) => {
        const parsed = parseCoachTask(task, categories);
        const subject = parsed.subjectRaw || task.category || task.catName || 'Geral';
        const matched = findSubject(categories, task.categoryId, subject);
        const categoryId = matched?.id ?? task.categoryId;
        const title = parsed.topic || task.topicName || task.title || task.text || 'Missão do Coach';
        const date = rawDateStr < todayStr && !task.completed ? todayStr : rawDateStr;
        const key = eventKey(title, categoryId, matched?.name || subject);
        if (hasId(task.id)) plannerCompletionById.set(String(task.id), Boolean(task.completed));
        plannerCompletionBySig.set(`${rawDateStr}|${key}`, Boolean(task.completed));
        plannerCompletionBySig.set(`${date}|${key}`, Boolean(task.completed));
        return { task, idx, parsed, subject: matched?.name || subject, categoryId, title, date, rawDateStr, key };
      });
    });

    const signature = ev => {
      const category = findSubject(categories, ev.categoryId, ev.subject);
      return `${ev.date}|${eventKey(ev.title, category?.id ?? ev.categoryId, ev.subject)}`;
    };
    let updatedExistingCount = 0;
    const nowIso = new Date().toISOString();
    const syncedExistingAgenda = agenda.map((ev) => {
      if (!ev || !ev.coachSynced) return ev;
      const nextDone = hasId(ev.coachPlannerTaskId)
        ? plannerCompletionById.get(String(ev.coachPlannerTaskId))
        : plannerCompletionBySig.get(signature(ev));
      if (typeof nextDone === 'boolean' && Boolean(ev.completed) !== nextDone) {
        updatedExistingCount += 1;
        return {
          ...ev,
          completed: nextDone,
          completedAt: nextDone ? (ev.completedAt || nowIso) : null,
          ...(nextDone ? {} : { manuallyUnchecked: true }),
        };
      }
      return ev;
    });

    const existingCoachIds = new Set(
      syncedExistingAgenda.filter(ev => hasId(ev.coachPlannerTaskId)).map(ev => String(ev.coachPlannerTaskId))
    );
    const existingCoachSigs = new Set(syncedExistingAgenda.map(signature));
    const imported = [];
    plannerEntries.forEach(({ task, idx, parsed, subject, categoryId, title, date, rawDateStr, key }) => {
      if (hasId(task.id) && existingCoachIds.has(String(task.id))) return;
      const sig = `${date}|${key}`;
      if (existingCoachSigs.has(sig) || existingCoachSigs.has(`${rawDateStr}|${key}`)) return;
      existingCoachSigs.add(sig);
      if (hasId(task.id)) existingCoachIds.add(String(task.id));
      const slotHour = String(Math.min(21, 8 + idx * 2)).padStart(2, '0');
      const taskId = task.sourceTaskId ?? task.taskId;
      imported.push({
        id: generateId('agenda'),
        date, time: `${slotHour}:00`, title, subject,
        ...(hasId(categoryId) ? { categoryId } : {}),
        ...(hasId(taskId) ? { taskId } : {}),
        ...(hasId(task.id) ? { coachPlannerTaskId: String(task.id) } : {}),
        duration: Number(task.estimatedMinutes || task.minutes) || 60,
        completed: Boolean(task.completed),
        coachSynced: true,
        notes: parsed.action || 'Sincronizado do Kanban Semanal do Coach IA',
        createdAt: nowIso,
      });
    });

    if (imported.length === 0 && updatedExistingCount === 0) {
      const hasAnyInPlanner = plannerEntries.length > 0;
      showToast(
        hasAnyInPlanner
          ? 'Todos os cards do Planner do Coach já estão sincronizados na Agenda!'
          : 'Arraste tarefas para os dias da semana no Coach IA para importá-las aqui.',
        'info'
      );
      return;
    }

    persistAgenda([...syncedExistingAgenda, ...imported]);
    if (imported.length > 0) {
      showToast(`${imported.length} missão(ões) do Coach IA sincronizada(s) na Agenda!`, 'success');
    } else {
      showToast(`${updatedExistingCount} bloco(s) atualizados com o status do Coach IA!`, 'success');
    }
  };

  const isEventFulfilledBySession = (ev) => {
    if (!ev) return false;
    if (ev.completed) return true;
    if (ev.manuallyUnchecked) return false;

    const directMatch = studySessions.some(
      (s) =>
        s &&
        ((s.agendaEventId && String(s.agendaEventId) === String(ev.id)) ||
          (s.fulfilledAgendaEventId && String(s.fulfilledAgendaEventId) === String(ev.id)))
    );
    if (directMatch) return true;

    const matchesEvSubject = (s) => {
      if (!s) return false;
      if (getDateKey(s.startTime || s.date || s.createdAt) !== ev.date) return false;
      if (s.agendaEventId || s.fulfilledAgendaEventId) return false;
      if (hasId(ev.categoryId) && hasId(s.categoryId)) return sameId(ev.categoryId, s.categoryId);
      return Boolean(ev.subject && (s.subject || s.categoryName) && isSubjectMatch(ev.subject, s.subject || s.categoryName));
    };

    const unlinkedSessionsCount = studySessions.filter(matchesEvSubject).length;
    if (unlinkedSessionsCount === 0) return false;

    const sameDaySameSubjEvents = agenda.filter((other) => {
      if (!other || other.date !== ev.date) return false;
      if (hasId(ev.categoryId) && hasId(other.categoryId)) return sameId(ev.categoryId, other.categoryId);
      return Boolean(ev.subject && other.subject && isSubjectMatch(ev.subject, other.subject));
    });
    const alreadyCompletedCount = sameDaySameSubjEvents.filter((other) => other.completed).length;
    if (alreadyCompletedCount >= unlinkedSessionsCount) return false;

    const pendingPeers = sameDaySameSubjEvents.filter((other) => !other.completed && !other.manuallyUnchecked);
    const myRank = pendingPeers.findIndex((other) => other.id === ev.id);
    return myRank !== -1 && myRank < (unlinkedSessionsCount - alreadyCompletedCount);
  };

  const handleToggleEventCompleted = (eventId) => {
    const nowIso = new Date().toISOString();
    let toggledTarget = null;
    let toggledNextState = false;
    const next = agenda.map((ev) => {
      if (!ev || ev.id !== eventId) return ev;
      const currentlyDone = isEventFulfilledBySession(ev);
      const nextCompleted = !currentlyDone;
      toggledTarget = ev;
      toggledNextState = nextCompleted;
      const updated = {
        ...ev,
        completed: nextCompleted,
        completedAt: nextCompleted ? nowIso : null,
        manuallyUnchecked: !nextCompleted,
      };
      if (!nextCompleted) {
        delete updated.autoCompletedBySession;
        delete updated.fulfilledBySessionId;
      }
      return updated;
    });

    setData((contest) => {
      const updatedContest = { ...contest, agenda: next };
      if (toggledTarget?.coachSynced && contest?.coachPlanner && typeof contest.coachPlanner === 'object') {
        const nextPlanner = { ...contest.coachPlanner };
        Object.keys(nextPlanner).forEach((dayKey) => {
          const column = nextPlanner[dayKey];
          if (!column || typeof column !== 'object') return;
          const updateTask = (ct, key) => {
            if (!ct) return ct;
            const matches = hasId(toggledTarget.coachPlannerTaskId)
              ? sameId(ct.id ?? key, toggledTarget.coachPlannerTaskId)
              : sameId(ct.sourceTaskId ?? ct.taskId, toggledTarget.taskId);
            if (!matches) return ct;
            return {
              ...ct,
              completed: toggledNextState,
              completedAt: toggledNextState ? nowIso : null,
              updatedAt: nowIso,
            };
          };
          nextPlanner[dayKey] = Array.isArray(column)
            ? column.map(ct => updateTask(ct))
            : Object.fromEntries(Object.entries(column).map(([key, ct]) => [key, updateTask(ct, key)]));
        });
        updatedContest.coachPlanner = nextPlanner;
      }
      return updatedContest;
    });
  };

  const handleStartAgendaPomodoro = (ev) => {
    if (!ev) return;
    const matchedCat = findSubject(categories, ev.categoryId, ev.subject);
    const catTasks = matchedCat
      ? (Array.isArray(matchedCat.tasks) ? matchedCat.tasks : Object.values(matchedCat.tasks || {})).filter(Boolean)
      : [];
    const normTitle = normalize(ev.title || '');
    const normCatName = normalize(matchedCat?.name || ev.subject || '');
    const matchedTask = catTasks.find((t) => {
      if (hasId(ev.taskId)) return sameId(t.id, ev.taskId);
      if (!normTitle || normTitle === normCatName) return false;
      const tNorm = normalize(t.title || t.text || '');
      return Boolean(tNorm && (tNorm === normTitle || tNorm.includes(normTitle)));
    }) || null;

    if (typeof startPomodoroSession === 'function') {
      const nextSubject = {
        categoryId: matchedCat?.id ?? ev.categoryId ?? 'geral',
        taskId: matchedTask?.id ?? ev.taskId ?? `agenda_block_${ev.id}`,
        category: matchedCat?.name || ev.subject || 'Geral',
        task: matchedTask ? (matchedTask.title || matchedTask.text) : (ev.title || 'Bloco da Agenda'),
        priority: matchedTask?.priority || 'high',
        agendaEventId: ev.id,
        isAgendaOnlyBlock: !matchedTask,
        source: 'agenda',
      };
      const currentPomodoro = useAppStore.getState().appState?.pomodoro;
      if (isSubjectAlreadyActiveInPomodoro(currentPomodoro, nextSubject, matchedCat, matchedTask)) {
        navigate('/pomodoro');
        return;
      }
      startPomodoroSession(nextSubject);
      showToast(`Iniciando bloco da Agenda: ${ev.title}`, 'success');
      navigate('/pomodoro');
    }
  };

  const getTodayAlignedDate = () => {
    const key = getDateKey(new Date());
    return (key && parseNoonLocal(key)) || new Date();
  };

  const [currentMonth, setCurrentMonth] = useState(getTodayAlignedDate);
  const [selectedDate, setSelectedDate] = useState(getTodayAlignedDate);
  const [showAdd, setShowAdd] = useState(false);

  // Form
  const [form, setForm] = useState({
    title: '',
    categoryId: '',
    duration: 60,
    notes: '',
    time: '09:00'
  });

  const persistAgenda = (next, removedIds = [], settings = null) => {
    const nowIso = new Date().toISOString();
    setData((contest) => {
      const updated = settings ? { ...contest, settings: { ...contest.settings, ...settings } } : contest;
      if (!removedIds.length) {
        return { ...updated, agenda: next };
      }
      const removedSet = new Set(removedIds.map(String));
      const prevDeleted = Array.isArray(contest?.deletedAgendaIds) ? contest.deletedAgendaIds : [];
      const nextDeleted = [
        ...prevDeleted.filter((e) => e && !removedSet.has(String(e.id))),
        ...removedIds.map((id) => ({ id, deletedAt: nowIso })),
      ].slice(-200);
      return {
        ...updated,
        agenda: next,
        deletedAgendaIds: nextDeleted,
      };
    });
  };

  // Month grid days
  const calendarDays = useMemo(() => {
    const start = startOfMonth(currentMonth);
    const end = endOfMonth(currentMonth);
    const days = eachDayOfInterval({ start, end });
    const padding = start.getDay();
    const prefix = Array.from({ length: padding }).fill(null);
    return [...prefix, ...days];
  }, [currentMonth]);

  const selectedDateStr = format(selectedDate, 'yyyy-MM-dd');
  const todayStr = getDateKey(new Date()) || format(new Date(), 'yyyy-MM-dd');

  const eventsForSelected = useMemo(() => {
    return agenda
      .filter(e => e && e.date === selectedDateStr)
      .sort((a, b) => (a.time || '').localeCompare(b.time || ''));
  }, [agenda, selectedDateStr]);

  const upcomingEvents = useMemo(() => {
    return agenda
      .filter(e => e && e.date && e.date >= todayStr)
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.time || '').localeCompare(b.time || ''))
      .slice(0, 6);
  }, [agenda, todayStr]);

  // Quick stats
  const totalPlannedMinutes = useMemo(() => {
    return agenda.reduce((acc, ev) => acc + Math.max(1, Math.round(Number(ev.duration) || 60)), 0);
  }, [agenda]);

  function changeMonth(delta) {
    setCurrentMonth(m => delta > 0 ? addMonths(m, 1) : subMonths(m, 1));
  }

  function selectDay(day) {
    setSelectedDate(day);
  }

  function openAddForSelected() {
    setForm({
      title: '',
      categoryId: categories[0]?.id ?? '',
      duration: 60,
      notes: '',
      time: '09:00'
    });
    setShowAdd(true);
  }

  const addEvent = () => {
    if (!form.title.trim()) {
      showToast('Título do bloco obrigatório', 'error');
      return;
    }
    const selectedSubject = categories.find(category => sameId(category.id, form.categoryId));
    const newEvent = {
      id: generateId('agenda'),
      date: selectedDateStr,
      time: form.time,
      title: form.title.trim(),
      subject: selectedSubject?.name || 'Geral',
      categoryId: selectedSubject?.id ?? null,
      duration: Math.max(1, Math.round(Number(form.duration) || 60)),
      notes: form.notes.trim(),
      createdAt: new Date().toISOString()
    };
    const next = [...agenda, newEvent];
    persistAgenda(next);
    setShowAdd(false);
    showToast('Bloco de estudo adicionado à agenda!', 'success');
  };

  const deleteEvent = (id) => {
    const ev = agenda.find(e => e.id === id);
    if (ev) setEventToDelete(ev);
  };

  const handleConfirmDeleteEvent = () => {
    if (!eventToDelete) return;
    const deletedSnapshot = { ...eventToDelete };
    const deletedId = eventToDelete.id;
    const nowIso = new Date().toISOString();
    useAppStore.getState().archiveToTrash?.({
      type: 'agenda_event',
      contestId: activeId,
      data: deletedSnapshot,
    });
    setData(contest => {
      const currentAgenda = (Array.isArray(contest?.agenda) ? contest.agenda : Object.values(contest?.agenda || {})).filter(Boolean);
      const prevDeleted = Array.isArray(contest?.deletedAgendaIds) ? contest.deletedAgendaIds : [];
      return {
        ...contest,
        agenda: currentAgenda.filter(e => e.id !== deletedId),
        deletedAgendaIds: [
          ...prevDeleted.filter(e => e && e.id !== deletedId),
          { id: deletedId, deletedAt: nowIso }
        ].slice(-100)
      };
    });
    showToast('Bloco movido para a Lixeira', 'info');
    setEventToDelete(null);
  };

  // Calendar day with event dot count
  const getEventsOnDay = (day) => {
    const dstr = format(day, 'yyyy-MM-dd');
    return agenda.filter(ev => ev.date === dstr).length;
  };

  const weekDays = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S'];

  return (
    <PageErrorBoundary pageName="Agenda">
      <div className="animate-fade-in pb-12">
        {/* Header */}
        <div className="flex flex-col sm:flex-row items-start sm:items-end gap-4 justify-between mb-8">
          <div>
            <div className="flex items-center gap-3">
              <Calendar className="text-teal-400" size={28} />
              <h1 className="tool-header">Agenda de Estudos</h1>
            </div>
            <p className="text-sm text-slate-400 mt-1.5">Planeje blocos focados. Mantenha consistência.</p>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleSyncFromCoachPlanner}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/35 text-violet-200 transition-colors"
              title="Importa os cards alocados nos dias da semana do Kanban do Coach IA"
            >
              <BrainCircuit size={14} /> Sincronizar Coach IA
            </button>
            <button
              type="button"
              onClick={handleRebalanceRemainingWeek}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider bg-teal-500/15 hover:bg-teal-500/25 border border-teal-400/35 text-teal-200 transition-colors"
              title="Redistribui blocos pendentes nos dias restantes desta semana sem perder prioridades Markowitz + FSRS"
            >
              <RefreshCw size={14} /> Rebalancear Semana
            </button>
            <button
              type="button"
              onClick={() => setShowAutoModal(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/40 text-indigo-200 transition-colors"
            >
              <Sparkles size={15} /> Grade Semanal Ótima
            </button>
            <button onClick={openAddForSelected} className="tool-btn">
              <Plus size={17} /> Adicionar Bloco
            </button>
          </div>
        </div>

        <PlannedStudyChart agenda={agenda} studyLogs={records} categories={categories} dayTick={dayTick} />
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
          {/* Calendar */}
          <div className="xl:col-span-7 premium-card p-5">
            <div className="flex items-center justify-between mb-4 px-1">
              <button onClick={() => changeMonth(-1)} className="p-2 rounded-full hover:bg-white/5 text-slate-400 active:bg-white/10">
                <ChevronLeft size={20} />
              </button>
              <div className="text-center">
                <div className="font-extrabold text-xl tracking-tight leading-tight pb-0.5">{format(currentMonth, "MMMM 'de' yyyy", { locale: ptBR })}</div>
                <div className="text-[10px] text-slate-400 tracking-[1.5px] uppercase mt-0.5">Clique em um dia para focar</div>
              </div>
              <button onClick={() => changeMonth(1)} className="p-2 rounded-full hover:bg-white/5 text-slate-400 active:bg-white/10">
                <ChevronRight size={20} />
              </button>
            </div>

            {/* Weekday headers */}
            <div className="grid grid-cols-7 gap-1 mb-1 text-center text-xs text-slate-500 font-bold uppercase tracking-[1.5px] px-1 leading-none pt-0.5">
              {weekDays.map((d, i) => <div key={i}>{d}</div>)}
            </div>

            <div className="grid grid-cols-7 gap-1">
              {calendarDays.map((day, idx) => {
                if (!day) {
                  return <div key={`empty-${idx}`} className="aspect-square border border-transparent" />;
                }
                const eventCount = getEventsOnDay(day);
                const isSel = isSameDay(day, selectedDate);
                const isTod = getDateKey(day) === todayStr;
                return (
                  <button
                    key={idx}
                    onClick={() => selectDay(day)}
                    className={`agenda-day aspect-square flex flex-col items-center justify-center border text-sm transition-all
                    ${isSel ? 'border-teal-400 bg-teal-500/10' : 'border-white/5 hover:border-white/20'}
                    ${isTod ? 'today' : ''}`}
                  >
                    <span className={`font-semibold tabular-nums ${isSel ? 'text-teal-200' : 'text-slate-200'}`}>
                      {format(day, 'd')}
                    </span>
                    {eventCount > 0 && (
                      <div className="mt-0.5 flex gap-0.5">
                        {Array.from({ length: Math.min(eventCount, 3) }).map((_, i) => (
                          <div key={i} className="w-1 h-1 rounded-full bg-teal-400" />
                        ))}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="text-xs mt-4 text-slate-500 px-1 flex items-center justify-between">
              <div>{agenda.length} blocos totais • {totalPlannedMinutes} minutos planejados</div>
              <button
                onClick={() => {
                  const nowAligned = getTodayAlignedDate();
                  setCurrentMonth(nowAligned);
                  setSelectedDate(nowAligned);
                }}
                className="hover:text-teal-300"
              >
                Hoje
              </button>
            </div>
          </div>

          {/* Selected day + upcoming */}
          <div className="xl:col-span-5 space-y-5">
            {/* Selected day detail */}
            <div className="premium-card p-5">
              <div className="uppercase text-teal-300 tracking-[1.5px] text-xs font-bold mb-3 flex items-center gap-2">
                <Target size={14} /> {format(selectedDate, "EEEE, dd 'de' MMMM", { locale: ptBR })}
              </div>

              {eventsForSelected.length === 0 ? (
                <div className="empty-state py-8 text-center">
                  <Clock className="mx-auto mb-3 text-teal-300/60" size={32} />
                  <div className="text-sm text-slate-400">Nenhum bloco agendado.</div>
                  <button onClick={openAddForSelected} className="mt-4 text-xs underline text-teal-400">Planejar estudo</button>
                </div>
              ) : (
                <div className="space-y-2">
                  {eventsForSelected.map(ev => {
                    const isDone = isEventFulfilledBySession(ev);
                    return (
                      <div key={ev.id} className={`agenda-event flex justify-between items-center gap-3 group ${isDone ? 'opacity-75 border-emerald-500/30 bg-emerald-950/10' : ''}`}>
                        <button
                          type="button"
                          onClick={() => handleToggleEventCompleted(ev.id)}
                          title={isDone ? 'Marcar como pendente' : 'Marcar bloco como concluído'}
                          className={`shrink-0 p-1 rounded-lg transition-colors ${isDone ? 'text-emerald-400' : 'text-slate-500 hover:text-emerald-300'}`}
                        >
                          <CheckCircle2 size={16} />
                        </button>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 font-medium leading-tight">
                            {ev.time && <span className="font-mono text-teal-300/90 tabular-nums text-xs tracking-wider">{ev.time}</span>}
                            <span className={isDone ? 'line-through text-slate-400' : ''}>{ev.title}</span>
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5 flex flex-wrap items-center gap-2 leading-none">
                            <span>{ev.subject}</span>
                            <span>• {ev.duration} min</span>
                            {isDone && <span className="text-[10px] font-bold text-emerald-400 uppercase">• Concluído</span>}
                          </div>
                          {ev.notes && <div className="text-xs text-slate-400 mt-0.5 line-clamp-1 leading-snug">{ev.notes}</div>}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleStartAgendaPomodoro(ev)}
                            title="Iniciar este bloco no Cronômetro Pomodoro"
                            className="px-2.5 py-1.5 rounded-lg bg-teal-500/15 hover:bg-teal-500/30 border border-teal-400/30 text-teal-200 text-xs font-bold inline-flex items-center gap-1 transition-colors"
                          >
                            <Play size={12} className="fill-current" /> Focar
                          </button>
                          <button onClick={() => deleteEvent(ev.id)} className="opacity-60 group-hover:opacity-100 text-rose-400 p-1.5" title="Remover bloco">
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Upcoming */}
            <div className="premium-card p-5">
              <div className="flex justify-between mb-3">
                <div className="micro-label">Próximos Compromissos</div>
                <div className="text-xs text-slate-500">{upcomingEvents.length} agendados</div>
              </div>
              {upcomingEvents.length === 0 && (
                <div className="text-xs text-slate-400 py-2">Sem compromissos futuros. Adicione blocos para se manter no trilho.</div>
              )}
              <div className="space-y-2">
                {upcomingEvents.map(ev => {
                  const isDone = isEventFulfilledBySession(ev);
                  return (
                    <div key={ev.id} className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.025] px-3 py-2 text-sm border border-white/5">
                      <div className="min-w-0 flex-1">
                        <div className={`font-medium leading-tight truncate ${isDone ? 'line-through text-slate-400' : ''}`}>{ev.title}</div>
                        <div className="text-[11px] text-teal-300/90">
                          {(() => {
                            const parsed = ev.date ? (parseNoonLocal(ev.date) || normalizeDate(ev.date)) : null;
                            return parsed && Number.isFinite(parsed.getTime()) ? format(parsed, 'dd/MM') : '--';
                          })()}
                          {ev.time ? ` • ${ev.time}` : ''}
                          {ev.duration ? ` • ${ev.duration}min` : ''}
                          {isDone ? ' • ✓' : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleStartAgendaPomodoro(ev)}
                          title="Iniciar no Pomodoro"
                          className="p-1.5 rounded-lg bg-teal-500/10 hover:bg-teal-500/25 text-teal-300 transition-colors"
                        >
                          <Play size={13} className="fill-current" />
                        </button>
                        <button onClick={() => deleteEvent(ev.id)} className="text-rose-400/70 hover:text-rose-400 p-1">
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* Add modal */}
        {showAdd && (
          <ModalPortal label="Novo Bloco de Estudo" className="fixed inset-0 bg-black/70 text-slate-200 flex items-center justify-center p-4 z-[2000]" onClose={() => setShowAdd(false)}>
            <div className="premium-card w-full max-w-md p-6" onClick={e => e.stopPropagation()}>
              <h3 className="font-extrabold text-xl mb-1 leading-tight">Novo Bloco de Estudo</h3>
              <div className="text-xs text-teal-400 mb-4">{format(selectedDate, "dd 'de' MMMM yyyy", { locale: ptBR })}</div>

              <div className="space-y-4">
                <div>
                  <label className="micro-label mb-1 block">Título / Foco</label>
                  <input value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-sm" placeholder="Revisão de Aritmética" />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="micro-label mb-1 block">Disciplina</label>
                    <select aria-label="Disciplina" value={form.categoryId} onChange={e => setForm({ ...form, categoryId: e.target.value })} className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-sm">
                      {categories.map(c => (
                        <option key={c.id} value={c.id}>{c.name}{categories.some(other => other !== c && other.name === c.name) ? ` (${c.id})` : ''}</option>
                      ))}
                      <option value="">Geral</option>
                    </select>
                  </div>
                  <div>
                    <label className="micro-label mb-1 block">Duração (min)</label>
                    <input type="number" min="1" value={form.duration} onChange={e => setForm({ ...form, duration: e.target.value })} className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-sm" />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="micro-label mb-1 block">Horário</label>
                    <input type="time" value={form.time} onChange={e => setForm({ ...form, time: e.target.value })} className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-sm font-mono" />
                  </div>
                  <div>
                    <label className="micro-label mb-1 block">Notas (opcional)</label>
                    <input value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} placeholder="Revisar erros do último simulado" className="w-full bg-black/40 border border-white/10 rounded-xl px-4 py-3 text-sm" />
                  </div>
                </div>
              </div>

              <div className="flex gap-3 mt-7">
                <button onClick={() => setShowAdd(false)} className="tool-btn secondary flex-1">Cancelar</button>
                <button onClick={addEvent} className="tool-btn flex-1">Agendar Bloco</button>
              </div>
            </div>
          </ModalPortal>
        )}

        {showAutoModal && (
          <ModalPortal label="Gerador de Grade Semanal Ótima" className="fixed inset-0 z-[2000] flex items-center justify-center bg-black/75 text-slate-200 backdrop-blur-md p-4" onClose={closePreview}>
            <div className="glass max-w-xl w-full p-6 rounded-3xl border border-indigo-400/25 shadow-2xl space-y-5 max-h-[85vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-black text-white flex items-center gap-2">
                    <Sparkles size={18} className="text-indigo-400" />
                    Gerador de Grade Semanal Ótima
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    {incoming ? 'Sugestão de Estatísticas. ' : ''}Próximos sete dias. Blocos manuais, concluídos e passados serão mantidos.
                  </p>
                </div>
                <button type="button" aria-label="Fechar" onClick={closePreview} className="text-slate-400 hover:text-white text-sm font-bold px-2">✕</button>
              </div>

              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">Horas disponíveis por dia (Dom → Sáb)</p>
                <div className="grid grid-cols-7 gap-2">
                  {['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'].map((lbl, idx) => (
                    <label key={lbl} className="flex flex-col items-center gap-1 text-[10px] text-slate-400">
                      <span className="font-bold">{lbl}</span>
                      <input
                        type="number"
                        min={0}
                        max={8}
                        step={0.5}
                        value={dailyHours[idx]}
                        onChange={(e) => {
                          const v = Math.max(0, Math.min(8, Number(e.target.value) || 0));
                          setDailyHours((prev) => prev.map((h, i) => (i === idx ? v : h)));
                        }}
                        className="w-full text-center bg-slate-900 border border-white/10 rounded-lg py-1.5 text-white font-mono text-xs"
                      />
                    </label>
                  ))}
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs">
                Limite semanal em horas
                <input type="number" min={0} max={56} step={0.5} value={budget ?? availableHours}
                  onChange={e => setBudget(e.target.value === '' ? '' : Math.min(56, Math.max(0, Number(e.target.value))))}
                  onBlur={() => setBudget(budget === '' ? null : effectiveBudget)}
                  className="w-20 bg-slate-900 border border-white/10 rounded-lg py-1.5 px-2 text-white font-mono" />
                <span className="text-slate-400">{availableHours}h disponíveis</span>
              </label>
              {effectiveBudget > availableHours && <p className="text-amber-300 text-xs">A grade respeitará o limite de cada dia.</p>}
              {!optimalPreview?.summary && <p className="text-slate-300 text-xs">Nenhum horário livre para uma matéria com peso positivo.</p>}
              {optimalPreview?.summary && (
                <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-3.5 text-xs space-y-2">
                  <div className="flex flex-wrap gap-3 font-mono text-indigo-300">
                    <span>{optimalPreview.summary.totalBlocks} blocos de {optimalPreview.summary.blockMinutes} min · {optimalPreview.summary.totalHours}h</span>
                    <span>• Início nobre: {optimalPreview.summary.peakStartHour}</span>
                    <span>• Cronotipo: {optimalPreview.summary.chronotype}</span>
                  </div>
                  <p className="text-xs text-slate-300">{optimalPreview.summary.reservedMinutes} min reservados · {optimalPreview.replacedIds.length} blocos automáticos serão substituídos.</p>
                  <div className="max-h-44 overflow-y-auto space-y-1.5 pt-1">
                    {optimalPreview.events.map((ev) => (
                      <div key={ev.id} className="flex items-center justify-between gap-2 text-[11px] bg-slate-900/70 rounded-lg px-2.5 py-1.5">
                        <span className="font-mono text-slate-400 shrink-0">{ev.date.slice(5)} {ev.time}</span>
                        <span className="text-slate-200 font-semibold truncate flex-1">{ev.title}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex gap-3">
                <button type="button" onClick={closePreview} className="tool-btn secondary flex-1">Cancelar</button>
                <button type="button" onClick={applyOptimalSchedule} className="tool-btn flex-1">Aplicar na Agenda</button>
              </div>
            </div>
          </ModalPortal>
        )}

        <ConfirmModal
          isOpen={!!eventToDelete}
          onClose={() => setEventToDelete(null)}
          onConfirm={handleConfirmDeleteEvent}
          title="Remover Compromisso"
          message={`Deseja remover o compromisso "${eventToDelete?.title || ''}" da sua agenda?`}
          confirmText="Remover"
          type="danger"
          icon={Trash2}
        />
      </div>
    </PageErrorBoundary>
  );
}
