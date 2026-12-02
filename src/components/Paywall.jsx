import React, { useState, useRef, useEffect } from 'react';
import { Lock, Zap, CheckCircle2, AlertCircle } from 'lucide-react';
import { loadStripe } from '@stripe/stripe-js';
import { db } from '../services/firebase';
import { collection, addDoc, onSnapshot } from 'firebase/firestore';
import { logger } from '../utils/logger';

// BUG-22 FIX: Stripe initialization moved inside the component to avoid module-level DNS errors
let stripePromise = null;
const getStripe = () => {
    if (!import.meta.env.VITE_STRIPE_PUBLIC_KEY) {
        console.error("[Stripe] VITE_STRIPE_PUBLIC_KEY não configurada!");
        return null;
    }
    if (!stripePromise) {
        stripePromise = loadStripe(import.meta.env.VITE_STRIPE_PUBLIC_KEY);
    }
    return stripePromise;
};

const isValidStripeRedirectUrl = (rawUrl) => {
    try {
        const parsed = new URL(String(rawUrl || ''));
        return parsed.protocol === 'https:' && (
            parsed.hostname === 'checkout.stripe.com' ||
            parsed.hostname === 'billing.stripe.com' ||
            parsed.hostname.endsWith('.stripe.com')
        );
    } catch {
        return false;
    }
};

