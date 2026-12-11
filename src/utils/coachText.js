/**
 * coachText.js
 *
 * Utilitários de parsing e normalização de texto para tarefas do Coach.
 */
import { displaySubject, displayTopic } from './displaySubject';

// FIX (C1): colchetes LITERAIS escapados. A versão anterior usava classes
// de caracteres ([(...)]), que casavam qualquer letra do conjunto — quase
// todo texto era classificado como alerta de sistema, e cleanCoachTags
// deletava letras comuns dos títulos.
export const RX_SYSTEM_ALERT_TEST = /\[(ALERTA MESTRE|STATUS)\]/i;
export const RX_SYSTEM_ALERT_GLOBAL = /\[(ALERTA MESTRE|STATUS)\]/gi;
export const RX_PROTOCOLO_GLOBAL = /\[PROTOCOLO PRIORITÁRIO\]\s*/gi;
// FIX (C1b): faltava o * no segundo grupo ([\s\S] casava um único char).
export const RX_BRACKET_TOPIC = /^\[(.+?)\]\s*([\s\S]*)$/i;
export const RX_REC_MARKUP = /(\*\*.*?\*\*|!!.*?!!|\+\+.*?\+\+)/g;
export const RX_BOLD = /(\*\*.*?\*\*)/g;

// FIX (C2): Limpeza de ruído sem lookbehind e sem comer espaços em palavras adjacentes.
export const RX_NOISE_ACTION =
  /(^|\s)(Revisão Geral Complementar|Revisão Complementar|CRUZEIRO SEGURO|Revisão Necessária|TREINO RÁPIDO|\d+\s*%\s*de acerto)(?=\s|$)/gi;
export const RX_NOISE_TAG = /(^|\s)(ANOMALIA|NOVO|PRIORIDADE)(?=\s|$)/g;

export function cleanCoachNoise(text) {
  if (!text) return '';
  let prev;
  let cur = String(text);
  const original = cur;
  let iterations = 0;
  const MAX_ITERATIONS = 25;
  do {
    prev = cur;
    cur = cur.replace(RX_NOISE_ACTION, ' ');
    cur = cur.replace(RX_NOISE_TAG, ' ');
    iterations++;
  } while (cur !== prev && iterations < MAX_ITERATIONS);
  const result = cur.replace(/\s{2,}/g, ' ').trim();
  // FIX (BUG-07): se a limpeza removeu tudo, retornar o original
  return result || original.trim();
}

export function isSystemAlertTask(value) {
  const text =
    typeof value === 'string'
      ? value
      : value?.text || value?.title || '';
  return RX_SYSTEM_ALERT_TEST.test(String(text || ''));
}

