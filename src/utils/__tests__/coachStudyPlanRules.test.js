import { describe, expect, it } from 'vitest';
import { calculateUrgency, extractMetrics, generateDailyGoals, getWeakestTopicsList } from '../coachLogic.js';
import { forecastText, rotateTiedSubjects } from '../coach/studyPlanRules.js';

const category = { id: 'civil', name: 'Direito Civil' };
const options = { now: '2026-11-29', targetScore: 80, maxScore: 100 };
const studyLog = (minutes, extra = {}) => ({ categoryId: category.id, date: options.now, minutes, ...extra });

describe('Coach study recommendations', () => {
    it('keeps the same urgency when all syllabus weights change units', () => {
        function scores(scale) {
            const subjects = [1, 2].map((w, i) => ({ id: String(i), name: 'Matéria ' + i, weight: w * scale }));
            return subjects.map(subject => calculateUrgency(subject, [], [], { ...options, allCategories: subjects }).score);
        }
        expect(scores(1)).toEqual(scores(5));
        expect(scores(5)).toEqual(scores(10));
        expect(scores(1)[1]).toBeGreaterThan(scores(1)[0]);
    });

    it('combines short sessions on one day only, ignoring future logs', () => {
        const recency = logs => extractMetrics(category, [], logs, options);
        expect(recency([studyLog(30)]).daysSinceLastStudy).toBe(0);
        expect(recency([studyLog(10), studyLog(10), studyLog(10)]).recencyUnknown).toBe(false);
        expect(recency([studyLog(10), studyLog(10, { date: '2026-11-28' })]).recencyUnknown).toBe(true);
        expect(recency([studyLog(30, { date: '2026-11-30' })]).recencyUnknown).toBe(true);
    });

    it('updates the topic order after correcting answers without changing the total', () => {
        const row = { id: 'prova', categoryId: category.id, date: options.now, total: 20, correct: 10,
            topics: [{ name: 'Competência', total: 10, correct: 1 }, { name: 'Recursos', total: 10, correct: 9 }] };
        const first = () => getWeakestTopicsList(category, [row], 100, 2, 0, options)[0].name;
        expect(first()).toBe('Competência');
        row.topics[0].correct = 9;
        row.topics[1].correct = 1;
        expect(first()).toBe('Recursos');
    });

    it('describes the simulated target and horizon separately from the final target', () => {
        const message = forecastText(91, 57, 80, 21);
        expect(message).toContain('57 pts em 21 dias: 91%');
        expect(message).toContain('meta final é 80 pts');
        expect(forecastText(85, 80, 80, 0)).toContain('80 pts hoje');
        expect(forecastText(85, 80, 80, 1)).not.toContain('intermediária');
    });

    it('only compares measured practice at the same reference pace', () => {
        const flagged = (minutes, extra) => generateDailyGoals([category], [], [studyLog(minutes, extra)], options)
            .some(task => task.id === 'civil-trap-trap');
        expect(flagged(540, { questions: 90 })).toBe(false);
        expect(flagged(600, { questions: 100 })).toBe(false);
        expect(flagged(600, { studyMode: 'teoria', questions: 0 })).toBe(false);
        expect(flagged(600, { studyMode: 'questoes' })).toBe(false);
        expect(flagged(600, { studyMode: 'questoes', questions: 0 })).toBe(true);
    });

    it('rotates exact ties while preserving higher scores', () => {
        const ranked = [10, 5, 5, 5].map((score, id) => ({ id, urgency: { score, normalizedScore: score } }));
        const a = rotateTiedSubjects(ranked, '2026-11-28');
        const b = rotateTiedSubjects(ranked, '2026-11-29');
        expect(a[0]).toBe(b[0]);
        expect(a[1]).not.toBe(b[1]);
        expect(new Set(a)).toEqual(new Set(b));
    });
});
