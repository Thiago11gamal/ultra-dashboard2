import { useEffect, useMemo, useState } from 'react';
import { getDateKey } from '../utils/dateHelper';
import { toArray } from '../utils/normalize';
import { resolveExamScoreDomain } from '../utils/scoreHelper';
import { getExamHistoryForDay } from '../utils/simuladoReconciler';

export function useStudyDay() {
  const [today, setToday] = useState(() => getDateKey(new Date()));
  useEffect(() => {
    const check = () => { if (!document.hidden) setToday(getDateKey(new Date())); };
    const timer = setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);
  return today;
}

export function useExamHistory(rawCategories, rawRows, rawMax, rawMin, penalty, today) {
  const baseCategories = useMemo(() => toArray(rawCategories).filter(Boolean).map(category => ({
    ...category, tasks: toArray(category.tasks).filter(Boolean)
  })), [rawCategories]);
  const { maxScore, minScore } = useMemo(() =>
    resolveExamScoreDomain(baseCategories, rawMax, rawMin), [baseCategories, rawMax, rawMin]);
  const history = useMemo(() => getExamHistoryForDay(baseCategories, rawRows, maxScore, minScore, penalty, today),
    [baseCategories, rawRows, maxScore, minScore, penalty, today]);
  return { baseCategories, ...history, maxScore, minScore };
}
