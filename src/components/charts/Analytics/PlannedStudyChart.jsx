import React, { useMemo } from 'react';
import { getDateKey } from '../../../utils/dateHelper';
import { plannedStudyData } from '../../../engine/adaptive/agendaWindows';

const time = minutes => {
  const whole = Math.round(minutes);
  if (whole < 60) return whole + ' min';
  return Math.floor(whole / 60) + 'h' + (whole % 60 ? String(whole % 60).padStart(2, '0') : '');
};

export const PlannedStudyChart = React.memo(function PlannedStudyChart({ agenda, studyLogs = [], categories, dayTick }) {
  const rows = useMemo(() => plannedStudyData(agenda, studyLogs, categories, dayTick || getDateKey(new Date())),
    [agenda, studyLogs, categories, dayTick]);
  if (!rows.length) return null;
  const max = Math.max(1, ...rows.map(row => Math.max(row.planned, row.actual)));
  const total = key => rows.reduce((sum, row) => sum + row[key], 0);
  return (
    <section className="glass rounded-3xl border border-white/10 p-5 space-y-4 my-5" aria-label="Planejado e realizado por matéria">
      <div className="flex flex-wrap gap-2 justify-between items-start">
        <div>
          <h2 className="font-bold text-white">Planejado × realizado</h2>
          <p className="text-xs text-slate-400">Semana de segunda a domingo. O saldo considera os blocos até hoje.</p>
        </div>
        <div className="flex flex-wrap gap-3 text-xs font-semibold">
          <span className="text-indigo-300">Planejado na semana · {time(total('planned'))}</span>
          <span className="text-teal-300">Estudado · {time(total('actual'))}</span>
        </div>
      </div>
      <div className="space-y-3 max-h-72 overflow-y-auto pr-2">
        {rows.map(row => {
          const gap = Math.round(row.scheduled - row.actual);
          return (
            <div key={row.key} className="grid sm:grid-cols-[minmax(6rem,1fr)_3fr_9rem] items-center gap-1 sm:gap-4">
              <span className="text-sm font-medium text-slate-200 break-words">{row.label}</span>
              <div>
                {['planned', 'actual'].map(key => (
                  <div key={key} className="flex gap-2 items-center">
                    <div className="flex-1 bg-slate-800 h-2 rounded overflow-hidden">
                      <div className={key === 'planned' ? 'h-full bg-indigo-400' : 'h-full bg-teal-400'} style={{ width: row[key] / max * 100 + '%' }} />
                    </div>
                    <span className="text-right text-xs font-mono w-16">
                      <span className="sr-only">{key === 'planned' ? 'Planejado ' : 'Estudado '}</span>{time(row[key])}
                    </span>
                  </div>
                ))}
              </div>
              <span className={'text-xs sm:text-right ' + (gap > 0 ? 'text-amber-300' : 'text-slate-300')}>
                {gap > 0 ? 'Faltam ' + time(gap) : gap < 0 ? '+' + time(-gap) + ' até hoje' : row.scheduled ? 'Em dia' : 'Agendado'}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
});
