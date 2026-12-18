import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { MANTA_BASIS, MANTA_VIEWBOX } from './mantaGeometry';
import {
    FLOW_MOTES,
    LEFT_TIP_INDEX,
    RIGHT_TIP_INDEX,
    ROLL_RATIO,
    SWIM_OMEGA,
    SWIM_PERIOD_SEC,
    buildMantaPath,
    buildWakeData,
    clamp,
    getMantaGlide,
} from './mantaKinematics';

const IMPULSE_DURATION = SWIM_PERIOD_SEC;
const MOTION_KEY = 'mantaMotion';

function initialPause(media, showMotionControl) {
    const reduced = Boolean(media?.matches);
    if (showMotionControl) {
        try {
            const choice = sessionStorage.getItem(MOTION_KEY);
            // Only restore an override made with the same OS preference.
            if (choice === (reduced ? 'play' : 'pause')) return !reduced;
        } catch { /* Storage may be unavailable in private windows. */ }
    }
    return reduced;
}

export default function AnimatedMantaRay({
    className = '',
    style,
    ariaLabel = 'Método Arraia',
    interactive = true,
    showFlow = true,
    respectReducedMotion = true,
    showMotionControl = false,
}) {
    const uid = useId().replace(/:/g, '');
    const containerRef = useRef(null);
    const rectRef = useRef(null);
    const pathRef = useRef(null);
    const driftRef = useRef(null);
    const leftWakeRef = useRef(null);
    const rightWakeRef = useRef(null);
    const leftWakeGradRef = useRef(null);
    const rightWakeGradRef = useRef(null);
    const shadowRef = useRef(null);
    const gradRef = useRef(null);
    const moteRefs = useRef([]);

    const hoverTargetRef = useRef({ x: 0, y: 0, active: false });
    const hoverCurrentRef = useRef({ x: 0, y: 0, speedBoost: 0 });
    const simTimeRef = useRef(0);
    const impulseRef = useRef({ elapsed: IMPULSE_DURATION, start: 0, offset: 0 });

    const restPath = useMemo(() => buildMantaPath(0, 0, 0, 0, true), []);
    const media = useMemo(() => respectReducedMotion && typeof window !== 'undefined'
        ? window.matchMedia?.('(prefers-reduced-motion: reduce)')
        : null, [respectReducedMotion]);
    const [paused, setPaused] = useState(() => initialPause(media, showMotionControl));
    const motionLabel = paused ? 'Animar arraia' : 'Pausar animação da arraia';

    const toggleMotion = () => {
        const nextPaused = !paused;
        setPaused(nextPaused);
        try {
            if (nextPaused === Boolean(media?.matches)) sessionStorage.removeItem(MOTION_KEY);
            else sessionStorage.setItem(MOTION_KEY, nextPaused ? 'pause' : 'play');
        } catch { /* The control still works without session storage. */ }
    };

    useEffect(() => {
        const handleChange = (event) => {
            setPaused(event.matches);
            if (showMotionControl) {
                try { sessionStorage.removeItem(MOTION_KEY); } catch { /* Optional. */ }
            }
        };
        media?.addEventListener?.('change', handleChange);
        return () => media?.removeEventListener?.('change', handleChange);
    }, [media, showMotionControl]);

    useEffect(() => {
        if (typeof window === 'undefined') return undefined;

        let isTabVisible = typeof document === 'undefined' || !document.hidden;
        let isInViewport = true;
        let rafId = null;
        let simTime = simTimeRef.current;
        let lastTimestamp = null;

        const setBodyPath = (d) => {
            if (pathRef.current) pathRef.current.setAttribute('d', d);
        };

        const applyRestPose = () => {
            setBodyPath(restPath);
            if (leftWakeRef.current) leftWakeRef.current.setAttribute('d', '');
            if (rightWakeRef.current) rightWakeRef.current.setAttribute('d', '');
            if (gradRef.current) {
                gradRef.current.setAttribute('y1', '12%');
                gradRef.current.setAttribute('x2', '84%');
            }
            if (shadowRef.current) {
                shadowRef.current.setAttribute('transform', 'translate(268 292) rotate(-31)');
                shadowRef.current.setAttribute('opacity', '0.32');
            }
            if (driftRef.current) driftRef.current.setAttribute('transform', 'translate(0 0)');
            for (let i = 0; i < FLOW_MOTES.length; i++) {
                const el = moteRefs.current[i];
                if (!el) continue;
                el.setAttribute('opacity', '0');
            }
        };

        if (paused) {
            if (media?.matches) applyRestPose();
            return undefined;
        }

        const canAnimate = () => isTabVisible && isInViewport;

        const stopLoop = () => {
            if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
                window.cancelAnimationFrame(rafId);
            }
            rafId = null;
        };

        const step = (timestamp) => {
            rafId = null;
            if (!canAnimate()) return;

            if (lastTimestamp === null) {
                lastTimestamp = timestamp;
            }
            const rawDt = (timestamp - lastTimestamp) / 1000;
            lastTimestamp = timestamp;
            const dt = Math.min(0.05, Math.max(0, rawDt));

            const ht = hoverTargetRef.current;
            const hc = hoverCurrentRef.current;
            // Hydraulic water damping so pointer tilt and hover glide settle silkily
            const damp = 1 - Math.exp(-5.2 * dt);
            const boostDamp = 1 - Math.exp(-3.6 * dt);
            hc.x += (ht.x - hc.x) * damp;
            hc.y += (ht.y - hc.y) * damp;
            const targetBoost = ht.active ? 0.20 : 0;
            hc.speedBoost += (targetBoost - hc.speedBoost) * boostDamp;

            simTime += dt * (1 + hc.speedBoost);
            simTimeRef.current = simTime;
            const phase = simTime * SWIM_OMEGA;
            const rollPhase = phase * ROLL_RATIO;

            setBodyPath(buildMantaPath(phase, rollPhase, hc.x, hc.y, false));

            const impulse = impulseRef.current;
            if (impulse.elapsed < IMPULSE_DURATION) {
                impulse.elapsed = Math.min(IMPULSE_DURATION, impulse.elapsed + dt);
                const progress = impulse.elapsed / IMPULSE_DURATION;
                const envelope = Math.sin(Math.PI * progress);
                // Blend out the previous displacement so repeated taps cannot accumulate.
                const carry = progress < 0.5 ? 1 - envelope * envelope : 0;
                impulse.offset = impulse.start * carry + 36 * Math.sin(progress * Math.PI * 2) * envelope;
            }
            if (driftRef.current) {
                const glide = getMantaGlide(phase);
                const x = glide.x + impulse.offset;
                const y = glide.y - impulse.offset / 3;
                driftRef.current.setAttribute('transform',
                    `translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(${glide.bank.toFixed(2)} ${MANTA_BASIS.centerX} ${MANTA_BASIS.centerY})`);
            }

            const updateWake = (tipIndex, pathEl, gradEl) => {
                if (!pathEl) return;
                const wake = buildWakeData(tipIndex, phase, rollPhase, hc.x, hc.y);
                pathEl.setAttribute('d', wake.d);
                if (gradEl) {
                    gradEl.setAttribute('x1', wake.xStart.toFixed(1));
                    gradEl.setAttribute('y1', wake.yStart.toFixed(1));
                    gradEl.setAttribute('x2', wake.xEnd.toFixed(1));
                    gradEl.setAttribute('y2', wake.yEnd.toFixed(1));
                }
            };

            if (showFlow) {
                updateWake(LEFT_TIP_INDEX, leftWakeRef.current, leftWakeGradRef.current);
                updateWake(RIGHT_TIP_INDEX, rightWakeRef.current, rightWakeGradRef.current);
            }

            if (gradRef.current) {
                const sheenShift = Math.sin(phase) * 8;
                gradRef.current.setAttribute('y1', `${12 + sheenShift}%`);
                gradRef.current.setAttribute('x2', `${84 + sheenShift * 0.6}%`);
            }

            if (shadowRef.current) {
                const liftFactor = Math.sin(phase - 0.35);
                const sx = 1 - 0.08 * liftFactor;
                const sy = 1 - 0.06 * liftFactor;
                const opacity = (0.34 - 0.08 * liftFactor).toFixed(3);
                shadowRef.current.setAttribute(
                    'transform',
                    `translate(268 292) rotate(-31) scale(${sx.toFixed(3)} ${sy.toFixed(3)})`
                );
                shadowRef.current.setAttribute('opacity', opacity);
            }

            if (showFlow) {
                const span = 440;
                for (let i = 0; i < FLOW_MOTES.length; i++) {
                    const el = moteRefs.current[i];
                    if (!el) continue;
                    const m = FLOW_MOTES[i];
                    const my = ((m.startY - simTime * m.speed) % span + span) % span;
                    const mx = m.startX + Math.sin(simTime * 0.8 + m.phase * Math.PI * 2) * 3.5;
                    const edgeFade = Math.sin(((span - my) / span) * Math.PI);
                    el.setAttribute('transform', `translate(${mx.toFixed(1)} ${my.toFixed(1)})`);
                    el.setAttribute('opacity', (m.opacity * edgeFade).toFixed(3));
                }
            }

            if (canAnimate() && typeof window.requestAnimationFrame === 'function') {
                rafId = window.requestAnimationFrame(step);
            }
        };

        const syncLoopState = () => {
            if (canAnimate()) {
                if (rafId === null && typeof window.requestAnimationFrame === 'function') {
                    lastTimestamp = null;
                    rafId = window.requestAnimationFrame(step);
                }
            } else {
                stopLoop();
            }
        };

        const handleVisibilityChange = () => {
            isTabVisible = !document.hidden;
            syncLoopState();
        };

        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', handleVisibilityChange);
        }

        let intersectionObs = null;
        if (typeof IntersectionObserver === 'function' && containerRef.current) {
            intersectionObs = new IntersectionObserver((entries) => {
                if (entries.length > 0) {
                    isInViewport = entries[entries.length - 1].isIntersecting;
                    syncLoopState();
                }
            }, { threshold: 0.01 });
            intersectionObs.observe(containerRef.current);
        }

        let resizeObs = null;
        if (typeof ResizeObserver === 'function' && containerRef.current) {
            resizeObs = new ResizeObserver(() => {
                rectRef.current = null;
            });
            resizeObs.observe(containerRef.current);
        }

        syncLoopState();

        return () => {
            stopLoop();
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', handleVisibilityChange);
            }
            if (intersectionObs) intersectionObs.disconnect();
            if (resizeObs) resizeObs.disconnect();
        };
    }, [restPath, showFlow, media, paused]);

    const handlePointerEnter = (e) => {
        if (!interactive || paused) return;
        rectRef.current = e.currentTarget.getBoundingClientRect();
    };

    const handlePointerMove = (e) => {
        if (!interactive || paused) return;
        let rect = rectRef.current;
        if (!rect) {
            rect = e.currentTarget.getBoundingClientRect();
            rectRef.current = rect;
        }
        if (!rect.width || !rect.height) return;
        const nx = clamp(((e.clientX - rect.left) / rect.width) * 2 - 1, -1, 1);
        const ny = clamp(((e.clientY - rect.top) / rect.height) * 2 - 1, -1, 1);
        hoverTargetRef.current = { x: nx, y: ny, active: true };
    };

    const handlePointerLeave = () => {
        if (!interactive) return;
        rectRef.current = null;
        hoverTargetRef.current = { x: 0, y: 0, active: false };
    };

    const handleClick = () => {
        if (!interactive || paused) return;
        impulseRef.current.start = impulseRef.current.offset;
        impulseRef.current.elapsed = 0;
    };

    const bodyPathId = `manta-body-path-${uid}`;
    const bodyGradId = `manta-body-grad-${uid}`;
    const shadowGradId = `manta-shadow-grad-${uid}`;
    const leftWakeGradId = `manta-lwake-grad-${uid}`;
    const rightWakeGradId = `manta-rwake-grad-${uid}`;

    return (<>
        <div
            ref={containerRef}
            className={`relative select-none flex items-center justify-center ${className}`}
            style={style}
            role="img"
            aria-label={ariaLabel}
            onPointerEnter={handlePointerEnter}
            onPointerMove={handlePointerMove}
            onPointerLeave={handlePointerLeave}
            onPointerCancel={handlePointerLeave}
            onClick={handleClick}
        >
            {/* Static radial underwater glow composited once on GPU (avoids per-frame CSS blur thrashing) */}
            <div
                aria-hidden="true"
                className="pointer-events-none absolute -inset-12"
                style={{
                    background: 'radial-gradient(closest-side at 50% 50%, rgba(99, 102, 241, 0.22) 0%, rgba(56, 189, 248, 0.08) 46%, rgba(15, 23, 42, 0) 100%)',
                }}
            />

            <svg
                viewBox={MANTA_VIEWBOX}
                className="manta-swim relative w-full h-auto overflow-visible block"
                aria-hidden="true"
            >
                <defs>
                    <path
                        ref={pathRef}
                        id={bodyPathId}
                        data-manta-body="true"
                        d={restPath}
                    />
                    <linearGradient
                        id={bodyGradId}
                        ref={gradRef}
                        x1="12%"
                        y1="12%"
                        x2="84%"
                        y2="88%"
                    >
                        <stop offset="0%" stopColor="#f8faff" />
                        <stop offset="48%" stopColor="#e0e7ff" />
                        <stop offset="100%" stopColor="#b9c7ff" />
                    </linearGradient>

                    <radialGradient id={shadowGradId} cx="50%" cy="50%" r="50%">
                        <stop offset="0%" stopColor="#6366f1" stopOpacity="0.45" />
                        <stop offset="55%" stopColor="#38bdf8" stopOpacity="0.16" />
                        <stop offset="100%" stopColor="#0f172a" stopOpacity="0" />
                    </radialGradient>

                    <linearGradient id={leftWakeGradId} ref={leftWakeGradRef} gradientUnits="userSpaceOnUse">
                        <stop offset="0%" stopColor="#c7d2fe" stopOpacity="0.55" />
                        <stop offset="48%" stopColor="#38bdf8" stopOpacity="0.30" />
                        <stop offset="100%" stopColor="#38bdf8" stopOpacity="0" />
                    </linearGradient>

                    <linearGradient id={rightWakeGradId} ref={rightWakeGradRef} gradientUnits="userSpaceOnUse">
                        <stop offset="0%" stopColor="#c7d2fe" stopOpacity="0.45" />
                        <stop offset="48%" stopColor="#38bdf8" stopOpacity="0.24" />
                        <stop offset="100%" stopColor="#38bdf8" stopOpacity="0" />
                    </linearGradient>
                </defs>

                <g ref={shadowRef} transform="translate(268 292) rotate(-31)" opacity="0.32">
                    <ellipse cx="0" cy="0" rx="150" ry="58" fill={`url(#${shadowGradId})`} />
                </g>

                {showFlow && (
                    <g aria-hidden="true">
                        {FLOW_MOTES.map((m, idx) => (
                            <g key={`mote-${idx}`}
                                    ref={(el) => { moteRefs.current[idx] = el; }}
                                    data-manta-bubble="true"
                                    opacity="0"
                                >
                                <circle
                                    cx="0"
                                    cy="0"
                                    r={m.r}
                                    fill="#cffafe"
                                    fillOpacity="0.16"
                                    stroke="#e0f7ff"
                                    strokeOpacity="0.86"
                                    strokeWidth="0.8"
                                />
                                <circle
                                    cx={-m.r * 0.35}
                                    cy={-m.r * 0.35}
                                    r={m.r * 0.19}
                                    fill="#ffffff"
                                    opacity="0.72"
                                />
                            </g>
                        ))}
                    </g>
                )}

                <g ref={driftRef} data-manta-drift="true" transform="translate(0 0)">
                {showFlow && (
                    <g fill="none" strokeLinecap="round" aria-hidden="true">
                        <path
                            ref={leftWakeRef}
                            d=""
                            stroke={`url(#${leftWakeGradId})`}
                            strokeWidth="2.4"
                        />
                        <path
                            ref={rightWakeRef}
                            d=""
                            stroke={`url(#${rightWakeGradId})`}
                            strokeWidth="2"
                        />
                    </g>
                )}

                <use
                    href={`#${bodyPathId}`}
                    fill="none"
                    stroke="rgba(99, 102, 241, 0.14)"
                    strokeWidth="10"
                    strokeLinejoin="bevel"
                    aria-hidden="true"
                />

                <use
                    href={`#${bodyPathId}`}
                    fill="none"
                    stroke="rgba(186, 230, 253, 0.24)"
                    strokeWidth="3.2"
                    strokeLinejoin="bevel"
                    aria-hidden="true"
                />

                <use
                    href={`#${bodyPathId}`}
                    fill={`url(#${bodyGradId})`}
                />
                </g>
            </svg>
        </div>
        {showMotionControl && (
            <button type="button" className="manta-motion-control"
                onClick={toggleMotion} aria-label={motionLabel} title={motionLabel}>
                {paused ? <Play size={15} aria-hidden="true" /> : <Pause size={15} aria-hidden="true" />}
                {paused && motionLabel}
            </button>
        )}
    </>);
}
