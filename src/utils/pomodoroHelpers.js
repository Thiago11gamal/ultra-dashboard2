export const SPEED_OPTIONS = [1, 10, 100];
export const MAX_TARGET_CYCLES = 20;
export const MAX_TIME_LEFT_SECONDS = 24 * 3600;

export const POMODORO_PRESETS = [
  { id: 'classic', label: '25/5', work: 25, break: 5, longBreak: 15, name: 'Clássico' },
  { id: 'concurso', label: '50/10', work: 50, break: 10, longBreak: 20, name: 'Concurso' },
  { id: 'ultradian', label: '90/15', work: 90, break: 15, longBreak: 30, name: 'Ultradiano' }
];

export const asArray = (value) =>
  Array.isArray(value) ? value : Object.values(value || {});

export const safeArray = (value) =>
  asArray(value).filter(Boolean);

export function normalizeCategories(rawCategories) {
  return safeArray(rawCategories).map(category => ({
    ...category,
    tasks: safeArray(category.tasks)
  }));
}

export function toPositiveMinutes(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    const fb = Number(fallback);
    if (!Number.isFinite(fb) || fb <= 0) return 25;
    return Math.min(240, Math.max(1, Math.round(fb)));
  }
  return Math.min(240, Math.max(1, Math.round(n)));
}

