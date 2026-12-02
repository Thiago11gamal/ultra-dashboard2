import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { current, isDraft } from 'immer';
import { generateAIQuestions } from '../../services/aiQuestionService';
import { useAppStore } from '../../store/useAppStore';
import { useShallow } from 'zustand/react/shallow';
import { useToast } from '../../hooks/useToast';
import { getDateKey } from '../../utils/dateHelper';
import { generateId } from '../../utils/idGenerator';
import { safeClone } from '../../utils/safeClone';
import { isSubjectMatch, normalize } from '../../utils/normalization';
import SimuladoSetup from './SimuladoSetup';
import SimuladoPlayer from './SimuladoPlayer';
import SimuladoResults from './SimuladoResults';
import ConfirmModal from '../ConfirmModal';
import { applyAIResultsToDraft } from '../../utils/aiSaveHelper';
import { safeGetJSON, markStorageDirty } from '../../utils/storageSafe';
import { computeEffectiveScoreRatio, safeDomain } from '../../utils/measurement';
import { DEFAULT_SIMULADO_HISTORY_CAP } from '../../utils/simuladoReconciler';
import { clearUrgencyCache, clearTopicsCache } from '../../utils/coachCaches';
import { clearMcCache } from '../../utils/coachAdaptive';
import { syncAdaptiveFeatureFlags } from '../../engine/adaptive/adaptiveMaturityEngine';
import { nextAdaptiveDifficulty, estimateIRTAbility } from '../../engine/adaptive/irtEngine';
import { useAuth } from '../../context/useAuth';
import { isAdminUser } from '../../utils/adminAccess';

const normalizeAlternative = (value) =>
  String(value ?? '').trim().toUpperCase();

const hasAlternative = (question, value) => {
  const key = normalizeAlternative(value);
  return Boolean(key && Array.isArray(question?.alternativas) &&
    question.alternativas.some(alt => normalizeAlternative(alt?.letra) === key));
};

const fullExamSeconds = (questionCount, minutes, totalQuestions) =>
  Math.max(questionCount * 120, Math.round(((Number(minutes) || 240) * 60 * questionCount) /
    Math.max(20, Number(totalQuestions) || 100)));

const DIFFICULTIES = [
  { value: 'facil', label: 'Fácil' },
  { value: 'medio', label: 'Médio' },
  { value: 'dificil', label: 'Difícil' },
  { value: 'expert', label: 'Expert' },
];

const getAiSimStorageKey = (contestIdOverride = null) => {
  const activeId = contestIdOverride || useAppStore.getState().appState?.activeId || 'default';
  return `ai_simulado_draft:${activeId}`;
};

const getAiGenStorageKey = (contestIdOverride = null) => {
  const activeId = contestIdOverride || useAppStore.getState().appState?.activeId || 'default';
  return `ai_simulado_generating:${activeId}`;
};

const safeLocalSet = (key, value) => {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (err) {
    console.warn('[AI Sim] Falha ao gravar no localStorage:', err?.message || err);
    return false;
  }
};

const safeLocalRemove = (key) => {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore storage removal errors
  }
};

function resolveMixedQuestionMeta(q, idx, targets = [], catsArray = []) {
  const safeTargets = Array.isArray(targets) ? targets.filter(Boolean) : [];
  const rawMateria = String(q?.materia || '').trim();
  const rawAssunto = String(q?.assunto || '').replace(/\s*\(Nível:.*?\)\s*$/i, '').trim();
  const isGenericMateria = !rawMateria || /^simulado personalizado$/i.test(rawMateria);
  const isMultilineAssunto = /-\s*Mat[eé]ria:/i.test(rawAssunto);

  const matchedCat = !isGenericMateria
    ? catsArray.find(c => c && isSubjectMatch(c.name, rawMateria))
    : null;

  if (matchedCat) {
    const safeCatTasks = Array.isArray(matchedCat.tasks) ? matchedCat.tasks : Object.values(matchedCat.tasks || {});
    const matchedTask = !isMultilineAssunto
      ? safeCatTasks.find(t => t && normalize(t.title || t.text || '') === normalize(rawAssunto))
      : null;
    const fallbackTarget = safeTargets.find(t => t.catId === matchedCat.id || isSubjectMatch(t.materia, matchedCat.name));
    const resolvedAssunto = matchedTask
      ? (matchedTask.title || matchedTask.text || rawAssunto)
      : (!isMultilineAssunto && rawAssunto ? rawAssunto : (fallbackTarget?.assunto || 'Geral'));
    return {
      materia: matchedCat.name,
      assunto: resolvedAssunto,
      realCategoryId: matchedCat.id,
      realTaskId: matchedTask?.id || fallbackTarget?.taskId || null,
    };
  }

  if (safeTargets.length > 0) {
    const targetByAssunto = !isMultilineAssunto && rawAssunto
      ? safeTargets.find(t => normalize(t.assunto) === normalize(rawAssunto))
      : null;
    const chosen = targetByAssunto || safeTargets[idx % safeTargets.length];
    return {
      materia: chosen.materia || rawMateria || 'Geral',
      assunto: chosen.assunto || (!isMultilineAssunto && rawAssunto ? rawAssunto : 'Geral'),
      realCategoryId: chosen.catId || null,
      realTaskId: chosen.taskId || null,
    };
  }

  return {
    materia: !isGenericMateria ? rawMateria : 'Geral',
    assunto: !isMultilineAssunto && rawAssunto ? rawAssunto : 'Geral',
    realCategoryId: q?.realCategoryId || null,
    realTaskId: q?.realTaskId || null,
  };
}

const LOADING_MESSAGES = [
  "Iniciando Motor Analítico...",
  "Identificando Banca Examinadora...",
  "Cruzando Jurisprudências Recentes...",
  "Formulando Enunciados Inéditos...",
  "Calibrando Nível de Dificuldade...",
  "Ajustando Pegadinhas e Casos Práticos...",
  "Finalizando Pacote de Questões..."
];

// ✅ FIX C07: Usa crypto.randomUUID() quando disponível, eliminando o
// contador mutável que pode colidir após HMR (Hot Module Replacement).
// Fallback para Date.now() + random longo quando crypto não existe.
function nextAiId(prefix = 'ai') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  // Fallback: timestamp de alta precisão + random duplo
  const time = (typeof performance !== 'undefined' && performance.now)
    ? performance.now().toString(36).replace('.', '')
    : '';
  const rand = () => Math.random().toString(36).substring(2, 11);
  return `${prefix}-${Date.now().toString(36)}-${time}-${rand()}${rand()}`;
}

const EMPTY_CATEGORIES = Object.freeze([]);

