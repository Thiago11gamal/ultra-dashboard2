import React, { useMemo, useState } from 'react';
import { ComposedChart, Area, CartesianGrid, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { evaluateForecasts, forecastScope } from '../../../utils/forecastHistory';

const number = n => n.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
const displayDate = date => date.split('-').reverse().join('/');
const field = 'rounded-lg border border-white/10 bg-slate-900 px-3 py-2 text-sm text-slate-200';
const EMPTY_DAYS = [];

export function ForecastComparison({ events = [] }) {
  const [subject, setSubject] = useState('global');
  const [days, setDays] = useState(30);
  const scopes = useMemo(() => {
    const sets = new Map();
    for (const e of events) {
      if (!e?.forecastDay || !Number.isFinite(e.forecastMean)) continue;
      const id = forecastScope(e);
      if (!sets.has(id)) sets.set(id, { label: id === 'global' ? 'Prova completa' : e.category, days: new Set() });
      sets.get(id).days.add(e.horizonDays);
    }
    const map = new Map();
    for (const [id, item] of sets) {
      map.set(id, { label: item.label, days: [...item.days].sort((a, b) => a - b) });
    }
    return map;
  }, [events]);
  const { key, horizons, horizon, summary } = useMemo(() => {
    const activeKey = scopes.has(subject) ? subject : scopes.keys().next().value;
    const activeHorizons = scopes.get(activeKey)?.days || EMPTY_DAYS;
    const activeHorizon = activeHorizons.includes(days) ? days : activeHorizons[0];
    return {
      key: activeKey,
      horizons: activeHorizons,
      horizon: activeHorizon,
      summary: evaluateForecasts(events, activeKey, activeHorizon),
    };
  }, [events, scopes, subject, days]);
  const { rows, mae, bias, covered, intervals, unmatched } = summary;
  if (!scopes.size) return <p className="text-sm text-slate-400">Abra a projeção futura do Monte Carlo para registrar uma previsão. A comparação começa quando houver um simulado na data prevista. O histórico antigo sem previsão de nota fica de fora.</p>;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3">
        <select aria-label="Matéria da previsão" className={field} value={key} onChange={e => setSubject(e.target.value)}>
          {[...scopes].map(([id, scope]) => <option key={id} value={id}>{scope.label}
            {[...scopes.values()].filter(s => s.label === scope.label).length > 1 ? ' · ' + id.slice(3) : ''}</option>)}
        </select>
        <select aria-label="Prazo da previsão" className={field} value={horizon} onChange={e => setDays(Number(e.target.value))}>
          {horizons.map(d => <option key={d} value={d}>{d} {d === 1 ? 'dia' : 'dias'} de antecedência</option>)}
        </select>
      </div>
      {rows.length > 0 && <>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {[
            ['Datas comparadas', rows.length], ['Erro médio absoluto', number(mae) + ' pp'],
            ['Previsão menos resultado', (bias > 0 ? '+' : '') + number(bias) + ' pp'],
            ['Dentro da faixa', intervals ? covered + ' de ' + intervals : 'Sem faixa'],
          ].map(([label, value]) => <div key={label} className="rounded-xl bg-white/5 p-3">
            <div className="text-xs text-slate-400">{label}</div><strong className="tabular-nums text-white">{value}</strong>
          </div>)}
        </div>
        <div role="img" aria-label="Previsão e nota observada em percentual da escala" className="h-64 min-w-0">
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <ComposedChart data={rows} margin={{ top: 8, right: 16, left: -16 }}>
              <CartesianGrid vertical={false} stroke="#334155" strokeDasharray="3 3" />
              <XAxis dataKey="day" tickFormatter={displayDate} minTickGap={18} stroke="#94a3b8" fontSize={10} />
              <YAxis domain={[0, 100]} unit="%" fontSize={10} stroke="#94a3b8" />
              <Tooltip contentStyle={{ backgroundColor: '#0f172a', borderRadius: 12, borderColor: '#334155' }}
                labelFormatter={displayDate} formatter={value => Array.isArray(value) ? value.map(number).join(' a ') + '%' : number(value) + '%'} />
              <Legend />
              <Area dataKey="interval" name="Faixa prevista" fill="#818cf8" fillOpacity={0.2} stroke="none" />
              <Line dataKey="predicted" name="Previsão" stroke="#a5b4fc" strokeDasharray="5 3" strokeWidth={2} />
              <Line dataKey="actual" name="Resultado" stroke="#2dd4bf" strokeWidth={2.5} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </>}
      <p className="text-xs leading-relaxed text-slate-400">Comparação por dia na escala de 0 a 100%. Um desvio positivo indica previsão acima do resultado. {unmatched > 0 && (unmatched + ' data(s) sem resultado compatível. Próxima referência disponível no histórico de previsões.')} {rows.length < 3 && 'Ainda há poucos resultados para avaliar a precisão.'}</p>
    </div>
  );
}