export function formatTime(seconds) {
  const safe = Number(seconds);
  if (!Number.isFinite(safe) || safe < 0) return '00:00';
  const secsInt = Math.ceil(safe);
  const mins = Math.floor(secsInt / 60);
  const secs = secsInt % 60;
  return `${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

export function calculateETA(timeLeft, speed = 1) {
  const safeTime = Number(timeLeft);
  if (!Number.isFinite(safeTime) || safeTime <= 0) return null;
  const safeSpeed = SPEED_OPTIONS.includes(Number(speed)) ? Number(speed) : 1;
  const msRemaining = (safeTime * 1000) / safeSpeed;
  const d = new Date(Date.now() + msRemaining);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const stripDupSuffix = (val) => String(val ?? '').replace(/(?:__q\d+|-dup\d+-[a-zA-Z0-9_-]+)+$/, '');

export function matchesSubjectTask(t, subject) {
  if (!t || !subject || subject.taskId == null || subject.taskId === '') return false;
  if (t.categoryId != null && subject.categoryId != null && String(t.categoryId) !== String(subject.categoryId)) return false;
  const tid = String(subject.taskId);
  const cleanTid = stripDupSuffix(tid);
  const tIdStr = t.id != null ? String(t.id) : null;
  const cleanTId = tIdStr != null ? stripDupSuffix(tIdStr) : null;
  return (
    (tIdStr != null && (tIdStr === tid || (cleanTid && cleanTId === cleanTid))) ||
    (t.text != null && String(t.text) === tid) ||
    (t.title != null && String(t.title) === tid)
  );
}

/**
 * Checks if a category is compatible with the active Pomodoro subject.
 * Allows legacy/mock subjects without category metadata to still match.
 */
export function isActiveSubjectInCategory(category, subject) {
  if (!subject) return false;
  const hasSubjectCat = (subject.categoryId != null && subject.categoryId !== '') || Boolean(subject.category);
  if (!hasSubjectCat) return true;
  if (!category) return false;

  const sCatId = subject.categoryId != null ? String(subject.categoryId) : null;
  const sCatName = subject.category != null ? String(subject.category) : null;
  const cId = category.id != null ? String(category.id) : null;
  const cName = category.name != null ? String(category.name) : null;
  // Some legacy sessions stored the name itself as the category identifier.
  if (sCatId && cId && sCatId !== sCatName && sCatId !== cName) return cId === sCatId;

  return Boolean(
    (sCatId && (cId === sCatId || cName === sCatId)) ||
    (sCatName && (cName === sCatName || cId === sCatName))
  );
}

/**
 * Matches a task inside a specific category against the active Pomodoro subject,
 * preventing cross-category collisions when tasks share the same title/id.
 */
export function matchesActiveSubjectTask(category, task, subject, taskIdOverride = null) {
  if (!subject || !isActiveSubjectInCategory(category, subject)) return false;

  const activeId = subject.taskId;
  const requestedId = task?.id ?? taskIdOverride;
  if (activeId != null && activeId !== '' && requestedId != null && requestedId !== '') {
    if (stripDupSuffix(activeId) === stripDupSuffix(requestedId)) return true;
    // Before IDs were available, the title was the identifier.
    return [task?.title, task?.text].some(label => label && String(label) === String(activeId));
  }
  const label = subject.task ?? activeId;
  return label != null && label !== '' && [task?.title, task?.text].some(v => v != null && String(v) === String(label));
}

/**
 * Returns true if the candidate task/block is already loaded as the active Pomodoro session,
 * allowing cross-menu callers ("Continuar", Ctrl+K, Agenda, Retenção, Notas) to navigate
 * to /pomodoro without resetting the running timer or wiping localStorage state.
 */
export function isSubjectAlreadyActiveInPomodoro(pomodoroState, candidate, categoryObj = null, taskObj = null) {
  const active = pomodoroState?.activeSubject;
  if (!active || !candidate) return false;

  if (candidate.agendaEventId != null && active.agendaEventId != null) {
    return String(candidate.agendaEventId) === String(active.agendaEventId);
  }

  const effectiveCat = categoryObj || {
    id: candidate.categoryId ?? null,
    name: candidate.category ?? null,
  };
  const effectiveTask = taskObj || {
    id: candidate.taskId ?? null,
    title: candidate.task ?? null,
    text: candidate.task ?? null,
  };

  return matchesActiveSubjectTask(effectiveCat, effectiveTask, active, candidate.taskId ?? null);
}

export function findSubjectTaskInContest(contestData, subject) {
  if (!contestData || !subject) return { catTask: null, targetTask: null };
  const safeCats = asArray(contestData.categories);
  const cat = safeCats.find(c => c?.id != null && String(c.id) === String(subject.categoryId))
    ?? safeCats.find(c => c && (subject.categoryId != null || subject.category) && isActiveSubjectInCategory(c, subject));
  const catTasks = asArray(cat?.tasks);
  const catTask = catTasks.find(t => matchesSubjectTask(t, subject)) || null;

  const coachPlan = contestData.coachPlan;
  const coachTasks = Array.isArray(coachPlan)
    ? coachPlan
    : Array.isArray(coachPlan?.tasks)
      ? coachPlan.tasks
      : Object.values(coachPlan || {});
  const coachTask = coachTasks.find(t => matchesSubjectTask(t, subject)) || null;

  let plannerTask = null;
  if (contestData.coachPlanner && typeof contestData.coachPlanner === 'object') {
      for (const rawDayTasks of Object.values(contestData.coachPlanner)) {
        const dayTasks = asArray(rawDayTasks);
        const found = dayTasks.find(t => matchesSubjectTask(t, subject));
        if (found) {
          plannerTask = found;
          break;
        }
      }
    }

    return { catTask, targetTask: catTask || coachTask || plannerTask };
  }

  export function clearStudyingStatusInContest(prev, subject) {
    if (!prev || !subject) return prev;
    const resetList = (list) => asArray(list).map(t =>
      matchesSubjectTask(t, subject) && (t.status === 'studying' || (!t.completed && t.status && t.status !== 'idle'))
        ? { ...t, status: 'idle' }
        : t
    );
    const catsArray = asArray(prev.categories);
    const nextCategories = catsArray.map(c => {
      if (!c) return c;
      const shouldCheckCat = subject.categoryId === 'geral' || subject.categoryId === 'default' || isActiveSubjectInCategory(c, subject);
      return shouldCheckCat ? { ...c, tasks: resetList(c.tasks) } : c;
    });
    const isTaskActiveStatus = (t) => t && matchesSubjectTask(t, subject) && (t.status === 'studying' || (!t.completed && t.status && t.status !== 'idle'));
    const nextCoachPlan = Array.isArray(prev.coachPlan)
      ? resetList(prev.coachPlan)
      : (prev.coachPlan && typeof prev.coachPlan === 'object'
        ? (Array.isArray(prev.coachPlan.tasks)
          ? { ...prev.coachPlan, tasks: resetList(prev.coachPlan.tasks) }
          : Object.fromEntries(Object.entries(prev.coachPlan).map(([k, t]) => [k, isTaskActiveStatus(t) ? { ...t, status: 'idle' } : t])))
        : prev.coachPlan);
    let nextCoachPlanner = prev.coachPlanner;
    if (prev.coachPlanner && typeof prev.coachPlanner === 'object' && !Array.isArray(prev.coachPlanner)) {
      nextCoachPlanner = Object.fromEntries(
        Object.entries(prev.coachPlanner).map(([day, tasks]) => [day, Array.isArray(tasks) ? resetList(tasks) : tasks])
      );
    }
    return {
      ...prev,
      categories: nextCategories,
      ...(prev.coachPlan !== undefined ? { coachPlan: nextCoachPlan } : {}),
      ...(prev.coachPlanner !== undefined ? { coachPlanner: nextCoachPlanner } : {})
    };
  }

export const ALLOWED_RETURN_PATHS = [
  '/', '/dashboard', '/pomodoro', '/tasks', '/simulados', '/stats', '/evolution',
  '/coach', '/history', '/sessions', '/heatmap', '/retention', '/notes',
  '/flashcards', '/agenda'
];

export function resolveReturnPath(source, forceDashboard = false) {
  if (forceDashboard) return '/';
  const raw = String(source || '').trim();
  if (!raw) return '/pomodoro';
  const qIndex = raw.indexOf('?');
  const pathPart = qIndex >= 0 ? raw.slice(0, qIndex) : raw;
  const queryPart = qIndex >= 0 ? raw.slice(qIndex) : '';
  const normalized = pathPart.replace(/^\/+/, '');
  if (
    !normalized ||
    normalized === 'pomodoro' ||
    normalized === 'neural_core' ||
    normalized === 'side_panel' ||
    normalized === 'command_palette'
  ) {
    return '/pomodoro';
  }
  if (normalized === 'dashboard' || normalized === 'dashboard_selector') {
    return '/';
  }
  if (normalized === 'activity') {
    return '/heatmap';
  }
  const candidate = `/${normalized}`;
  return ALLOWED_RETURN_PATHS.includes(candidate) ? `${candidate}${queryPart}` : '/pomodoro';
}