export default function AIGeneratedSimulado({ drillRequest = null, onDrillConsumed = null, onMenu } = {}) {
  const setData = useAppStore(state => state.setData);
  const activeId = useAppStore(state => state.appState?.activeId || 'default');
  const { rawCategories, contestPenalty, contestBoard, contestSimuladoRows, contestExamDuration } = useAppStore(useShallow(state => {
    const active = state.appState?.contests?.[state.appState?.activeId];
    return {
      rawCategories: active?.categories || EMPTY_CATEGORIES,
      contestPenalty: Number(active?.penaltyPerWrong) || 0,
      contestBoard: active?.examBoard || '',
      contestSimuladoRows: active?.simuladoRows || EMPTY_CATEGORIES,
      contestExamDuration: Number(active?.examDurationMinutes) || 240,
    };
  }));
  const categories = useMemo(
    () => (Array.isArray(rawCategories) ? rawCategories : Object.values(rawCategories || {})).filter(Boolean),
    [rawCategories]
  );
  const simuladoRowsList = useMemo(
    () => (Array.isArray(contestSimuladoRows) ? contestSimuladoRows : Object.values(contestSimuladoRows || {})).filter(Boolean),
    [contestSimuladoRows]
  );
  const showToast = useToast();
  const isAdmin = isAdminUser(useAuth()?.currentUser || null);

  const [step, setStep] = useState('setup');
  const [form, setForm] = useState({
    categoryId: '', taskId: '', materia: '', assunto: '',
    dificuldade: 'medio', quantidade: 10,
  });
  const [questions, setQuestions] = useState([]);
  const [answers, setAnswers] = useState({});
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [results, setResults] = useState(null);
  const [timeLeft, setTimeLeft] = useState(45 * 60);
  const [timerActive, setTimerActive] = useState(false);
  const [showReview, setShowReview] = useState(false);
  const [loadingMsgIdx, setLoadingMsgIdx] = useState(0);
  const [timePerQuestion, setTimePerQuestion] = useState({});
  const [confidences, setConfidences] = useState({});
  const [errorTypes, setErrorTypes] = useState({});
  const [lastSessionBatchId, setLastSessionBatchId] = useState(null);
  const [showEscapeConfirm, setShowEscapeConfirm] = useState(false);

  const mountedRef = useRef(true);
  const restoredContestIdRef = useRef(null);
  const sessionContestIdRef = useRef(activeId);
  const abortControllerRef = useRef(null);
  const activeGenerationRef = useRef(null);

  const stepRef = useRef(step);
  const latestAnswersRef = useRef(answers);
  const latestConfidencesRef = useRef(confidences);
  const latestQuestionsRef = useRef(questions);
  const latestFormRef = useRef(form);
  const isFinishingRef = useRef(false);
  const latestCurrentIndexRef = useRef(currentIndex);
  const latestTimePerQuestionRef = useRef(timePerQuestion);
  const latestTimeLeftRef = useRef(timeLeft);
  const simStartMsRef = useRef(null);
  const activeElapsedSecsRef = useRef(0);
  const totalAllowedTimeRef = useRef(0);

  useEffect(() => { stepRef.current = step; }, [step]);

  const persistDraftImmediately = useCallback((targetContestId = null) => {
    const contestKey = targetContestId || sessionContestIdRef.current;
    if (stepRef.current === 'playing' && latestQuestionsRef.current.length > 0) {
      try {
        const draft = {
          version: 1,
          form: latestFormRef.current,
          questions: latestQuestionsRef.current,
          answers: latestAnswersRef.current,
          confidences: latestConfidencesRef.current,
          totalAllowedTime: totalAllowedTimeRef.current,
          currentIndex: latestCurrentIndexRef.current,
          timeLeft: latestTimeLeftRef.current,
          timePerQuestion: latestTimePerQuestionRef.current,
          simStartMs: simStartMsRef.current,
          activeElapsedSecs: activeElapsedSecsRef.current,
          savedAt: Date.now()
        };
        localStorage.setItem(getAiSimStorageKey(contestKey), JSON.stringify(draft));
      } catch (e) {
        console.warn('[Draft] Falha ao salvar rascunho imediato:', e);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const onBeforeUnload = () => persistDraftImmediately();
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('beforeunload', onBeforeUnload);
      // G-20 FIX: Salvar draft imediatamente ao desmontar usando o concurso dono da sessão
      persistDraftImmediately(sessionContestIdRef.current);
      // ✅ FIX: Abortar request pendente ao desmontar
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [persistDraftImmediately]);

  useEffect(() => { latestAnswersRef.current = answers; }, [answers]);
  useEffect(() => { latestConfidencesRef.current = confidences; }, [confidences]);
  useEffect(() => { latestQuestionsRef.current = questions; }, [questions]);
  useEffect(() => { latestFormRef.current = form; }, [form]);
  useEffect(() => { latestCurrentIndexRef.current = currentIndex; }, [currentIndex]);
  useEffect(() => { latestTimePerQuestionRef.current = timePerQuestion; }, [timePerQuestion]);
  useEffect(() => { latestTimeLeftRef.current = timeLeft; }, [timeLeft]);

  // FIX: Draft persist com debounce de 5s (não a cada segundo)
  const draftTimeoutRef = useRef(null);

  useEffect(() => {
    if (step === 'playing' && questions.length > 0) {
      const targetContestId = sessionContestIdRef.current;
      if (draftTimeoutRef.current) clearTimeout(draftTimeoutRef.current);
      draftTimeoutRef.current = setTimeout(() => persistDraftImmediately(targetContestId), 5000);
    }
    return () => {
      if (draftTimeoutRef.current) clearTimeout(draftTimeoutRef.current);
    };
  }, [step, questions, answers, confidences, currentIndex, form, persistDraftImmediately]);

  // FIX: Reagir à troca de concurso (activeId) salvando o rascunho anterior e restaurando o do novo concurso
  useEffect(() => {
    const prevContestId = sessionContestIdRef.current;
    if (prevContestId && prevContestId !== activeId) {
      if (draftTimeoutRef.current) {
        clearTimeout(draftTimeoutRef.current);
        draftTimeoutRef.current = null;
      }
      persistDraftImmediately(prevContestId);
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      activeGenerationRef.current = null;
      isFinishingRef.current = false;
      stepRef.current = 'setup';
      latestQuestionsRef.current = [];
      latestAnswersRef.current = {};
      latestTimePerQuestionRef.current = {};
      activeElapsedSecsRef.current = 0;
      simStartMsRef.current = null;
      sessionContestIdRef.current = activeId;
      setStep('setup');
      setQuestions([]);
      setAnswers({});
      setConfidences({});
      setErrorTypes({});
      totalAllowedTimeRef.current = 0;
      setTimePerQuestion({});
      setCurrentIndex(0);
      setResults(null);
      setTimerActive(false);
      setIsLoading(false);
      setShowReview(false);
      setForm({
        categoryId: '', taskId: '', materia: '', assunto: '',
        dificuldade: 'medio', quantidade: 10,
      });
    } else {
      sessionContestIdRef.current = activeId;
    }

    if (restoredContestIdRef.current === activeId) return;
    restoredContestIdRef.current = activeId;

    let timeoutId1;
    let timeoutId2;
    let cancelled = false;

    const gen = safeGetJSON(getAiGenStorageKey(activeId), null);
    if (gen) {
      if (gen.status === 'done' && gen.questions?.length > 0) {
        timeoutId1 = setTimeout(() => {
          if (cancelled) return;

          const f = gen.form || {};
          setForm({
            categoryId: f.categoryId || '', taskId: f.taskId || '',
            materia: f.materia || '', assunto: f.assunto || '',
            dificuldade: f.dificuldade || 'medio', quantidade: f.quantidade || 10,
            ...(Array.isArray(f.targets) ? { targets: f.targets } : {}),
          });

          // ✅ FIX: Ler categories do store ATUAL, não da closure
          const currentCategories = useAppStore.getState().appState?.contests?.[
            activeId
          ]?.categories || [];
          const catsArray = (Array.isArray(currentCategories)
            ? currentCategories
            : Object.values(currentCategories || {})).filter(Boolean);

          const cat = catsArray.find(c => c.id === f.categoryId);
          const safeCatTasks = cat ? (Array.isArray(cat.tasks) ? cat.tasks : Object.values(cat.tasks || {})).filter(Boolean) : [];
          const tsk = safeCatTasks.find(t => t && t.id === f.taskId);
          const isMixed = f.categoryId === 'mixed';

          const normalizedQuestions = gen.questions.map((q, idx) => {
            if (isMixed) {
              const resolved = resolveMixedQuestionMeta(q, idx, f.targets, catsArray);
              return {
                ...q,
                id: q.id || nextAiId('ai-bg'),
                categoryId: 'mixed',
                taskId: 'mixed',
                realCategoryId: resolved.realCategoryId,
                realTaskId: resolved.realTaskId,
                materia: resolved.materia,
                assunto: resolved.assunto,
              };
            }
            return {
              ...q,
              id: q.id || nextAiId('ai-bg'),
              categoryId: f.categoryId, taskId: f.taskId,
              materia: cat?.name || q.materia || f.materia,
              assunto: tsk ? (tsk.title || tsk.text || f.assunto) : (q.assunto || f.assunto),
            };
          });

          isFinishingRef.current = false;
          setQuestions(normalizedQuestions);
          setAnswers({});
          setConfidences({});
          setErrorTypes({});
          totalAllowedTimeRef.current = normalizedQuestions.length * 3 * 60;
          setTimePerQuestion({});
          setCurrentIndex(0);
          setTimeLeft(normalizedQuestions.length * 3 * 60);
          setStep('playing');
          setTimerActive(true);
          simStartMsRef.current = Date.now();
          activeElapsedSecsRef.current = 0;
          setShowReview(false);
          setIsLoading(false);
          safeLocalRemove(getAiGenStorageKey(activeId));
          showToast(`${normalizedQuestions.length} questões geradas com sucesso!`, 'success');
        }, 0);
        return () => { cancelled = true; clearTimeout(timeoutId1); clearTimeout(timeoutId2); restoredContestIdRef.current = null; };
      } else if (gen.status === 'error') {
        timeoutId1 = setTimeout(() => {
          if (cancelled) return;
          showToast(gen.errorMessage || 'Erro ao gerar questões em segundo plano.', 'error');
          safeLocalRemove(getAiGenStorageKey(activeId));
          setIsLoading(false);
        }, 0);
        return () => { cancelled = true; clearTimeout(timeoutId1); clearTimeout(timeoutId2); restoredContestIdRef.current = null; };
      } else if (gen.status === 'generating') {
        timeoutId1 = setTimeout(() => {
          if (cancelled) return;
          const f = gen.form || {};
          setForm({
            categoryId: f.categoryId || '', taskId: f.taskId || '',
            materia: f.materia || '', assunto: f.assunto || '',
            dificuldade: f.dificuldade || 'medio', quantidade: f.quantidade || 10,
            ...(Array.isArray(f.targets) ? { targets: f.targets } : {}),
          });
          setIsLoading(true);
          setStep('setup');
          if (activeGenerationRef.current) {
            activeGenerationRef.current.then((normalizedQuestions) => {
              if (cancelled || !mountedRef.current) return;
              if (normalizedQuestions && normalizedQuestions.length > 0) {
                isFinishingRef.current = false;
                setQuestions(normalizedQuestions);
                setAnswers({});
                setConfidences({});
                setErrorTypes({});
                totalAllowedTimeRef.current = normalizedQuestions.length * 3 * 60;
                setTimePerQuestion({});
                setCurrentIndex(0);
                setTimeLeft(normalizedQuestions.length * 3 * 60);
                setStep('playing');
                setTimerActive(true);
                simStartMsRef.current = Date.now();
                activeElapsedSecsRef.current = 0;
                setIsLoading(false);
                safeLocalRemove(getAiGenStorageKey(activeId));
                showToast(`${normalizedQuestions.length} questões geradas com sucesso!`, 'success');
              }
            }).catch((error) => {
              if (cancelled || !mountedRef.current) return;
              setIsLoading(false);
              safeLocalRemove(getAiGenStorageKey(activeId));
              showToast(error.message || 'Erro ao gerar questões.', 'error');
            });
          } else {
            const age = Date.now() - (gen.startedAt || 0);
            safeLocalRemove(getAiGenStorageKey(activeId));
            setIsLoading(false);
            if (age <= 5 * 60 * 1000) {
              showToast('A geração anterior foi interrompida. Gere novamente.', 'warning');
            }
          }
        }, 0);
        return () => { cancelled = true; clearTimeout(timeoutId1); clearTimeout(timeoutId2); restoredContestIdRef.current = null; };
      }
    }

    const draft = safeGetJSON(getAiSimStorageKey(activeId), null);
    if (draft) {
      function isSimuladoDraftValid(d) {
        if (!d || typeof d !== 'object') return false;

        const draftVersion = Number(d.version ?? 1);
        if (!Number.isFinite(draftVersion) || draftVersion !== 1) return false;
        if (!Array.isArray(d.questions) || d.questions.length === 0) return false;
        const savedAt = Number(d.savedAt || 0);
        if (!Number.isFinite(savedAt) || savedAt <= 0) return false;
        const age = Date.now() - savedAt;
        return age >= 0 && age < 24 * 60 * 60 * 1000;
      }

      if (isSimuladoDraftValid(draft)) {
        timeoutId2 = setTimeout(() => {
          if (cancelled) return;

          const f = draft.form || {};
          let restoredForm = {
            categoryId: f.categoryId || '', taskId: f.taskId || '',
            materia: f.materia || '', assunto: f.assunto || '',
            dificuldade: f.dificuldade || 'medio', quantidade: f.quantidade || 10,
            ...(Array.isArray(f.targets) ? { targets: f.targets } : {}),
            ...(f.fullExamMode === true ? { fullExamMode: true } : {}),
          };

          // ✅ FIX: Validar contra categories do store ATUAL
          const currentCategories = useAppStore.getState().appState?.contests?.[
            activeId
          ]?.categories || [];
          const catsArray = (Array.isArray(currentCategories)
            ? currentCategories
            : Object.values(currentCategories || {})).filter(Boolean);

          // C-14 FIX: Validar que a categoria do draft existe no concurso ATUAL
          const cat = catsArray.find(c => c && c.id === f.categoryId);
          if (!cat && f.categoryId && f.categoryId !== 'mixed') {
            // Categoria não existe mais — descartar draft
            safeLocalRemove(getAiSimStorageKey(activeId));
            safeLocalRemove(getAiGenStorageKey(activeId));
            return;
          }
          const safeTasks = cat ? (Array.isArray(cat.tasks) ? cat.tasks : Object.values(cat.tasks || {})).filter(Boolean) : [];
          const tsk = safeTasks.find(t => t && t.id === f.taskId);

          if (restoredForm.taskId && restoredForm.taskId !== 'mixed' && !tsk) {
            restoredForm = { ...restoredForm, taskId: '', assunto: '' };
          }

          const questions = Array.isArray(draft.questions) ? draft.questions : [];
          const answers = Object.fromEntries(questions
            .filter(q => hasAlternative(q, draft.answers?.[q?.id]))
            .map(q => [q.id, normalizeAlternative(draft.answers[q.id])]));
          const maxIndex = Math.max(0, questions.length - 1);
          const currentIndex = Number.isInteger(draft.currentIndex)
            ? Math.min(Math.max(draft.currentIndex, 0), maxIndex) : 0;
          const contest = useAppStore.getState().appState?.contests?.[activeId];
          const legacyDuration = f.fullExamMode === true
            ? fullExamSeconds(questions.length, contest?.examDurationMinutes, contest?.examTotalQuestions)
            : questions.length * 3 * 60;
          const totalAllowedTime = Number.isFinite(draft.totalAllowedTime) && draft.totalAllowedTime > 0
            ? draft.totalAllowedTime : Math.max(legacyDuration, Number.isFinite(draft.timeLeft) ? draft.timeLeft : 0);
          totalAllowedTimeRef.current = totalAllowedTime;
          const timeLeft = Number.isFinite(draft.timeLeft)
            ? Math.min(totalAllowedTime, Math.max(0, draft.timeLeft)) : totalAllowedTime;
          const elapsedSeconds = Math.max(0, totalAllowedTime - timeLeft);

          setForm(restoredForm);
          setQuestions(questions);
          setAnswers(answers);
          setConfidences(draft.confidences || {});
          setErrorTypes({});
          setTimePerQuestion(draft.timePerQuestion || {});
          setCurrentIndex(currentIndex);
          setTimeLeft(timeLeft);
          setStep('playing');
          setTimerActive(true);

          activeElapsedSecsRef.current = Number.isFinite(Number(draft.activeElapsedSecs))
            ? Math.max(0, Number(draft.activeElapsedSecs))
            : elapsedSeconds;
          simStartMsRef.current = Number.isFinite(Number(draft.simStartMs))
            ? Number(draft.simStartMs)
            : Date.now() - elapsedSeconds * 1000;
        }, 0);
      }
    }

    return () => {
      cancelled = true;
      clearTimeout(timeoutId1);
      clearTimeout(timeoutId2);
      restoredContestIdRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  const handleInputChange = (field, value) => {
    setForm(prev => ({ ...prev, [field]: value }));
  };

  const computeTriForCategory = useCallback((cat) => {
    if (!cat) return null;
    const catHist = Array.isArray(cat?.simuladoStats?.history)
      ? cat.simuladoStats.history
      : Object.values(cat?.simuladoStats?.history || {});
    const matchingRows = simuladoRowsList.filter(
      (r) => r && ((cat.id && r.categoryId === cat.id) || isSubjectMatch(r.subject, cat.name))
    );
    const entries = [...catHist, ...matchingRows];
    if (!entries.length) return null;
    return estimateIRTAbility(entries, {
      minScore: Number.isFinite(Number(cat.minScore)) ? Number(cat.minScore) : 0,
      maxScore: Number(cat.maxScore) > 0 ? Number(cat.maxScore) : 100,
    });
  }, [simuladoRowsList]);

  const handleCategorySelect = (catId) => {
    const cat = categories.find(c => c && c.id === catId);
    const tri = cat ? computeTriForCategory(cat) : null;
    setForm(prev => ({
      ...prev,
      categoryId: catId || '',
      materia: cat ? cat.name : '',
      taskId: '',
      assunto: '',
      ...(tri?.hasData && tri.recommendedDifficulty ? { dificuldade: tri.recommendedDifficulty } : {}),
    }));
  };

  const selectedCategory = categories.find(c => c && c.id === form.categoryId);
  const triRecommendation = useMemo(
    () => (selectedCategory ? computeTriForCategory(selectedCategory) : null),
    [selectedCategory, computeTriForCategory]
  );

  useEffect(() => {
    if (!drillRequest?.items?.length) return;
    const targets = [];
    const seen = new Set();
    drillRequest.items.forEach((err) => {
      const key = `${err.subject || ''}|${err.topic || ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({
        catId: err.categoryId || null,
        taskId: err.taskId || null,
        materia: err.subject || 'Geral',
        assunto: err.topic || 'Geral',
      });
    });
    const timer = setTimeout(() => {
      if (targets.length > 0) {
        const assuntoStr = targets.map((t) => `- Matéria: ${t.materia} | Assunto: ${t.assunto} (Caderno de Erros)`).join('\n');
        setForm((prev) => ({
          ...prev,
          categoryId: 'mixed',
          taskId: 'mixed',
          materia: 'Revisão do Caderno de Erros',
          assunto: assuntoStr,
          quantidade: Math.min(15, Math.max(5, drillRequest.items.length)),
          targets,
        }));
        setStep('setup');
        showToast(`Caderno de Erros carregado (${targets.length} foco(s)). Clique em GERAR SIMULADO!`, 'info');
      }
      if (typeof onDrillConsumed === 'function') onDrillConsumed();
    }, 0);
    return () => clearTimeout(timer);
  }, [drillRequest, onDrillConsumed, showToast]);

  const handleTaskSelect = (tskId) => {
    const cat = categories.find(c => c && c.id === form.categoryId);
    const rawCatTasks = cat?.tasks || [];
    const safeCatTasks = (Array.isArray(rawCatTasks) ? rawCatTasks : Object.values(rawCatTasks || {})).filter(Boolean);
    const tsk = safeCatTasks.find(t => t && t.id === tskId);
    setForm(prev => ({
      ...prev, taskId: tskId || '',
      assunto: tsk ? (tsk.title || tsk.text || '') : '',
    }));
  };

  const rawTasks = selectedCategory?.tasks || [];
  const availableTasks = (Array.isArray(rawTasks) ? rawTasks : Object.values(rawTasks || {})).filter(Boolean);

  // Modo Prova Completa (Edital): distribui questões proporcionalmente pelos pesos do edital + banca + tempo real
  const generateFullExamSimulado = async () => {
    const validCats = categories.filter((c) => c && c.name);
    if (validCats.length === 0) {
      showToast('Cadastre matérias no Dashboard primeiro.', 'warning');
      return;
    }
    const totalWeight = validCats.reduce((acc, c) => acc + Math.max(1, Number(c.weight) || 10), 0) || 1;
    const maxFullExamQ = isAdmin ? 50 : 20;
    const totalQuestions = Math.min(maxFullExamQ, Math.max(10, validCats.length * 3));
    const weightedTargets = validCats
      .sort((a, b) => (Number(b.weight) || 10) - (Number(a.weight) || 10))
      .slice(0, isAdmin ? 20 : 8)
      .map((cat) => {
        const catTasks = (Array.isArray(cat.tasks) ? cat.tasks : Object.values(cat.tasks || {})).filter(Boolean);
        const pickTask = catTasks.find((t) => !t.completed) || catTasks[0];
        const share = Math.max(1, Math.round(((Number(cat.weight) || 10) / totalWeight) * totalQuestions));
        return {
          catId: cat.id,
          taskId: pickTask?.id || null,
          materia: cat.name,
          assunto: pickTask?.title || pickTask?.text || 'Conteúdo Geral do Edital',
          share,
        };
      });

    const assuntoString = weightedTargets
      .map((t) => `- Matéria: ${t.materia} (~${t.share} questões) | Assunto: ${t.assunto}`)
      .join('\n');
    const serializedTargets = weightedTargets.map(({ catId, taskId, materia, assunto }) => ({ catId, taskId, materia, assunto }));
    const currentCategoriesSnapshot = [...categories];
    const previousForm = { ...form };
    const genForm = {
      categoryId: 'mixed',
      taskId: 'mixed',
      materia: 'Modo Prova Completa (Edital)',
      assunto: assuntoString,
      dificuldade: form.dificuldade || 'dificil',
      quantidade: totalQuestions,
      targets: serializedTargets,
      fullExamMode: true,
    };

    setForm(genForm);
    setIsLoading(true);
    const genContestId = sessionContestIdRef.current;
    const activeContestObj = useAppStore.getState().appState?.contests?.[genContestId];
    const activeContestName = activeContestObj?.name || activeContestObj?.contestName || 'Concurso Geral';
    const activeExamBoard = activeContestObj?.examBoard && activeContestObj.examBoard !== 'PADRAO' ? activeContestObj.examBoard : '';

    if (abortControllerRef.current) abortControllerRef.current.abort();
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;

    const localPromise = (async () => {
      try {
        const generated = await generateAIQuestions({
          materia: 'Simulado Prova Completa Proporcional ao Edital',
          assunto: assuntoString,
          dificuldade: genForm.dificuldade,
          quantidade: totalQuestions,
          contestName: activeContestName,
          examBoard: activeExamBoard,
          signal,
        });
        if (signal.aborted) return null;
        if (!Array.isArray(generated) || generated.length === 0) throw new Error('A IA não gerou questões válidas.');
        return generated.map((q, idx) => {
          const resolved = resolveMixedQuestionMeta(q, idx, serializedTargets, currentCategoriesSnapshot);
          return {
            ...q,
            id: q.id || nextAiId('ai-exam'),
            categoryId: 'mixed',
            taskId: 'mixed',
            realCategoryId: resolved.realCategoryId,
            realTaskId: resolved.realTaskId,
            materia: resolved.materia,
            assunto: resolved.assunto,
          };
        });
      } catch (err) {
        if (signal.aborted) return null;
        throw err;
      }
    })();
    activeGenerationRef.current = localPromise;

    try {
      const normalizedQuestions = await localPromise;
      if (!mountedRef.current || signal.aborted || !normalizedQuestions?.length) return;
      const proportionalSecs = fullExamSeconds(normalizedQuestions.length, contestExamDuration, activeContestObj?.examTotalQuestions);
      isFinishingRef.current = false;
      setQuestions(normalizedQuestions);
      setAnswers({});
      setConfidences({});
      setErrorTypes({});
      setTimePerQuestion({});
      setCurrentIndex(0);
      totalAllowedTimeRef.current = proportionalSecs;
      setTimeLeft(proportionalSecs);
      setStep('playing');
      setTimerActive(true);
      simStartMsRef.current = Date.now();
      activeElapsedSecsRef.current = 0;
      setShowReview(false);
      showToast(`Prova Completa (${normalizedQuestions.length}q${activeExamBoard ? ` · ${activeExamBoard}` : ''}) iniciada!`, 'success');
    } catch (error) {
      if (!mountedRef.current || signal.aborted) return;
      setForm(previousForm);
      showToast(error.message || 'Erro ao gerar Prova Completa.', 'error');
    } finally {
      if (activeGenerationRef.current === localPromise) {
        activeGenerationRef.current = null;
        if (mountedRef.current) setIsLoading(false);
      }
    }
  };

  const generatePersonalizedSimulado = async () => {
    const allTasks = [];
    categories.filter(Boolean).forEach(cat => {
      const stats = cat.simuladoStats;
      const level = stats?.level || 'BAIXO';
      const avg = stats?.average || 0;
      const catTasksRaw = cat.tasks || [];
      const safeCatTasks = (Array.isArray(catTasksRaw) ? catTasksRaw : Object.values(catTasksRaw || {})).filter(Boolean);
      safeCatTasks.forEach(tsk => {
        const title = String(tsk.title || tsk.text || '').trim();
        if (title) {
          allTasks.push({ catId: cat.id, taskId: tsk.id, materia: cat.name, assunto: title, level, avg });
        }
      });
    });
    const levelScore = { 'BAIXO': 1, 'MÉDIO': 2, 'ALTO': 3 };
    allTasks.sort((a, b) => {
      const lsA = levelScore[a.level] || 1;
      const lsB = levelScore[b.level] || 1;
      if (lsA !== lsB) return lsA - lsB;
      return a.avg - b.avg;
    });
    const worstTasks = allTasks.slice(0, 5);
    if (worstTasks.length === 0) {
      showToast('Cadastre matérias e assuntos no Dashboard primeiro.', 'warning');
      return;
    }
    const assuntoString = worstTasks.map(t => `- Matéria: ${t.materia} | Assunto: ${t.assunto} (Nível: ${t.level})`).join('\n');
    const avgDifficulty = worstTasks.reduce((acc, t) => acc + (levelScore[t.level] || 1), 0) / worstTasks.length;
    let adaptiveDifficulty = 'medio';
    if (avgDifficulty >= 2.5) adaptiveDifficulty = 'expert';
    else if (avgDifficulty >= 1.5) adaptiveDifficulty = 'dificil';

    const serializedTargets = worstTasks.map(t => ({
      catId: t.catId,
      taskId: t.taskId,
      materia: t.materia,
      assunto: t.assunto,
    }));
    const currentCategoriesSnapshot = [...categories];
    const previousForm = { ...form };
    setForm(prev => ({
      ...prev, categoryId: 'mixed', taskId: 'mixed',
      materia: 'Simulado Personalizado', assunto: assuntoString,
      dificuldade: adaptiveDifficulty, quantidade: 10,
      targets: serializedTargets,
    }));
    setIsLoading(true);

    const genForm = {
      categoryId: 'mixed', taskId: 'mixed',
      materia: 'Simulado Personalizado', assunto: assuntoString,
      dificuldade: adaptiveDifficulty, quantidade: 10,
      targets: serializedTargets,
    };
    const genContestId = sessionContestIdRef.current;
    const genState = { status: 'generating', form: genForm, startedAt: Date.now() };
    safeLocalSet(getAiGenStorageKey(genContestId), JSON.stringify(genState));
    const activeContestObj = useAppStore.getState().appState?.contests?.[genContestId];
    const activeContestName = activeContestObj?.name || activeContestObj?.contestName || 'Concurso Geral';
    const activeExamBoard = activeContestObj?.examBoard && activeContestObj.examBoard !== 'PADRAO' ? activeContestObj.examBoard : '';

    // FIX: Usar ref em vez de variável de módulo
    // ✅ FIX: Criar AbortController para esta geração
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;

    const localPromise = (async () => {
      try {
        const generated = await generateAIQuestions({
          materia: 'Simulado Personalizado', assunto: assuntoString,
          dificuldade: adaptiveDifficulty, quantidade: 10, contestName: activeContestName,
          examBoard: activeExamBoard,
          signal,
        });

        // ✅ FIX: Verificar se foi abortado antes de processar
        if (signal.aborted) return null;

        if (!Array.isArray(generated) || generated.length === 0) {
          throw new Error('A IA não gerou questões válidas.');
        }
        const normalizedQuestions = generated.map((q, idx) => {
          const resolved = resolveMixedQuestionMeta(q, idx, serializedTargets, currentCategoriesSnapshot);
          return {
            ...q,
            id: q.id || nextAiId('ai-pers'),
            categoryId: 'mixed',
            taskId: 'mixed',
            realCategoryId: resolved.realCategoryId,
            realTaskId: resolved.realTaskId,
            materia: resolved.materia,
            assunto: resolved.assunto,
          };
        });
        if (signal.aborted) {
          safeLocalRemove(getAiGenStorageKey(genContestId));
          return null;
        }
        safeLocalSet(getAiGenStorageKey(genContestId), JSON.stringify({
          status: 'done', form: genForm, questions: normalizedQuestions, completedAt: Date.now(),
        }));
        return normalizedQuestions;
      } catch (err) {
        if (signal.aborted) {
          safeLocalRemove(getAiGenStorageKey(genContestId));
          return null; // ✅ FIX: Ignorar erros de abort
        }
        safeLocalSet(getAiGenStorageKey(genContestId), JSON.stringify({
          status: 'error', errorMessage: err.message,
        }));
        throw err;
      }
    })();
    activeGenerationRef.current = localPromise;

    try {
      const normalizedQuestions = await localPromise;
      if (!mountedRef.current || signal.aborted) return;
      if (normalizedQuestions && normalizedQuestions.length > 0) {
        isFinishingRef.current = false;
        setQuestions(normalizedQuestions);
        setAnswers({});
        setConfidences({});
        setErrorTypes({});
        setTimePerQuestion({});
        setCurrentIndex(0);
        totalAllowedTimeRef.current = normalizedQuestions.length * 3 * 60;
        setTimeLeft(normalizedQuestions.length * 3 * 60);
        setStep('playing');
        setTimerActive(true);
        simStartMsRef.current = Date.now();
        activeElapsedSecsRef.current = 0;
        setShowReview(false);
        safeLocalRemove(getAiGenStorageKey(genContestId));
        showToast(`Personalizado: ${normalizedQuestions.length} questões focadas nas fraquezas!`, 'success');
      }
    } catch (error) {
      if (!mountedRef.current || signal.aborted) return;
      setForm(previousForm);
      safeLocalRemove(getAiGenStorageKey(genContestId));
      showToast(error.message || 'Erro ao gerar questões personalizadas.', 'error');
    } finally {
      const isCurrentGen = activeGenerationRef.current === localPromise;
      if (isCurrentGen) {
        activeGenerationRef.current = null;
      }
      if (mountedRef.current && isCurrentGen) {
        setIsLoading(false);
      }
    }
  };

  const handleGenerate = async () => {
    if (!form.categoryId || !form.taskId) {
      showToast('Selecione Matéria e Assunto cadastrados', 'error');
      return;
    }
    setIsLoading(true);
    const genContestId = sessionContestIdRef.current;
    const genState = { status: 'generating', form: { ...form }, startedAt: Date.now() };
    safeLocalSet(getAiGenStorageKey(genContestId), JSON.stringify(genState));
    const currentForm = { ...form };
    const currentCategories = [...categories];
    const activeContestObj = useAppStore.getState().appState?.contests?.[genContestId];
    const activeContestName = activeContestObj?.name || activeContestObj?.contestName || 'Concurso Geral';
    const activeExamBoard = activeContestObj?.examBoard && activeContestObj.examBoard !== 'PADRAO' ? activeContestObj.examBoard : '';

    // FIX: Usar ref em vez de variável de módulo
    // ✅ FIX: Criar AbortController para esta geração
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;

    const localPromise = (async () => {
      try {
        const generated = await generateAIQuestions({
          materia: currentForm.materia.trim(), assunto: currentForm.assunto.trim(),
          dificuldade: currentForm.dificuldade, quantidade: currentForm.quantidade,
          contestName: activeContestName,
          examBoard: activeExamBoard,
          signal,
        });

        // ✅ FIX: Verificar se foi abortado antes de processar
        if (signal.aborted) {
          safeLocalRemove(getAiGenStorageKey(genContestId));
          return null;
        }

        if (!Array.isArray(generated) || generated.length === 0) {
          throw new Error('A IA não gerou questões válidas.');
        }
        const cat = currentCategories.find(c => c && c.id === currentForm.categoryId);
        const rawGenTasks = cat?.tasks || [];
        const safeGenTasks = (Array.isArray(rawGenTasks) ? rawGenTasks : Object.values(rawGenTasks || {})).filter(Boolean);
        const tsk = safeGenTasks.find(t => t && t.id === currentForm.taskId);
        const normalizedQuestions = generated.map((q) => ({
          ...q, id: q.id || nextAiId('ai-gen'),
          categoryId: currentForm.categoryId, taskId: currentForm.taskId,
          materia: cat?.name || currentForm.materia,
          assunto: tsk ? (tsk.title || tsk.text || currentForm.assunto) : currentForm.assunto,
        }));
        safeLocalSet(getAiGenStorageKey(genContestId), JSON.stringify({
          status: 'done', form: currentForm, questions: normalizedQuestions, completedAt: Date.now(),
        }));
        return normalizedQuestions;
      } catch (error) {
        if (signal.aborted) {
          safeLocalRemove(getAiGenStorageKey(genContestId));
          return null; // ✅ FIX: Ignorar erros de abort
        }
        safeLocalSet(getAiGenStorageKey(genContestId), JSON.stringify({
          status: 'error', form: currentForm, errorMessage: error.message || 'Erro ao gerar questões com IA.', failedAt: Date.now(),
        }));
        throw error;
      }
    })();
    activeGenerationRef.current = localPromise;

    try {
      const normalizedQuestions = await localPromise;
      if (!mountedRef.current || !normalizedQuestions || signal.aborted) return;
      isFinishingRef.current = false;
      setQuestions(normalizedQuestions);
      setAnswers({});
      setConfidences({});
      setErrorTypes({});
      setTimePerQuestion({});
      setCurrentIndex(0);
      totalAllowedTimeRef.current = normalizedQuestions.length * 3 * 60;
      setTimeLeft(normalizedQuestions.length * 3 * 60);
      setStep('playing');
      setTimerActive(true);
      simStartMsRef.current = Date.now();
      activeElapsedSecsRef.current = 0;
      safeLocalRemove(getAiGenStorageKey(genContestId));
      showToast(`${normalizedQuestions.length} questões geradas com sucesso!`, 'success');
    } catch (error) {
      if (!mountedRef.current || signal.aborted) return;
      console.error('Erro na geração IA:', error);
      showToast(error.message || 'Erro ao gerar questões com IA. Tente novamente.', 'error');
      safeLocalRemove(getAiGenStorageKey(genContestId));
    } finally {
      const isCurrentGen = activeGenerationRef.current === localPromise;
      if (isCurrentGen) {
        activeGenerationRef.current = null;
      }
      if (mountedRef.current && isCurrentGen) setIsLoading(false);
    }
  };

  const currentQuestion = questions[currentIndex];

  const selectAnswer = useCallback((letra) => {
    if (!hasAlternative(currentQuestion, letra)) return;
    setAnswers(prev => ({ ...prev, [currentQuestion.id]: letra }));
  }, [currentQuestion]);

  const clearAnswer = useCallback((questionId) => {
    const targetId = questionId || currentQuestion?.id;
    if (!targetId) return;
    setAnswers((prev) => {
      if (!(targetId in prev)) return prev;
      const next = { ...prev };
      delete next[targetId];
      return next;
    });
  }, [currentQuestion]);

  const goTo = useCallback((index) => {
    const qLen = latestQuestionsRef.current.length || questions.length;
    if (index >= 0 && index < qLen) {
      setCurrentIndex(index);
    }
  }, [questions.length]);

  const saveAIResultsToSystem = useCallback(async (formData, correct, total, _answeredQs, timeSpentSecs = 0, preventGlobalEvent = false, batchId = null, explicitContestId = null) => {
    // FIX: Evitar mutar proxies de draft do Immer enquanto retorna novo estado (causava crash no 2º simulado do dia).
    useAppStore.setState(
      (state) => {
        const activeContestId = explicitContestId || sessionContestIdRef.current || state.appState?.activeId;
        const currentDraft = state.appState?.contests?.[activeContestId];
        if (!currentDraft) return;
        const plainContest = safeClone(isDraft(currentDraft) ? current(currentDraft) : currentDraft);
        applyAIResultsToDraft(plainContest, formData, correct, total, timeSpentSecs, preventGlobalEvent, batchId);
        state.appState.contests[activeContestId] = plainContest;
        state.appState.version = (state.appState.version || 0) + 1;
        state.appState.lastUpdated = new Date().toISOString();
      },
      false,
      preventGlobalEvent ? "AI_BACKGROUND_SAVE" : "AI_SIMULADO_SAVE"
    );
    markStorageDirty();
  }, []);

  const handleFinish = useCallback(async () => {
    const qList = latestQuestionsRef.current.length > 0 ? latestQuestionsRef.current : questions;
    const ansMap = latestAnswersRef.current || answers || {};
    const f = latestFormRef.current;
    if (qList.length === 0) {
      showToast('Nenhuma questão disponível para finalizar.', 'warning');
      return;
    }

    // FIX: Garantir que latestTimePerQuestionRef está sincronizado
    const timePerQ = latestTimePerQuestionRef.current || timePerQuestion || {};

    const totalAllowedTime = totalAllowedTimeRef.current > 0
      ? totalAllowedTimeRef.current
      : (qList.length * 3 * 60);
    const activeElapsed = activeElapsedSecsRef.current > 0
      ? activeElapsedSecsRef.current
      : Math.max(0, totalAllowedTime - latestTimeLeftRef.current);
    const fallbackTimeSpent = Math.max(activeElapsed, Math.max(0, totalAllowedTime - latestTimeLeftRef.current));

    if (isFinishingRef.current || stepRef.current === 'finished') return;
    isFinishingRef.current = true;

    try {
      let correctCount = 0;
      const answeredQuestions = [];
      qList.forEach(q => {
        const selected = ansMap[q.id];
        const wasAnswered = selected !== undefined && selected !== null;
        const isCorrect =
          wasAnswered &&
          normalizeAlternative(selected) === normalizeAlternative(q.alternativa_correta);
        if (isCorrect) correctCount++;
        answeredQuestions.push({ ...q, selected: selected || null, isCorrect, wasAnswered });
      });

      const total = qList.length;
      const blanksCount = answeredQuestions.filter((q) => !q.wasAnswered).length;
      const lockedContestId = sessionContestIdRef.current || useAppStore.getState().appState?.activeId;
      const contestForScore = useAppStore.getState().appState?.contests?.[lockedContestId];
      const finishPenalty = Math.max(0, Number(contestForScore?.penaltyPerWrong) || 0);
      const overallEff = computeEffectiveScoreRatio(correctCount, total, {
        blanks: blanksCount,
        penaltyPerWrong: finishPenalty,
        minScore: 0,
        maxScore: 100,
      });
      const scorePercent = total > 0 ? Math.round((correctCount / total) * 100) : 0;
      const effectiveScorePercent = total > 0 ? Math.round(overallEff.ratio * 100) : 0;
      const exactTotalTime = answeredQuestions.reduce((acc, q) => acc + (timePerQ[q.id] || 0), 0);
      const finalTimeSpent = exactTotalTime > 0 ? exactTotalTime : fallbackTimeSpent;
      const sessionBatchId = generateId('batch');
      setLastSessionBatchId(sessionBatchId);

      const buildTelemetry = (qsSlice) =>
        qsSlice.map((q, idx) => ({
          id: q.id,
          idx,
          timeSec: Math.max(0, Math.round(Number(timePerQ[q.id]) || 0)),
          correct: Boolean(q.isCorrect),
          wasAnswered: Boolean(q.wasAnswered),
          confidence: latestConfidencesRef.current[q.id] || null,
          errorType: errorTypes[q.id] || null,
          difficulty: f.dificuldade || 'medio',
          ...(!q.isCorrect ? {
            statement: String(q.enunciado || '').slice(0, 240),
            explanation: String(q.justificativa || '').slice(0, 240),
            correctAnswer: String(q.alternativa_correta || '').slice(0, 10),
          } : {}),
        }));

      if (f.categoryId === 'mixed') {
        const rawCats = useAppStore.getState().appState?.contests?.[lockedContestId]?.categories || [];
        const cats = Array.isArray(rawCats) ? rawCats : Object.values(rawCats);
        const groups = {};
        answeredQuestions.forEach((q, idx) => {
          const resolved = resolveMixedQuestionMeta(q, idx, f.targets, cats);
          const effMateria = resolved.materia;
          const effAssunto = resolved.assunto;
          const key = `${effMateria}\u0000${effAssunto}`;
          if (!groups[key]) {
            groups[key] = {
              materia: effMateria,
              assunto: effAssunto,
              categoryId: resolved.realCategoryId || null,
              taskId: resolved.realTaskId || null,
              correct: 0,
              total: 0,
              qs: [],
              timeSpent: 0,
            };
          }
          groups[key].qs.push(q);
          groups[key].total++;
          if (q.isCorrect) groups[key].correct++;
          const spent = timePerQ[q.id] || 0;
          groups[key].timeSpent += spent;
        });
        const totalQuestionsInMixed = Object.values(groups).reduce((acc, g) => acc + g.total, 0);
        const totalCorrectInMixed = Object.values(groups).reduce((acc, g) => acc + g.correct, 0);

        const failedGroups = [];
        const promises = Object.entries(groups).map(async ([groupKey, g]) => {
          try {
            const [materia, assunto] = groupKey.split('\u0000');
            const cleanAssunto = String(assunto || '').replace(/\s*\(Nível:.*?\)\s*$/i, '').trim();

            const cat = (g.categoryId && cats.find(c => c && c.id === g.categoryId)) ||
              cats.find(c => isSubjectMatch(c?.name, materia));

            const catTasks = cat?.tasks ? (Array.isArray(cat.tasks) ? cat.tasks : Object.values(cat.tasks)) : [];
            const tsk = (g.taskId && catTasks.find(t => t && t.id === g.taskId)) ||
              catTasks.find(t => normalize(t?.title || t?.text || '') === normalize(cleanAssunto));

            const subForm = {
              ...f,
              materia: cat?.name || g.materia,
              assunto: tsk ? (tsk.title || tsk.text || cleanAssunto) : cleanAssunto,
              categoryId: cat ? cat.id : null, taskId: tsk ? tsk.id : null,
              questionTelemetry: buildTelemetry(g.qs),
            };
            const topicTime =
              g.timeSpent > 0
                ? g.timeSpent
                : Math.round(fallbackTimeSpent * (g.total / Math.max(1, totalQuestionsInMixed)));
            await saveAIResultsToSystem(subForm, g.correct, g.total, g.qs, topicTime, true, sessionBatchId, lockedContestId);
          } catch (err) {
            console.error(`[AI Sim] Falha ao salvar grupo ${groupKey}:`, err);
            failedGroups.push(groupKey);
          }
        });
        await Promise.allSettled(promises);

        if (failedGroups.length > 0) {
          showToast(`⚠️ ${failedGroups.length} grupo(s) não salvos: ${failedGroups.join(', ')}`, 'warning');
        }

        const nowIso = new Date().toISOString();
        const todayKey = getDateKey(new Date()) || new Date().toISOString().slice(0, 10);
        const activeContest = useAppStore.getState().appState?.contests?.[lockedContestId];
        const mixedDomain = safeDomain(Number(activeContest?.maxScore) || 100, Number(activeContest?.minScore) || 0);
        const mixedPenalty = Math.max(0, Number(activeContest?.penaltyPerWrong) || 0);
        const totalBlanksInMixed = answeredQuestions.filter((q) => !q.wasAnswered).length;
        const mixedEff = computeEffectiveScoreRatio(totalCorrectInMixed, totalQuestionsInMixed, {
          blanks: totalBlanksInMixed,
          penaltyPerWrong: mixedPenalty,
          minScore: mixedDomain.min,
          maxScore: mixedDomain.max,
        });
        const mixedRatio = mixedEff.ratio;
        const mixedScorePoints = mixedDomain.min + mixedRatio * mixedDomain.range;
        const mixedScorePct = mixedRatio * 100;
        const globalMixedEvent = {
          id: generateId('ai-sim'),
          batchId: sessionBatchId,
          date: todayKey,
          createdAt: nowIso,
          lastUpdated: nowIso,
          scorePoints: mixedScorePoints,
          scorePct: mixedScorePct,
          score: mixedScorePoints,
          total: totalQuestionsInMixed,
          correct: totalCorrectInMixed,
          ...(mixedEff.blanks > 0 ? { blanks: mixedEff.blanks } : {}),
          ...(mixedEff.penaltyApplied ? { netPoints: mixedEff.netPoints, penaltyPerWrong: mixedPenalty } : {}),
          type: 'ai-simulado',
          subject: 'Simulado Misto (IA)',
          categoryId: 'mixed',
          taskId: null,
          validated: true,
          scoreUnit: 'points',
          isPercentage: false,
        };
        useAppStore.setState(
          (state) => {
            const targetId = lockedContestId || state.appState.activeId;
            const nextContests = { ...state.appState.contests };
            const currentDraft = nextContests[targetId];
            if (!currentDraft) return state;
            const existingSims = Array.isArray(currentDraft.simulados) ? currentDraft.simulados : Object.values(currentDraft.simulados || {});
            nextContests[targetId] = {
              ...currentDraft,
              simulados: [...existingSims, globalMixedEvent].slice(-DEFAULT_SIMULADO_HISTORY_CAP),
              lastUpdated: new Date().toISOString()
            };
            return {
              appState: {
                ...state.appState,
                version: (state.appState.version || 0) + 1,
                contests: nextContests,
                lastUpdated: new Date().toISOString()
              }
            };
          },
          false,
          "AI_MIXED_SIMULADO_SAVE"
        );
        markStorageDirty();
      } else {
        await saveAIResultsToSystem(
          { ...f, questionTelemetry: buildTelemetry(answeredQuestions) },
          correctCount,
          total,
          answeredQuestions,
          finalTimeSpent,
          false,
          sessionBatchId
        );
      }

      clearUrgencyCache();
      clearTopicsCache();
      clearMcCache();
      try {
        const st = useAppStore.getState().appState;
        const cid = st?.activeId || 'default';
        if (st?.contests?.[cid]) {
          syncAdaptiveFeatureFlags(st.contests[cid], cid, { respectOverrides: true, isAdmin });
        }
      } catch {
        // non-blocking adaptive flag sync
      }

      stepRef.current = 'finished';
      latestQuestionsRef.current = [];
      latestAnswersRef.current = {};
      latestTimePerQuestionRef.current = {};
      activeElapsedSecsRef.current = 0;
      simStartMsRef.current = null;
      setResults({
        correct: correctCount, total, scorePercent, effectiveScorePercent,
        blanks: blanksCount, netPoints: overallEff.netPoints,
        questions: answeredQuestions, timeSpentSecs: finalTimeSpent,
      });
      setStep('finished');
      setTimerActive(false);
      safeLocalRemove(getAiSimStorageKey(sessionContestIdRef.current));
      safeLocalRemove(getAiGenStorageKey(sessionContestIdRef.current));
      showToast(`Simulado finalizado! ${correctCount}/${total} acertos`, 'success');
      try {
        useAppStore.getState().awardExperience?.(500);
      } catch (xpErr) {
        console.warn('Falha não-bloqueante ao conceder XP do simulado IA:', xpErr);
      }
    } catch (error) {
      console.error('[Simulado] Error finishing:', error);
      showToast('Erro ao finalizar o simulado.', 'error');
      isFinishingRef.current = false;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveAIResultsToSystem, showToast, setData, isAdmin]);

  const finishMutexRef = useRef(false);

  const safeFinish = useCallback(async () => {
    if (finishMutexRef.current) return;
    finishMutexRef.current = true;
    try {
      await handleFinish();
    } finally {
      setTimeout(() => { finishMutexRef.current = false; }, 1000);
    }
  }, [handleFinish]);

  const safeFinishRef = useRef(safeFinish);
  useEffect(() => { safeFinishRef.current = safeFinish; }, [safeFinish]);

  const activeQIdRef = useRef(null);
  useEffect(() => { activeQIdRef.current = questions[currentIndex]?.id; }, [currentIndex, questions]);

  useEffect(() => {
    if (!timerActive || step !== 'playing') return;

    let lastTick = Date.now();

    const interval = setInterval(() => {
      const now = Date.now();
      const elapsedSecs = Math.floor((now - lastTick) / 1000);

      if (elapsedSecs > 0) {
        lastTick += elapsedSecs * 1000;
        activeElapsedSecsRef.current += elapsedSecs;
        setTimeLeft((prev) => {
          const next = prev - elapsedSecs;
          return next <= 0 ? 0 : next;
        });

        const qId = activeQIdRef.current;
        if (qId) {
          setTimePerQuestion(prev => ({ ...prev, [qId]: (prev[qId] || 0) + elapsedSecs }));
        }
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [timerActive, step]);

  useEffect(() => {
    if (step !== 'playing') return;
    if (!timerActive) return;
    if (timeLeft > 0) return;
    if (isFinishingRef.current) return;

    safeFinishRef.current();
  }, [step, timerActive, timeLeft]);

  const resetAll = useCallback(() => {
    isFinishingRef.current = false;
    stepRef.current = 'setup';
    latestQuestionsRef.current = [];
    latestAnswersRef.current = {};
    latestTimePerQuestionRef.current = {};
    activeElapsedSecsRef.current = 0;
    simStartMsRef.current = null;
    setForm(prev => prev.categoryId === 'mixed'
      ? { ...prev, categoryId: '', taskId: '', materia: '', assunto: '', fullExamMode: false, targets: [] }
      : prev
    );
    setStep('setup');
    setQuestions([]);
    setAnswers({});
    setConfidences({});
    setErrorTypes({});
    setTimePerQuestion({});
    setCurrentIndex(0);
    setResults(null);
    setTimeLeft(Math.max(1, Number(form.quantidade) || 10) * 3 * 60);
    setTimerActive(false);
    setShowReview(false);
    safeLocalRemove(getAiSimStorageKey(sessionContestIdRef.current));
    safeLocalRemove(getAiGenStorageKey(sessionContestIdRef.current));
  }, [form.quantidade]);

  const retrySameQuestions = () => {
    const initialTimeLeft = totalAllowedTimeRef.current || questions.length * 3 * 60;
    isFinishingRef.current = false;
    stepRef.current = 'playing';
    latestQuestionsRef.current = questions;
    latestAnswersRef.current = {};
    latestTimePerQuestionRef.current = {};
    latestCurrentIndexRef.current = 0;
    latestTimeLeftRef.current = initialTimeLeft;
    latestConfidencesRef.current = {};
    setAnswers({});
    setConfidences({});
    setErrorTypes({});
    setTimePerQuestion({});
    setCurrentIndex(0);
    setResults(null);
    setTimeLeft(initialTimeLeft);
    setTimerActive(true);
    setShowReview(false);
    setStep('playing');

    activeElapsedSecsRef.current = 0;
    simStartMsRef.current = Date.now();

    showToast('Questões reiniciadas. Boa sorte!', 'info');
  };

  useEffect(() => {
    if (step !== 'playing' || !currentQuestion || showEscapeConfirm) return;
    const handleKeyDown = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const activeEl = document.activeElement;
      if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT')) {
        return;
      }
      const key = e.key.toUpperCase();
      const curIdx = latestCurrentIndexRef.current;
      const qLen = latestQuestionsRef.current.length || questions.length;
      if (/^[A-E]$/.test(key) && hasAlternative(currentQuestion, key)) { e.preventDefault(); selectAnswer(key); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); goTo(curIdx - 1); }
      else if (e.key === 'ArrowRight' || e.key === 'Enter') {
        e.preventDefault();
        if (curIdx < qLen - 1) goTo(curIdx + 1); else safeFinishRef.current();
      } else if (e.key.toLowerCase() === 'escape') {
        e.preventDefault();
        setShowEscapeConfirm(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);

  }, [step, currentQuestion, showEscapeConfirm, questions.length, goTo, selectAnswer, resetAll]);

  useEffect(() => {
    let interval = null;
    let timeout = null;
    if (isLoading) {
      interval = setInterval(() => {
        setLoadingMsgIdx(prev => (prev < LOADING_MESSAGES.length - 1 ? prev + 1 : prev));
      }, 3500);
    } else {
      timeout = setTimeout(() => setLoadingMsgIdx(0), 0);
    }
    return () => {
      if (interval) clearInterval(interval);
      if (timeout) clearTimeout(timeout);
    };
  }, [isLoading]);

  const handleSelectConfidence = useCallback((questionId, level) => {
    setConfidences((prev) => ({ ...prev, [questionId]: level }));
  }, []);

  const handleTagErrorType = useCallback((questionId, errType) => {
    setErrorTypes((prev) => ({ ...prev, [questionId]: errType }));
    if (!lastSessionBatchId) return;
    setData((contest) => {
      if (!contest || !contest.simuladoRows) return contest;
      const rowsArr = Array.isArray(contest.simuladoRows)
        ? contest.simuladoRows
        : Object.values(contest.simuladoRows || {}).filter(Boolean);
      const nextRows = rowsArr.map((row) => {
        if (!row || row.batchId !== lastSessionBatchId || !Array.isArray(row.questionTelemetry)) return row;
        const nextTel = row.questionTelemetry.map((q) => (q && q.id === questionId ? { ...q, errorType: errType } : q));
        return { ...row, questionTelemetry: nextTel };
      });
      return { ...contest, simuladoRows: nextRows };
    });
  }, [lastSessionBatchId, setData]);

  const handleCreateErrorFlashcards = useCallback(() => {
    const allQs = results?.questions || [];
    const wrongItems = [];
    allQs.forEach((q, idx) => {
      if (q && !q.isCorrect) wrongItems.push({ q, idx });
    });
    if (!wrongItems.length) {
      showToast('Nenhuma questão errada para converter em flashcard.', 'info');
      return;
    }
    const nowIso = new Date().toISOString();
    const todayKey = getDateKey(new Date()) || nowIso.slice(0, 10);
    let createdCount = 0;
    const touchedDeckNames = new Set();

    setData((contest) => {
      if (!contest) return contest;
      const cats = Array.isArray(contest.categories)
        ? contest.categories
        : Object.values(contest.categories || {}).filter(Boolean);
      const decks = (Array.isArray(contest.flashcardDecks)
        ? [...contest.flashcardDecks]
        : Object.values(contest.flashcardDecks || {})).filter(Boolean);

      const bySubject = new Map();
      wrongItems.forEach(({ q, idx }) => {
        let resolvedMateria = form.materia || 'Geral';
        let resolvedCatId = form.categoryId !== 'mixed' ? form.categoryId : null;
        if (form.categoryId === 'mixed') {
          const meta = resolveMixedQuestionMeta(q, idx, form.targets, cats);
          resolvedMateria = meta.materia || 'Geral';
          const matchedCat = (meta.realCategoryId && cats.find((c) => c && String(c.id) === String(meta.realCategoryId))) ||
            cats.find((c) => c && isSubjectMatch(c.name, resolvedMateria));
          if (matchedCat) {
            resolvedMateria = matchedCat.name;
            resolvedCatId = matchedCat.id;
          } else {
            resolvedCatId = meta.realCategoryId || null;
          }
        }
        const key = normalize(resolvedMateria) || 'geral';
        if (!bySubject.has(key)) {
          bySubject.set(key, {
            subject: resolvedMateria,
            categoryId: resolvedCatId,
            questions: [],
          });
        }
        bySubject.get(key).questions.push(q);
      });

      bySubject.forEach((group) => {
        const deckName = `Erros IA — ${group.subject}`;
        let targetIdx = decks.findIndex((d) => d && normalize(d.name) === normalize(deckName));
        const existingCards = targetIdx !== -1
          ? (Array.isArray(decks[targetIdx].cards) ? decks[targetIdx].cards : Object.values(decks[targetIdx].cards || {})).filter(Boolean)
          : [];
        const existingFrontSet = new Set(existingCards.map((c) => normalize(c?.front || '')));

        const newCards = [];
        group.questions.forEach((q) => {
          const isCritical = confidences[q.id] === 'certeza';
          const front = `${isCritical ? '[ERRO CRÍTICO] ' : ''}${String(q.enunciado || '').slice(0, 220)}`;
          const normFront = normalize(front);
          if (!normFront || existingFrontSet.has(normFront)) return;
          existingFrontSet.add(normFront);
          const back = `Gabarito: ${q.alternativa_correta}\n${q.justificativa || ''}`.trim();
          newCards.push({
            id: generateId('card'),
            front,
            back,
            interval: 1,
            ease: isCritical ? 2.1 : 2.5,
            priority: isCritical ? 'critical' : 'normal',
            confidence: confidences[q.id] || null,
            errorType: errorTypes[q.id] || null,
            reviews: 0,
            lapses: isCritical ? 1 : 0,
            due: todayKey,
            createdAt: nowIso,
            source: 'ai-error',
          });
        });

        if (!newCards.length) return;
        createdCount += newCards.length;
        touchedDeckNames.add(deckName);

        if (targetIdx === -1) {
          decks.push({
            id: generateId('deck'),
            name: deckName,
            categoryId: group.categoryId || null,
            subject: group.subject,
            cards: newCards,
            createdAt: nowIso,
            lastUpdated: nowIso,
            updatedAt: nowIso,
          });
        } else {
          decks[targetIdx] = {
            ...decks[targetIdx],
            ...(group.categoryId && !decks[targetIdx].categoryId ? { categoryId: group.categoryId } : {}),
            cards: [...existingCards, ...newCards],
            lastUpdated: nowIso,
            updatedAt: nowIso,
          };
        }
      });

      return { ...contest, flashcardDecks: decks, lastUpdated: nowIso };
    });

    if (createdCount === 0) {
      showToast('Estes erros já estavam convertidos em flashcards.', 'info');
      return;
    }
    const deckLabel = touchedDeckNames.size === 1
      ? `no deck "${Array.from(touchedDeckNames)[0]}"`
      : `em ${touchedDeckNames.size} decks por disciplina`;
    showToast(`${createdCount} flashcard(s) FSRS criado(s) ${deckLabel}!`, 'success');
  }, [results, form.materia, form.categoryId, form.targets, confidences, errorTypes, setData, showToast]);

  const handleStartAdaptiveNextRound = useCallback((nextDiff) => {
    setForm((prev) => ({ ...prev, dificuldade: nextDiff }));
    setStep('setup');
    setQuestions([]);
    setAnswers({});
    setConfidences({});
    setErrorTypes({});
    setResults(null);
    showToast(`Modo Adaptativo (CAT): nível ajustado para ${nextDiff.toUpperCase()}. Clique em Gerar!`, 'info');
  }, [showToast]);

  const recommendedNextDifficulty = useMemo(() => {
    if (!results || !results.total) return null;
    const avgSec = results.total > 0 ? (results.timeSpentSecs || 0) / results.total : null;
    const scoreForCat = results.effectiveScorePercent ?? results.scorePercent;
    return nextAdaptiveDifficulty(form.dificuldade, scoreForCat, avgSec);
  }, [results, form.dificuldade]);

  if (step === 'setup') {
    return (
      <SimuladoSetup
        form={form} handleInputChange={handleInputChange} categories={categories}
        handleCategorySelect={handleCategorySelect} handleTaskSelect={handleTaskSelect}
        availableTasks={availableTasks} generatePersonalizedSimulado={generatePersonalizedSimulado}
        generateFullExamSimulado={generateFullExamSimulado}
        triRecommendation={triRecommendation}
        isAdmin={isAdmin}
        handleGenerate={handleGenerate} isLoading={isLoading} loadingMsgIdx={loadingMsgIdx}
        DIFFICULTIES={DIFFICULTIES} LOADING_MESSAGES={LOADING_MESSAGES}
      />
    );
  }
  if (step === 'playing' && currentQuestion) {
    return (
      <>
        <SimuladoPlayer
          form={form} questions={questions} currentIndex={currentIndex} answers={answers}
          confidences={confidences} onSelectConfidence={handleSelectConfidence}
          timeLeft={timeLeft} DIFFICULTIES={DIFFICULTIES} goTo={goTo} selectAnswer={selectAnswer}
          clearAnswer={clearAnswer} penaltyPerWrong={contestPenalty}
          handleFinish={safeFinish} resetAll={() => setShowEscapeConfirm(true)}
        />
        <ConfirmModal
          isOpen={showEscapeConfirm}
          onClose={() => setShowEscapeConfirm(false)}
          onConfirm={() => { setShowEscapeConfirm(false); resetAll(); }}
          title="Sair do Simulado"
          message="Tem certeza que deseja sair? Todo o progresso deste simulado será perdido."
          confirmText="Sair e Descartar"
          type="danger"
        />
      </>
    );
  }
  if (step === 'finished' && results) {
    return (
      <SimuladoResults
        results={results} form={form} showReview={showReview} setShowReview={setShowReview}
        onNew={resetAll} onMenu={onMenu} retrySameQuestions={retrySameQuestions}
        errorTypes={errorTypes} onTagErrorType={handleTagErrorType}
        onCreateErrorFlashcards={handleCreateErrorFlashcards}
        onStartAdaptiveNextRound={handleStartAdaptiveNextRound}
        recommendedNextDifficulty={recommendedNextDifficulty}
        penaltyPerWrong={contestPenalty}
        examBoard={contestBoard}
      />
    );
  }
  return (
    <div className="flex flex-col items-center justify-center min-h-[300px] gap-4 p-8 text-center bg-slate-900/60 rounded-2xl border border-white/5 mx-auto">
      <p className="text-sm text-slate-400">Nenhuma questão ativa ou estado de simulado divergente.</p>
      <button
        onClick={resetAll}
        className="px-6 py-2.5 bg-indigo-600 hover:bg-indigo-500 rounded-xl font-bold text-white text-sm transition-colors"
      >
        Voltar ao início
      </button>
    </div>
  );
}

