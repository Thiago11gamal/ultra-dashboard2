// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/useAppStore';
import VerifiedStats from '../VerifiedStats';

vi.mock('../MonteCarloGauge', () => ({ default: () => null }));

const contestId = 'stats-target';
const initialAppState = useAppStore.getState().appState;
const readProfile = () => useAppStore.getState().appState.contests[contestId].user;

function ContestStats() {
    const profile = useAppStore(state => state.appState.contests[contestId].user);
    return <VerifiedStats user={profile} />;
}

function openStats(user) {
    useAppStore.setState({
        appState: {
            ...initialAppState,
            activeId: contestId,
            contests: {
                ...initialAppState.contests,
                [contestId]: { minScore: 0, maxScore: 200, user, categories: [] }
            }
        }
    });
    const view = render(<ContestStats />);
    fireEvent.click(screen.getByRole('button', { name: 'Configurar Classificações e Meta' }));
    return view;
}

afterEach(() => {
    cleanup();
    useAppStore.setState({ appState: initialAppState });
});

describe('Stats target in exam points', () => {
    it.each([
        [{ targetScore: 75, targetScoreIsPercentage: true }, '150'],
        [{ targetScore: 75, targetScoreUnit: '%' }, '150'],
        [{ targetScore: 75 }, '75'],
        [{ targetProbability: 75 }, '150'],
    ])('reads %o without rewriting the profile', (profile, expected) => {
        openStats(profile);
        expect(screen.getByRole('slider', { name: 'Meta de classificação' }).value).toBe(expected);
        expect(readProfile()).toEqual(profile);
    });

    it('keeps the last pointer edit in points when the page is closed immediately', () => {
        const view = openStats({ targetScore: 75, targetScoreUnit: '%', targetScoreIsPercentage: true });
        const slider = screen.getByRole('slider', { name: 'Meta de classificação' });

        fireEvent.pointerDown(slider);
        fireEvent.change(slider, { target: { value: '75' } });
        expect(readProfile().targetScoreUnit).toBe('%');
        fireEvent.pointerUp(slider);
        view.unmount();

        expect(readProfile()).toMatchObject({ targetScore: 75, targetScoreUnit: 'points', targetScoreIsPercentage: false });
        render(<ContestStats />);
        fireEvent.click(screen.getByRole('button', { name: 'Configurar Classificações e Meta' }));
        expect(screen.getByRole('slider', { name: 'Meta de classificação' }).value).toBe('75');
    });

    it('saves a zero-point edit without a pointer drag', () => {
        const view = openStats({ targetScore: null });
        fireEvent.change(screen.getByRole('slider', { name: 'Meta de classificação' }), { target: { value: '0' } });
        view.unmount();
        expect(readProfile().targetScore).toBe(0);
    });
});