export function cleanCoachTags(text) {
  return String(text || '')
    .replace(RX_PROTOCOLO_GLOBAL, '')
    .replace(RX_SYSTEM_ALERT_GLOBAL, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function normalizeTaskStatus(task) {
  if (!task) return 'pending';
  const completed = task.completed;
  if (
    completed === true ||
    completed === 1 ||
    (typeof completed === 'string' && completed.trim().toLowerCase() === 'true')
  ) return 'completed';
  const status = String(task.status || '').toLowerCase();
  if (['completed', 'done', 'concluido', 'concluído'].includes(status)) {
    return 'completed';
  }
  if (['studying', 'active', 'in_progress', 'doing', 'em_estudo'].includes(status)) {
    return 'studying';
  }
  return 'pending';
}

export function normalizeTaskPriority(task, action = '', isSystemAlert = false) {
  const raw = String(task?.text || task?.title || '');
  if (/\[PROTOCOLO PRIORITÁRIO\]|\[ALERTA MESTRE\]/i.test(raw)) return 'high';
  if (task?.priority === 'high') return 'high';
  if (task?.priority === 'low') return 'low';
  if (task?.priority === 'medium') return 'medium';
  if (isSystemAlert) {
    if (/CRUZEIRO SEGURO/i.test(raw) || /CRUZEIRO SEGURO/i.test(action)) return 'low';
    return 'high';
  }
  if (/ALERTA|CRÍTICO|VETOR CRÍTICO/i.test(action)) return 'high';
  return 'medium';
}

export function parseCoachTask(task, categories = []) {
  const raw = String(task?.text || task?.title || '');
  const isSystemAlert = isSystemAlertTask(raw);
  const clean = cleanCoachTags(raw);

  const explicitSubject = String(
    task?.subjectName ||
    (typeof task?.subject === 'string' ? task.subject : (task?.subject?.name || task?.subject?.subjectName)) ||
    task?.category ||
    task?.catName ||
    ''
  )
    .replace(/^Foco em\s*/i, '')
    .trim();

  let separatorIndex = clean.indexOf(':');
  if (explicitSubject) {
    const lowerClean = clean.toLowerCase();
    const lowerSub = explicitSubject.toLowerCase();
    if (lowerClean.startsWith(`${lowerSub}:`)) {
      separatorIndex = explicitSubject.length;
    } else if (lowerClean.startsWith(`foco em ${lowerSub}:`)) {
      separatorIndex = `foco em ${explicitSubject}`.length;
    }
  }
  const hasSeparator = separatorIndex !== -1;
  const rootBracket = !hasSeparator ? clean.match(RX_BRACKET_TOPIC) : null;

  let subjectRaw = String(
    explicitSubject ||
    (hasSeparator ? clean.slice(0, separatorIndex) : (rootBracket ? rootBracket[1] : clean)) ||
    "Matéria Indefinida"
  )
    .replace(/^Foco em\s*/i, '')
    .trim();

  let action = hasSeparator
    ? clean.slice(separatorIndex + 1).trim()
    : (rootBracket ? (rootBracket[2]?.trim() || '') : clean);

  const bracketMatch = action ? String(action).match(RX_BRACKET_TOPIC) : null;
  let topicRaw = String(task?.topicName || '').trim();

  if (bracketMatch) {
    if (!topicRaw && bracketMatch[1]) topicRaw = bracketMatch[1].trim();
    if (bracketMatch[2] != null) action = String(bracketMatch[2]).trim();
  }

  // FIX: usa cleanCoachNoise para limpar ruído preservando espaços entre palavras
  action = cleanCoachNoise(action);

  if (!topicRaw) {
    topicRaw = action || subjectRaw || 'Revisão Geral';
  }

  // PATCH-20: Não sobrescrever se analysis.reason confirma o tópico
  if (
    topicRaw.toLowerCase() === subjectRaw.toLowerCase() &&
    !task?.topicName &&
    !task?.analysis?.label &&
    !(task?.analysis?.reason && topicRaw && task.analysis.reason.includes(topicRaw))
  ) {
    topicRaw = 'Revisão Geral';
  }

  const status = normalizeTaskStatus(task);
  const priority = normalizeTaskPriority(task, action, isSystemAlert);

  return {
    raw,
    isSystemAlert,
    subjectRaw,
    subject: displaySubject(subjectRaw, categories),
    topicRaw,
    topic: displayTopic(topicRaw),
    action,
    status,
    isCompleted: status === 'completed',
    isStudying: status === 'studying',
    priority,
  };
}

export function getFeedbackColor(score, limits = { low: 70, mastery: 85 }) {
  if (!Number.isFinite(score)) return "text-gray-400";
  if (!limits) return "text-gray-400";

  const toValidLimit = (val, fb) => (
    val !== null && val !== undefined && typeof val !== 'boolean' && String(val).trim() !== '' && Number.isFinite(Number(val))
      ? Number(val)
      : fb
  );
  // Normalizar limites caso venham errados (ex: meta menor que min)
  let low = toValidLimit(limits.low, 70);
  let mast = toValidLimit(limits.mastery, Math.max(low, 85));

  if (mast < low) mast = low;

  if (score >= mast) return "text-emerald-500";
  if (score >= low) return "text-amber-500";
  return "text-rose-500";
}
