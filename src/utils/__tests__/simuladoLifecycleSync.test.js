import { describe, it, expect, vi } from 'vitest';
import { createSimuladoSlice } from '../../store/slices/createSimuladoSlice';
import { createTrashSlice } from '../../store/slices/createTrashSlice';
import { mergeAppStatePure } from '../cloudSyncMerge';
import { markReplacedManualRows } from '../../store/slices/simuladoLifecycle';
import { validateAppState } from '../../store/schemas';
import { reconcileContestCalibration } from '../simuladoCalibration';

const date = '2026-10-01';
function setup() {
  const rows = ['a', 'b'].map((id, i) => ({ id, batchId: 'batch-' + id, date, source:'manual', subject:'Teste', total:10, correct: i ? 8 : 2 }));
  const summary = { id:'daily', type:'auto-analyzer', batchId:'batch-b', source:'manual', date, total:20, correct:10, score:50, xpAwarded:true };
  const state = { appState: { version:1, activeId:'c', trash:[], contests:{ c:{simuladoRows:rows,simulados:[summary],categories:[],maxScore:100,minScore:0} } } };
  const setter = (fn) => fn(state);
  return { state, contest:state.appState.contests.c, ...createSimuladoSlice(setter), ...createTrashSlice(setter,()=>state) };
}
describe('simulado lifecycle across devices',()=>{
  it('reconciles calibration at deletion, cloud merge and restoration without a mounted statistics page', () => {
    const s = setup();
    s.contest.calibrationEvents = [{ id: 'forecast', category: 'global', timestamp: 1000, targetScore: 40, observed: null }];
    reconcileContestCalibration(s.contest);
    expect(s.contest.calibrationEvents[0].observedScore).toBe(50);
    const oldDevice = JSON.parse(JSON.stringify(s.state.appState));
    s.deleteSimulado('batch-b');
    expect(s.contest.calibrationEvents[0]).toMatchObject({ observedScore: 20, observed: 0 });
    const merged = mergeAppStatePure(s.state.appState, oldDevice);
    expect(merged.contests.c.calibrationEvents[0]).toMatchObject({ observedScore: 20, observed: 0 });
    s.restoreFromTrash(s.state.appState.trash[0].id);
    expect(s.contest.calibrationEvents[0]).toMatchObject({ observedScore: 50, observed: 1 });
  });
  it('rebuilds the daily total on a partial delete and restore',()=>{
    const s=setup();s.deleteSimulado('batch-b');
    expect(s.contest.simulados).toMatchObject([{total:10,correct:2,score:20}]);
    s.restoreFromTrash(s.state.appState.trash[0].id);
    expect(s.contest.simulados).toMatchObject([{total:20,correct:10,score:50,xpAwarded:true}]);
  });
  it('deletes the legacy AI group without also removing a distinct batch on the same day',()=>{
    const s=setup();
    s.contest.simuladoRows.push({id:'older',date,isAuto:true,total:2,correct:1},{id:'ai-row',date,batchId:'abc',type:'ai-simulado',total:3,correct:1});
    s.contest.simulados.push({id:'old-summary',date,type:'ai-simulado'},{id:'ai-summary',date,batchId:'abc',type:'ai-simulado'});
    s.deleteSimulado('ai-'+date);
    expect(s.contest.simuladoRows.map(r=>r.id)).toEqual(['a','b','ai-row']);
    expect(s.contest.simulados.map(r=>r.id)).toEqual(['daily','ai-summary']);
  });
  it('recovers an implicitly removed daily summary after the last row is restored',()=>{
    const s=setup();s.deleteSimulado('a');s.deleteSimulado('b');
    expect(s.contest.simulados).toHaveLength(0);
    s.restoreFromTrash(s.state.appState.trash[1].id);
    expect(s.contest.simulados).toMatchObject([{total:10,correct:8,score:80}]);
  });
  it('restores the first deletion first after two successive deletions',()=>{
    const s=setup();s.deleteSimulado('a');s.deleteSimulado('b');
    s.restoreFromTrash(s.state.appState.trash[0].id);
    expect(s.contest.simulados).toMatchObject([{total:10,correct:2,score:20}]);
    s.restoreFromTrash(s.state.appState.trash[0].id);
    expect(s.contest.simulados).toMatchObject([{total:20,correct:10,score:50}]);
  });
  it('does not revive deleted rows or a dismissed trash entry when merging a stale replica',()=>{
    const s=setup(),before=structuredClone(s.state.appState);
    s.deleteSimulado('a');
    const deleted=structuredClone(s.state.appState);
    before.contests.c.lastUpdated='2099-01-01';before.version+=20;
    const merge=(other)=>mergeAppStatePure(s.state.appState,other);
    expect(merge(before).contests.c.simuladoRows.map(r=>r.id)).toEqual(['b']);
    s.restoreFromTrash(s.state.appState.trash[0].id);
    const restored=merge(deleted);
    expect(restored.contests.c.simuladoRows.map(r=>r.id).sort()).toEqual(['a','b']);
    expect(restored.trash).toHaveLength(0);
    s.deleteSimulado('a');const staleTrash=structuredClone(s.state.appState);s.emptyTrash();
    expect(merge(staleTrash).trash).toHaveLength(0);
  });
  it('rebuilds an affected category from surviving rows while retaining an unrelated day',()=>{
    const s=setup(), legacy={date:'2026-09-14',score:75,correct:3,total:4};
    s.contest.categories=[{id:'subject',name:'Teste',simuladoStats:{history:[legacy,{date,total:20,correct:10,score:50}]}}];
    const stale=structuredClone(s.state.appState);
    s.deleteSimulado('a');
    stale.contests.c.lastUpdated='2099-01-01';
    const merged=mergeAppStatePure(s.state.appState,stale);
    expect(merged.contests.c.categories[0].simuladoStats.history).toMatchObject([
      {date:legacy.date,total:4,correct:3},{date,total:10,correct:8,score:80},
    ]);
  });
  it('removes only replaced manual rows, preserving same-ID edits, another day and local retention evictions',()=>{
    const s=setup(), old=s.contest.simuladoRows[0], same=s.contest.simuladoRows[1];
    const previousDay={...old,date:'2026-09-23'}, stale=structuredClone(s.state.appState);
    stale.contests.c.simuladoRows.push(previousDay);
    const edited={...same,correct:9,lastUpdated:'2026-11-02'}, replacement={...old,id:'replacement'};
    s.contest.simuladoRows=[edited,replacement];
    markReplacedManualRows(s.contest,[old,same,previousDay],[previousDay],[edited,replacement],'2026-11-02');
    const merged=mergeAppStatePure(s.state.appState,stale).contests.c.simuladoRows;
    expect(merged).toHaveLength(3);
    expect(merged).toEqual(expect.arrayContaining([edited,replacement,previousDay]));
  });
  it('persists deletion and restore order across reloads and repeated actions in the same millisecond',()=>{
    vi.useFakeTimers();vi.setSystemTime(new Date('2026-10-02T12:00:00Z'));
    try {
      const s=setup();
      s.deleteSimulado('a');s.restoreFromTrash(s.state.appState.trash[0].id);
      const live=structuredClone(s.state.appState);
      s.deleteSimulado('a');
      const deleted=validateAppState(structuredClone(s.state.appState));
      expect(mergeAppStatePure(deleted,live).contests.c.simuladoRows.map(r=>r.id)).toEqual(['b']);
      s.restoreFromTrash(s.state.appState.trash[0].id);
      const restored=mergeAppStatePure(validateAppState(s.state.appState),deleted);
      expect(restored.contests.c.simuladoRows.map(r=>r.id).sort()).toEqual(['a','b']);
      expect(restored.trash).toHaveLength(0);
    } finally {vi.useRealTimers();}
  });
});