export default function Paywall({ user, onLogout }) {
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    // BUG-22 FIX: Armazenar unsubscribe para limpar listeners
    const unsubRef = useRef(null);
    const timeoutRef = useRef(null);
    const isMountedRef = useRef(true);

    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            if (unsubRef.current) {
                unsubRef.current();
                unsubRef.current = null;
            }
            if (timeoutRef.current) {
                clearTimeout(timeoutRef.current);
                timeoutRef.current = null;
            }
        };
    }, []);

    const handleSubscribe = async () => {
        if (!user || !user.uid || typeof user.uid !== 'string' || user.uid.length === 0) {
            setError("Faça login para assinar.");
            return;
        }
        setLoading(true);
        setError(null);
        // BUG-22 FIX: Limpar listener/timeout anteriores antes de criar novos
        if (unsubRef.current) {
            unsubRef.current();
            unsubRef.current = null;
        }
        if (timeoutRef.current) {
            clearTimeout(timeoutRef.current);
            timeoutRef.current = null;
        }
        try {
            logger.log("[Stripe] Criando sessão para:", user.uid);

            // Se estiver usando o Firebase Stripe Extension, criamos um documento de sessão:
            const checkoutRefs = collection(db, 'customers', user.uid, 'checkout_sessions');
            const docRef = await addDoc(checkoutRefs, {
                line_items: [
                    {
                        price: import.meta.env.VITE_STRIPE_PRICE_ID || 'price_1T9ewlFOUB7khZQdnFYtD0g2',
                        quantity: 1,
                    },
                ],
                success_url: window.location.origin,
                cancel_url: window.location.origin,
                mode: 'payment' // 👈 Garante o suporte ao Pagamento Único
            });

            if (!isMountedRef.current) return;

            logger.log("[Stripe] Documento criado com ID:", docRef.id);

            let isResolved = false;

            // Timer de segurança: Se a extensão não funcionar em 25s (tolerando Cold Start do Firebase), desarma a tela e cancela o listener.
            timeoutRef.current = setTimeout(() => {
                timeoutRef.current = null;
                if (!isResolved) {
                    isResolved = true;
                    if (unsubRef.current) {
                        unsubRef.current();
                        unsubRef.current = null;
                    }
                    logger.error("[Stripe] Timeout atingido. A extensão não respondeu em 25s.");
                    if (isMountedRef.current) {
                        setError("O servidor de pagamentos demorou para responder (possível Cold Start na região). Tente clicar novamente ou verifique os logs de 'createCheckoutSession' no Firebase Console.");
                        setLoading(false);
                    }
                }
            }, 25000);

            // Aguardar a extensão popular a sessão
            unsubRef.current = onSnapshot(docRef, async (snap) => {
                if (!isMountedRef.current || isResolved) return;
                const data = snap.data();
                if (!data) return;

                logger.log("[Stripe] Atualização do Firebase:", data);

                const { error, sessionId, url } = data;

                if (error) {
                    // C-12 FIX: Limpar listener em caso de erro
                    isResolved = true;
                    clearTimeout(timeoutRef.current);
                    timeoutRef.current = null;
                    if (unsubRef.current) { unsubRef.current(); unsubRef.current = null; }
                    if (isMountedRef.current) {
                        setError(`Erro da Stripe: ${error.message}`);
                        setLoading(false);
                    }
                    return; // ← Parar processamento
                }

                if (url) {
                    isResolved = true;
                    clearTimeout(timeoutRef.current);
                    timeoutRef.current = null;
                    if (unsubRef.current) { unsubRef.current(); unsubRef.current = null; } // ← Cleanup imediato
                    if (!isValidStripeRedirectUrl(url)) {
                        logger.error("[Stripe] URL de checkout inválida bloqueada:", url);
                        if (isMountedRef.current) {
                            setError('URL de redirecionamento de pagamento inválida.');
                            setLoading(false);
                        }
                        return;
                    }
                    logger.log("[Stripe] Redirecionando via URL...");
                    window.location.assign(url);
                } else if (sessionId) {
                    isResolved = true;
                    clearTimeout(timeoutRef.current);
                    timeoutRef.current = null;
                    if (unsubRef.current) { unsubRef.current(); unsubRef.current = null; } // ← Cleanup imediato
                    logger.log("[Stripe] Redirecionando via SessionId...");
                    const stripe = await getStripe();
                    if (!isMountedRef.current) return;
                    
                    // ✅ FIX: Verificar null
                    if (!stripe) {
                        setError('Stripe não configurado. Verifique VITE_STRIPE_PUBLIC_KEY.');
                        setLoading(false);
                        return;
                    }

                    if (typeof stripe.redirectToCheckout !== 'function') {
                        setError('A sessão de pagamento não retornou URL de checkout compatível com Stripe.js v8.');
                        setLoading(false);
                        return;
                    }

                    try {
                        const redirectResult = await stripe.redirectToCheckout({ sessionId });
                        if (redirectResult?.error && isMountedRef.current) {
                            setError(redirectResult.error.message || 'Falha ao redirecionar para o checkout Stripe.');
                            setLoading(false);
                        }
                    } catch (redirectErr) {
                        if (isMountedRef.current) {
                            setError(redirectErr?.message || 'Erro ao redirecionar para o checkout Stripe.');
                            setLoading(false);
                        }
                    }
                }
            });
        } catch (err) {
            logger.error("[Stripe] Erro Crítico:", err);
            if (isMountedRef.current) {
                setError(`Falha local: ${err.message || 'Erro de conexão com Firebase.'}`);
                setLoading(false);
            }
        }
    };

    return (
        <div className="min-h-screen bg-[#0a0f1e] flex flex-col items-center justify-center p-4 relative overflow-hidden font-sans text-slate-200 z-[9999]">
            {/* Background Glow */}
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[800px] h-[800px] bg-indigo-500/10 rounded-full blur-[120px] pointer-events-none" />

            <div className="relative z-10 max-w-lg w-full">
                <div className="bg-slate-900/80 backdrop-blur-xl border border-indigo-500/30 rounded-3xl p-8 sm:p-12 shadow-[0_0_60px_-15px_rgba(99,102,241,0.3)] text-center">

                    <div className="w-20 h-20 bg-indigo-500/10 border border-indigo-500/30 rounded-2xl flex items-center justify-center mx-auto mb-6 shadow-inner">
                        <Lock className="w-10 h-10 text-indigo-400" />
                    </div>

                    <h1 className="text-3xl sm:text-4xl font-black text-white mb-4 tracking-tight">
                        Acesso Ultra <span className="text-transparent bg-clip-text bg-gradient-to-r from-indigo-400 to-purple-400">Premium</span>
                    </h1>

                    <p className="text-slate-400 text-sm sm:text-base mb-8 leading-relaxed">
                        O seu período gratuito terminou ou o passe anterior venceu. Adquira o seu acesso vitalício completo e turbine a sua aprovação agora mesmo.
                    </p>

                    <div className="space-y-4 mb-8 text-left bg-slate-950/50 rounded-2xl p-5 border border-slate-800">
                        <div className="flex items-center gap-3">
                            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                            <span className="text-sm font-medium text-slate-300">Inteligência Artificial (Motor Bayesiano)</span>
                        </div>
                        <div className="flex items-center gap-3">
                            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                            <span className="text-sm font-medium text-slate-300">Simulação Monte Carlo com Previsão</span>
                        </div>
                        <div className="flex items-center gap-3">
                            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                            <span className="text-sm font-medium text-slate-300">Sincronização na Nuvem em Tempo Real</span>
                        </div>
                        <div className="flex items-center gap-3">
                            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                            <span className="text-sm font-medium text-slate-300">Relatórios Ilimitados (Vazamentos & Curva)</span>
                        </div>
                    </div>

                    {error && (
                        <div className="mb-6 p-4 bg-red-500/10 border border-red-500/20 rounded-xl flex items-start gap-3 text-left">
                            <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
                            <p className="text-sm text-red-300">{error}</p>
                        </div>
                    )}

                    <button
                        onClick={handleSubscribe}
                        disabled={loading}
                        className="w-full bg-gradient-to-r from-indigo-500 to-purple-600 hover:from-indigo-400 hover:to-purple-500 text-white font-bold text-lg py-4 rounded-xl shadow-lg shadow-indigo-500/25 transition-all outline-none flex items-center justify-center gap-2 group relative overflow-hidden"
                    >
                        {loading ? (
                            <span className="animate-spin w-6 h-6 border-2 border-white/30 border-t-white rounded-full"></span>
                        ) : (
                            <span className="flex items-center gap-2">
                                <Zap className="w-5 h-5 group-hover:scale-110 transition-transform" />
                                <span>Liberar Acesso Vitalício</span>
                            </span>
                        )}
                    </button>
                    {loading && <p className="mt-4 text-xs text-indigo-400 animate-pulse">Preparando ambiente seguro na nuvem...</p>}

                    <div className="mt-4">
                        <button onClick={onLogout} className="text-sm text-slate-400 hover:text-white transition-colors font-medium">
                            <span className="flex items-center gap-1"><Zap className="w-3 h-3 opacity-50" /> Sair da conta</span>
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

