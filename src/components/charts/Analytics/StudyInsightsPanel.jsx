import React, { useMemo } from 'react';
import { getDateKey } from '../../../utils/dateHelper';
import { buildStudyInsights } from '../../../utils/studyInsights';

const fmt = value => Number(value).toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const displayDate = date => (typeof date === 'string' ? date.split('-').reverse().join('/') : '—');

const STATUS_BADGE = {
  'Recaída': 'border-rose-500/30 bg-rose-500/15 text-rose-200',
  'Abaixo da meta': 'border-amber-500/30 bg-amber-500/15 text-amber-200',
  'Recuperado': 'border-emerald-500/30 bg-emerald-500/15 text-emerald-200',
  'Na meta': 'border-teal-500/30 bg-teal-500/15 text-teal-200',
  'Primeiro registro': 'border-slate-500/30 bg-slate-500/15 text-slate-300',
};

const STATUS_ORDER = ['Recaída', 'Abaixo da meta', 'Recuperado', 'Na meta', 'Primeiro registro'];

export const StudyInsightsPanel = React.memo(function StudyInsightsPanel({
  rows = [],
  categories = [],
  today,
  minScore = 0,
  maxScore = 100,
  penalty = 0,
  target = 80,
  weights = null,
  equalMode = true,
}) {
  const resolvedToday = today || getDateKey(new Date());
  const insights = useMemo(
    () => buildStudyInsights({
      rows,
      categories,
      today: resolvedToday,
      minScore,
      maxScore,
      penalty,
      target,
      weights,
      equalMode,
    }),
    [rows, categories, resolvedToday, minScore, maxScore, penalty, target, weights, equalMode]
  );

  const { recovery, difficulty, gaps, checks, goalPct } = insights;
  const skippedCount = checks.invalid + checks.future + checks.duplicates;
  if (checks.scored === 0 && skippedCount === 0) return null;

  const statusCounts = STATUS_ORDER.map(status => ({
    status,
    count: recovery.filter(item => item.status === status).length,
  })).filter(item => item.count > 0);

  return (
    <section
      className="glass rounded-3xl border border-white/10 bg-slate-900/40 p-6 shadow-2xl space-y-6"
      aria-label="Diagnóstico detalhado dos simulados"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-black text-white tracking-tight">
            Diagnóstico por Tópico, Dificuldade e Lacunas
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Meta de referência equivalente a {fmt(goalPct)}% da escala da prova.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded-lg border border-teal-500/25 bg-teal-500/10 px-2.5 py-1 font-semibold text-teal-200 tabular-nums">
            {checks.scored} {checks.scored === 1 ? 'registro válido' : 'registros válidos'}
          </span>
          {skippedCount > 0 && (
            <span className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1 font-semibold text-amber-200 tabular-nums">
              {skippedCount} {skippedCount === 1 ? 'ignorado na auditoria' : 'ignorados na auditoria'}
            </span>
          )}
        </div>
      </div>

      {checks.scored > 0 && (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="rounded-2xl border border-white/5 bg-slate-950/50 p-4 space-y-3">
              <div>
                <h3 className="text-sm font-bold text-white">Lacunas ponderadas até a meta</h3>
                <p className="text-xs text-slate-400">
                  Disciplinas ordenadas pelo impacto da distância até a meta ou corte mínimo.
                </p>
              </div>
              {gaps.length === 0 ? (
                <p className="text-xs text-slate-400">
                  Vincule os simulados às matérias ativas do edital para medir o impacto ponderado.
                </p>
              ) : (
                <div className="space-y-2.5 max-h-60 overflow-y-auto pr-1">
                  {gaps.map(item => (
                    <div
                      key={item.key}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/[0.03] px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-200 break-words">{item.subject}</div>
                        <div className="text-[11px] text-slate-400 tabular-nums">
                          Último em {displayDate(item.day)} · {fmt(item.pct)}% · Peso {fmt(item.weight)}
                        </div>
                      </div>
                      <span
                        className={`font-mono font-bold tabular-nums ${
                          item.gap > 0 ? 'text-amber-300' : 'text-emerald-300'
                        }`}
                      >
                        {item.gap > 0 ? `Faltam ${fmt(item.gap)} pts` : 'Meta atingida'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-2xl border border-white/5 bg-slate-950/50 p-4 space-y-3">
              <div>
                <h3 className="text-sm font-bold text-white">Desempenho por nível de dificuldade</h3>
                <p className="text-xs text-slate-400">
                  Aproveitamento médio ponderado pelo volume de questões em cada nível informado.
                </p>
              </div>
              {difficulty.length === 0 ? (
                <p className="text-xs text-slate-400">
                  Informe o nível de dificuldade ao registrar simulados para comparar o desempenho por faixa.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {difficulty.map(row => {
                    const width = Math.max(0, Math.min(100, row.pct));
                    return (
                      <div key={row.level} className="space-y-1">
                        <div className="flex justify-between text-xs">
                          <span className="font-semibold text-slate-200">
                            Nível {fmt(row.level)}{' '}
                            <span className="font-normal text-slate-400">
                              ({row.attempts} {row.attempts === 1 ? 'registro' : 'registros'})
                            </span>
                          </span>
                          <strong className="font-mono text-white tabular-nums">{fmt(row.pct)}%</strong>
                        </div>
                        <div className="h-2 rounded-full bg-slate-800 overflow-hidden">
                          <div
                            className={row.pct >= goalPct ? 'h-full bg-teal-400' : 'h-full bg-indigo-400'}
                            style={{ width: `${width}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {recovery.length > 0 && (
            <div className="rounded-2xl border border-white/5 bg-slate-950/50 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-white">Recuperação e recaída por tópico</h3>
                  <p className="text-xs text-slate-400">
                    Histórico longitudinal de cada tópico frente à meta atual.
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5 text-[11px]">
                  {statusCounts.map(({ status, count }) => (
                    <span
                      key={status}
                      className={`rounded-lg border px-2 py-0.5 font-semibold tabular-nums ${
                        STATUS_BADGE[status] || STATUS_BADGE['Primeiro registro']
                      }`}
                    >
                      {status}: {count}
                    </span>
                  ))}
                </div>
              </div>

              <div className="max-h-72 overflow-auto">
                <table className="w-full min-w-[460px] text-xs tabular-nums">
                  <thead className="sticky top-0 z-10 bg-slate-900 text-slate-300">
                    <tr>
                      <th scope="col" className="p-2 text-left">Tópico</th>
                      <th scope="col" className="p-2 text-left">Matéria</th>
                      <th scope="col" className="p-2 text-left">Situação</th>
                      <th scope="col" className="p-2 text-right">Datas</th>
                      <th scope="col" className="p-2 text-right">Último</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recovery.map(item => (
                      <tr key={item.topicKey} className="border-t border-white/5">
                        <th scope="row" className="p-2 text-left font-medium text-slate-200 break-words">
                          {item.topic}
                        </th>
                        <td className="p-2 text-left text-slate-400 break-words">{item.subject}</td>
                        <td className="p-2 text-left">
                          <span
                            className={`inline-block rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                              STATUS_BADGE[item.status] || STATUS_BADGE['Primeiro registro']
                            }`}
                          >
                            {item.status}
                          </span>
                        </td>
                        <td className="p-2 text-right text-slate-400">{item.history.length}</td>
                        <td className="p-2 text-right font-mono font-bold text-white">{fmt(item.latest)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      <p className="text-xs leading-relaxed text-slate-400">
        Auditoria dos registros: {checks.scored} contabilizado(s)
        {checks.invalid > 0 ? ` · ${checks.invalid} inválido(s) ou inconsistente(s)` : ''}
        {checks.future > 0 ? ` · ${checks.future} com data futura ignorado(s)` : ''}
        {checks.duplicates > 0 ? ` · ${checks.duplicates} duplicado(s) ignorado(s)` : ''}
        {checks.unmatched > 0 ? ` · ${checks.unmatched} sem matéria correspondente no edital` : ''}
        {checks.unknownCounts > 0 ? ` · ${checks.unknownCounts} sem total de questões informado` : ''}.
      </p>
    </section>
  );
});
