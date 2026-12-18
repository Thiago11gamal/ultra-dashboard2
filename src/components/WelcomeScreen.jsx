import React, { useState, useEffect, useRef, useCallback } from 'react';
// eslint-disable-next-line no-unused-vars
import { motion, AnimatePresence } from 'framer-motion';
import AnimatedMantaRay from './AnimatedMantaRay';
import './WelcomeScreen.css';

export default function WelcomeScreen({ onDismiss }) {
    const [isExiting, setIsExiting] = useState(false);
    const isExitingRef = useRef(false);
    const containerRef = useRef(null);
    const buttonRef = useRef(null);

    const handleNext = useCallback(() => {
        if (isExitingRef.current) return;
        isExitingRef.current = true;
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            onDismiss();
        } else {
            setIsExiting(true);
        }
    }, [onDismiss]);

    useEffect(() => {
        const previousFocus = document.activeElement;
        buttonRef.current?.focus({ preventScroll: true });

        const handleKeyDown = (event) => {
            if (event.key === 'Enter') {
                // Let the playback control handle its own Enter key.
                if (event.target.closest?.('.manta-motion-control')) return;
                event.preventDefault();
                if (!event.repeat) handleNext();
            }
            if (event.key !== 'Tab') return;
            const buttons = containerRef.current?.querySelectorAll('button');
            if (!buttons?.length) return;
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.removeEventListener('keydown', handleKeyDown);
            previousFocus?.focus?.({ preventScroll: true });
        };
    }, [handleNext]);

    return (
        <AnimatePresence onExitComplete={onDismiss}>
            {!isExiting && (
                <motion.div
                    key="welcome"
                    ref={containerRef}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.22, ease: 'easeIn' }}
                    className="welcome-screen manta-scene fixed inset-0 z-[100000] flex overflow-y-auto overflow-x-hidden"
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="welcome-title"
                    aria-describedby="welcome-description"
                >
                    <div className="welcome-content flex flex-col items-center text-center m-auto">
                        <AnimatedMantaRay ariaLabel="Manta Logo" className="welcome-manta" showMotionControl />
                        <div className="welcome-heading">
                            <h1
                                id="welcome-title"
                                className="text-4xl md:text-5xl font-black text-transparent bg-clip-text bg-gradient-to-r from-indigo-300 to-cyan-300 tracking-tight"
                            >
                                Bem-vindo
                            </h1>
                            <p id="welcome-description" className="text-indigo-100/80 text-sm md:text-base mt-3 font-medium">
                                O seu ecossistema inteligente de aprovação está pronto.
                            </p>
                        </div>
                        <div className="welcome-actions">
                            <button
                                ref={buttonRef}
                                type="button"
                                onClick={handleNext}
                                className="welcome-enter px-12 py-4 text-white rounded-full font-black tracking-widest uppercase border border-indigo-300/30 cursor-pointer"
                                aria-label="Entrar no Método Arraia"
                            >
                                Entrar
                            </button>
                            <p className="welcome-hint text-xs text-indigo-200/70 mt-5">
                                Pressione <kbd className="px-1.5 py-0.5 bg-indigo-400/15 rounded">Enter</kbd> para entrar
                            </p>
                        </div>
                    </div>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
