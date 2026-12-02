import React, { useState } from 'react';
import { sendEmailVerification } from 'firebase/auth';

export default function AdminEmailVerification({ user, onLogout, onVerified }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function verify(sendLink) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await user.reload();
      if (user.emailVerified === true) {
        await user.getIdToken(true);
        onVerified();
      } else if (sendLink) {
        await sendEmailVerification(user);
        setMessage('Enviamos o link. Confira sua caixa de entrada e a pasta de spam.');
      } else {
        setMessage('O e-mail ainda não foi confirmado. Abra o link enviado e tente novamente.');
      }
    } catch (error) {
      setMessage(error?.code === 'auth/too-many-requests'
        ? 'Muitas tentativas. Aguarde alguns minutos e tente novamente.'
        : 'Não foi possível concluir a verificação. Confira sua conexão e tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-6 text-slate-100">
      <section className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-6 space-y-5">
        <h1 className="text-2xl font-bold">Confirme seu e-mail</h1>
        <p>Peça um link de verificação para <strong>{user.email}</strong>. Abra o link e volte aqui para acessar o painel.</p>
        <button className="block w-full rounded-lg bg-indigo-600 p-3" disabled={busy} onClick={() => verify(true)}>Enviar e-mail de verificação</button>
        <button className="block w-full rounded-lg border border-indigo-400 p-3" disabled={busy} onClick={() => verify(false)}>Já confirmei meu e-mail</button>
        <p role="status" aria-live="polite">{message}</p>
        <button className="underline" disabled={busy} onClick={onLogout}>Sair da conta</button>
      </section>
    </main>
  );
}
