import { afterEach, expect, it, vi } from 'vitest';
import { collectStudyActivity, reconcileStudyRecords } from '../studyRecords.js';
import { buildAchievementStats, calculateStudyStreak } from '../analytics.js';
import { sanitizeContest } from '../../store/schemas.js';

afterEach(() => vi.useRealTimers());

it('counts linked Pomodoro records once and includes sessions without a log', () => {
  const today = '2026-11-30';
  const timestamp = '2026-11-29T18:30:00.000Z';
  const logs = { first: { id: 'a', date: '2026-11-29', minutos: 25 } };
  const sessions = [
    { id: 'b', logReferenceId: 'a', startTime: timestamp, duration: 25 },
    { id: 'c', startTime: timestamp, duration: 10 },
    { id: 'd', date: '2026-12-01', duration: 15 },
    { id: 'e', duration: 40 },
    { id: 'f', date: today, type: 'flashcard', minutes: 5 },
  ];

  const records = reconcileStudyRecords(logs, sessions, today);
  expect(records.map(({ id, date, minutes }) => [id, date, minutes])).toEqual([
    ['a', timestamp, 25], ['c', timestamp, 10],
  ]);
  expect(logs.first.date).toBe('2026-11-29');
});

it('preserva chaves do Firebase, modalidades e durações de registros antigos sem datar a importação como estudo', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-12T18:00:00Z'));
  const contest = sanitizeContest({
    studyLogs: {
      log1: { date: '2026-12-11', minutes: 25 },
      semData: { minutes: 50 },
      antigo: { lastUpdated: '2026-12-01', minutes: 0, minutos: 10 },
    },
    studySessions: {
      session1: { startTime: '2026-12-11T21:00:00Z', duration: 25, logReferenceId: 'log1', studyMode: 'questoes', energyLevel: 4, categoryId: 'pt' },
      session2: { startTime: '2026-12-12T18:00:00Z', endTime: '2026-12-12T18:15:00Z' },
      semData2: { duration: 70 },
    },
  });
  const records = reconcileStudyRecords(contest.studyLogs, contest.studySessions);
  expect(records).toHaveLength(3);
  expect(records[0]).toMatchObject({ id: 'log1', minutes: 25, categoryId: 'pt', studyMode: 'questoes', energyLevel: 4 });
  expect(records[1]).toMatchObject({ id: 'antigo', date: '2026-12-01', minutes: 10 });
  expect(records[2]).toMatchObject({ id: 'session2', minutes: 15 });
  expect(contest.studySessions[1].duration).toBe(15);
});

it('conta a sessão uma vez nas conquistas e preserva o dia de revisão sem atribuir horas aos cartões', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-12T18:00:00Z'));
  const logs = [
    { id: 'c', date: '2026-12-11', type: 'flashcard', minutes: 50 },
    { id: 'd', date: '2026-12-13', categoryId: 'futuro', minutes: 50 },
  ];
  const session = { id: 's', date: '2026-12-12', duration: 25, categoryId: 'pt', logReferenceId: 'l' };
  const sessions = [session, { ...session, logReferenceId: null }];
  const activity = collectStudyActivity(logs, sessions);
  expect(activity.map(entry => entry.minutes)).toEqual([25, 0]);
  expect(calculateStudyStreak([...activity, logs[1]])).toMatchObject({ current: 2, best: 2 });
  const achievement = buildAchievementStats({ studyLogs: logs, studySessions: sessions });
  expect(achievement).toMatchObject({
    flashcardReviews: 1, subjectsStudied: 1, currentStreak: 2, studiedWeekend: true,
    pomodorosCompleted: 1, pomodorosToday: 1,
  });
});

it('evita recontar uma sessão cujo log original já saiu do histórico ao calcular o indicador de foco', () => {
  const date = '2026-12-11';
  const sessions = [{ id: 'sessao', logReferenceId: 'log-antigo', date, duration: 35 }];
  const focus = reconcileStudyRecords([], sessions, date);
  expect(reconcileStudyRecords(focus, sessions, date)).toEqual(focus);
});
