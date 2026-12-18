import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import AnimatedMantaRay from '../AnimatedMantaRay';
import { LEFT_TIP_INDEX, buildMantaPath, buildWakeData, projectVertex } from '../mantaKinematics';
import { MANTA_UV_POINTS } from '../mantaGeometry';
import WelcomeScreen from '../WelcomeScreen';
import Login from '../Login';

vi.mock('../../context/useAuth', () => ({
    useAuth: () => ({
        login: vi.fn(),
        signup: vi.fn(),
    }),
}));

vi.mock('../../services/firebase', () => ({
    isLocalMode: false,
}));

function parsePathPoints(d) {
    const coords = d.match(/-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?/g) || [];
    return coords.map((pair) => {
        const [x, y] = pair.split(',').map(Number);
        return { x, y };
    });
}

describe('AnimatedMantaRay kinematics and entrance screens', () => {
    let rafCallbacks;
    let originalMatchMedia;

    const flushNextFrame = (timestamp) => {
        const entry = rafCallbacks.entries().next().value;
        if (!entry) return false;
        const [id, cb] = entry;
        rafCallbacks.delete(id);
        cb(timestamp);
        return true;
    };

    beforeEach(() => {
        rafCallbacks = new Map();
        let nextId = 1;
        vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
            const id = nextId++;
            rafCallbacks.set(id, cb);
            return id;
        });
        vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
            rafCallbacks.delete(id);
        });
        originalMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn().mockImplementation((query) => ({
            matches: false,
            media: query,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }));
    });

    afterEach(() => {
        cleanup();
        sessionStorage.removeItem('mantaMotion');
        vi.restoreAllMocks();
        window.matchMedia = originalMatchMedia;
    });

    it('generates finite, non-clipped SVG paths with distinct wing/tail kinematics across swim phases', () => {
        const restPath = buildMantaPath(0, 0, 0, 0, true);
        const phaseUp = buildMantaPath(Math.PI * 0.5, 0.2, 0, 0, false);
        const phaseDown = buildMantaPath(Math.PI * 1.5, -0.2, 0, 0, false);

        expect(restPath.startsWith('M')).toBe(true);
        expect(restPath.endsWith('Z')).toBe(true);
        expect(phaseUp).not.toBe(phaseDown);

        for (const d of [restPath, phaseUp, phaseDown]) {
            const pts = parsePathPoints(d);
            expect(pts.length).toBe(355);
            for (const { x, y } of pts) {
                expect(Number.isFinite(x)).toBe(true);
                expect(Number.isFinite(y)).toBe(true);
                expect(x).toBeGreaterThanOrEqual(0);
                expect(x).toBeLessThanOrEqual(510);
                expect(y).toBeGreaterThanOrEqual(0);
                expect(y).toBeLessThanOrEqual(470);
            }
        }

        // Left wingtip (vertex 0) sweeps significantly higher on upstroke than downstroke
        const upPts = parsePathPoints(phaseUp);
        const downPts = parsePathPoints(phaseDown);
        expect(upPts[0].y).toBeLessThan(downPts[0].y - 30);

        // Full 24-frame swim cycle + hover deflection remains bounded inside viewBox
        for (let k = 0; k < 24; k++) {
            const ph = (k / 24) * Math.PI * 2;
            const d = buildMantaPath(ph, ph * 0.36, 0.5, -0.5, false);
            const pts = parsePathPoints(d);
            expect(pts.length).toBe(355);
            for (const { x, y } of pts) {
                expect(x).toBeGreaterThanOrEqual(0);
                expect(x).toBeLessThanOrEqual(510);
                expect(y).toBeGreaterThanOrEqual(0);
                expect(y).toBeLessThanOrEqual(470);
            }
        }

        // Smooth quadratic wake spline starts at wingtip and advects downstream
        const wake = buildWakeData(LEFT_TIP_INDEX, Math.PI * 0.5, 0.2, 0, 0);
        expect(wake.d.startsWith('M')).toBe(true);
        expect(wake.d).toContain('Q');
        expect(Number.isFinite(wake.xEnd)).toBe(true);
    });

    it('animates smoothly via requestAnimationFrame and cancels on unmount', () => {
        const { container, unmount } = render(<AnimatedMantaRay ariaLabel="Arraia Teste" />);
        const wrapper = screen.getByRole('img', { name: 'Arraia Teste' });
        expect(wrapper).toBeTruthy();

        const pathEl = container.querySelector('path[data-manta-body="true"]');
        const initialD = pathEl.getAttribute('d');
        expect(rafCallbacks.size).toBe(1);

        expect(flushNextFrame(100)).toBe(true);
        const frame1D = pathEl.getAttribute('d');
        expect(frame1D).not.toBe(initialD);

        expect(flushNextFrame(500)).toBe(true);
        const frame2D = pathEl.getAttribute('d');
        expect(frame2D).not.toBe(frame1D);
        const bubbles = container.querySelectorAll('[data-manta-bubble="true"]');
        expect(bubbles.length).toBeGreaterThan(0);
        expect(Array.from(bubbles).some((bubble) => Number(bubble.getAttribute('opacity')) > 0.2)).toBe(true);

        unmount();
        expect(rafCallbacks.size).toBe(0);
    });

    it('swims across the scene from the first second and through multiple strokes without interaction', () => {
        const { container } = render(<AnimatedMantaRay interactive={false} />);
        const drift = container.querySelector('[data-manta-drift]');
        const x = () => Number(drift.getAttribute('transform').match(/translate\(([-\d.]+)/)[1]);
        flushNextFrame(0);
        const start = x();
        for (let frame = 1; frame <= 180; frame++) {
            flushNextFrame(frame * 50);
            if (frame === 20) expect(x()).toBeGreaterThan(start + 12);
            if (frame === 144) expect(x()).toBeCloseTo(start, 1);
        }
        expect(x()).toBeGreaterThan(start + 20);
        expect(rafCallbacks.size).toBe(1);
    });

    it('adds a smooth impulse on top of the automatic glide, including on repeated clicks', () => {
        const { container } = render(<AnimatedMantaRay ariaLabel="Arraia Flutuante" />);
        const wrapper = screen.getByRole('img', { name: 'Arraia Flutuante' });
        const driftGroup = container.querySelector('[data-manta-drift="true"]');
        const restingTransform = driftGroup.getAttribute('transform');

        act(() => {
            flushNextFrame(100);
            wrapper.click();
            for (let frame = 0; frame < 14; frame++) {
                flushNextFrame(116 + frame * 100);
            }
        });

        expect(driftGroup.getAttribute('transform')).not.toBe(restingTransform);

        const xBeforeRetap = Number(driftGroup.getAttribute('transform').match(/translate\(([-\d.]+)/)[1]);
        expect(xBeforeRetap).toBeGreaterThan(10);
        act(() => {
            wrapper.click();
            flushNextFrame(1516);
        });
        const xAfterRetap = Number(driftGroup.getAttribute('transform').match(/translate\(([-\d.]+)/)[1]);
        expect(Math.abs(xAfterRetap - xBeforeRetap)).toBeLessThan(1);

        // A burst of taps must not push the ray out of the entrance panel.
        for (let frame = 1; frame <= 240; frame++) {
            if (frame % 6 === 0) wrapper.click();
            flushNextFrame(1516 + frame * 50);
            const x = Number(driftGroup.getAttribute('transform').match(/translate\(([-\d.]+)/)[1]);
            expect(Math.abs(x)).toBeLessThan(95);
        }
    });

    it('resumes from the same frame after manual pause and remembers the choice between entrance screens', () => {
        const { container, unmount } = render(<Login />);
        const drift = container.querySelector('[data-manta-drift]');
        flushNextFrame(0);
        flushNextFrame(50);
        const before = drift.getAttribute('transform');
        fireEvent.click(screen.getByRole('button', { name: 'Pausar animação da arraia' }));
        expect(rafCallbacks.size).toBe(0);
        expect(drift.getAttribute('transform')).toBe(before);
        fireEvent.click(screen.getByRole('button', { name: 'Animar arraia' }));
        flushNextFrame(5000);
        expect(drift.getAttribute('transform')).toBe(before);
        flushNextFrame(5050);
        expect(drift.getAttribute('transform')).not.toBe(before);
        fireEvent.click(screen.getByRole('button', { name: 'Pausar animação da arraia' }));
        unmount();

        render(<WelcomeScreen onDismiss={vi.fn()} />);
        expect(screen.getByRole('button', { name: 'Animar arraia' })).toBeTruthy();
    });

    it('allows opting into motion from the welcome screen without triggering entry', () => {
        window.matchMedia = vi.fn(() => ({ matches: true }));
        const onDismiss = vi.fn();
        const { container } = render(<WelcomeScreen onDismiss={onDismiss} />);
        const drift = container.querySelector('[data-manta-drift]');
        const play = screen.getByRole('button', { name: 'Animar arraia' });
        fireEvent.keyDown(play, { key: 'Enter' });
        fireEvent.click(play);
        expect(onDismiss).not.toHaveBeenCalled();
        act(() => {
            for (let i = 0; i < 6; i++) flushNextFrame(i * 20);
        });
        expect(drift.getAttribute('transform')).not.toBe('translate(0 0)');
        fireEvent.keyDown(document, { key: 'Enter' });
        fireEvent.keyDown(document, { key: 'Enter' });
        expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('honors OS reduced motion by default and allows an explicit animation override', () => {
        window.matchMedia = vi.fn().mockImplementation((query) => ({
            matches: query === '(prefers-reduced-motion: reduce)',
            media: query,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }));

        const { container: defaultContainer, unmount: unmountDefault } = render(
            <AnimatedMantaRay ariaLabel="Arraia Animada" respectReducedMotion={false} />
        );
        expect(defaultContainer.querySelector('path[data-manta-body="true"]')).toBeTruthy();
        expect(rafCallbacks.size).toBe(1);
        unmountDefault();

        const { container } = render(<AnimatedMantaRay ariaLabel="Arraia Reduzida" />);
        const pathEl = container.querySelector('path[data-manta-body="true"]');
        expect(pathEl.getAttribute('d')).toBe(buildMantaPath(0, 0, 0, 0, true));
        expect(rafCallbacks.size).toBe(0);
    });

    it('resets body gradient, shadow, and wake motes to rest pose when OS toggles prefers-reduced-motion dynamically', () => {
        const listeners = [];
        const originalMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn().mockImplementation((query) => ({
            matches: false,
            media: query,
            onchange: null,
            addEventListener: (_event, cb) => listeners.push(cb),
            removeEventListener: (_event, cb) => {
                const idx = listeners.indexOf(cb);
                if (idx >= 0) listeners.splice(idx, 1);
            },
            addListener: (cb) => listeners.push(cb),
            removeListener: (cb) => {
                const idx = listeners.indexOf(cb);
                if (idx >= 0) listeners.splice(idx, 1);
            },
            dispatchEvent: vi.fn()
        }));

        try {
            const { container } = render(<AnimatedMantaRay respectReducedMotion />);
            expect(listeners.length).toBeGreaterThan(0);

            act(() => {
                listeners.forEach((cb) => cb({ matches: true }));
            });

            const shadowEl = container.querySelector('g[transform*="translate(268 292)"]');
            expect(shadowEl).not.toBeNull();
            expect(shadowEl.getAttribute('transform')).toBe('translate(268 292) rotate(-31)');
            expect(shadowEl.getAttribute('opacity')).toBe('0.32');

            const motes = container.querySelectorAll('[data-manta-bubble]');
            expect(motes.length).toBeGreaterThan(0);
            motes.forEach((mote) => {
                expect(mote.getAttribute('opacity')).toBe('0');
            });
        } finally {
            window.matchMedia = originalMatchMedia;
        }
    });

    it('renders AnimatedMantaRay on both Login and WelcomeScreen entrance views', () => {
        render(<Login />);
        expect(screen.getByRole('img', { name: 'Método Arraia' })).toBeTruthy();
        expect(screen.getByText('MÉTODO ARRAIA')).toBeTruthy();
        cleanup();

        render(<WelcomeScreen onDismiss={vi.fn()} />);
        expect(screen.getByRole('img', { name: 'Manta Logo' })).toBeTruthy();
        expect(screen.getByText('Bem-vindo')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Entrar no Método Arraia' })).toBeTruthy();
    });

    it('pauses requestAnimationFrame when tab is hidden or outside viewport and resumes when visible', () => {
        let isHidden = false;
        const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => isHidden });

        let ioCallback = null;
        const OriginalIO = window.IntersectionObserver;
        window.IntersectionObserver = vi.fn(function MockIntersectionObserver(cb) {
            ioCallback = cb;
            return { observe: vi.fn(), disconnect: vi.fn(), unobserve: vi.fn() };
        });

        try {
            const { container } = render(<AnimatedMantaRay ariaLabel="Arraia Pausável" />);
            expect(rafCallbacks.size).toBe(1);
            expect(container.querySelectorAll('path[data-manta-body="true"]').length).toBe(1);
            expect(container.querySelectorAll('svg use').length).toBe(3);

            act(() => {
                isHidden = true;
                document.dispatchEvent(new Event('visibilitychange'));
            });
            expect(rafCallbacks.size).toBe(0);

            act(() => {
                isHidden = false;
                document.dispatchEvent(new Event('visibilitychange'));
            });
            expect(rafCallbacks.size).toBe(1);

            act(() => {
                ioCallback?.([{ isIntersecting: false }]);
            });
            expect(rafCallbacks.size).toBe(0);

            act(() => {
                ioCallback?.([{ isIntersecting: true }]);
            });
            expect(rafCallbacks.size).toBe(1);
        } finally {
            window.IntersectionObserver = OriginalIO;
            if (hiddenDescriptor) {
                Object.defineProperty(document, 'hidden', hiddenDescriptor);
            } else {
                delete document.hidden;
            }
        }
    });

    it('precomputed vertex kinematics match direct projectVertex output accurately', () => {
        const phase = 1.23;
        const rollPhase = phase * 0.36;
        const d = buildMantaPath(phase, rollPhase, 0.25, -0.35, false);
        const pts = parsePathPoints(d);
        expect(pts.length).toBe(355);

        for (const idx of [0, 45, 91, 178, 250, 354]) {
            const [ex, ey] = projectVertex(
                MANTA_UV_POINTS[idx * 2],
                MANTA_UV_POINTS[idx * 2 + 1],
                phase,
                rollPhase,
                0.25,
                -0.35,
                false
            );
            expect(pts[idx].x).toBeCloseTo(ex, 1);
            expect(pts[idx].y).toBeCloseTo(ey, 1);
        }
    });
});
