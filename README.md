# Método Arraia

Painel de estudos para concursos. Registra simulados, acompanha a evolução por disciplina e projeta a distribuição de notas e a chance de atingir o corte da prova.

## Desenvolvimento local

Com Node.js 22, execute `npm ci` e `npm run dev`. Para trabalhar com dados locais, defina `VITE_LOCAL_MODE=true` em `.env.local`.

Use `npm run test:run` para rodar a suíte completa, `npm run test:math` para os testes do motor e `npm run build` para gerar a versão de produção em `dist/`.

## Configuração de Nuvem e Pagamentos

O projeto está configurado para conectar em produção aos serviços na nuvem:
- **Firebase**: Projeto `liquita-67764` (Firestore, Auth, Analytics)
- **Stripe**: Cobranças e assinaturas via extensão no Firestore e `@stripe/stripe-js`

Para rodar em modo produção/nuvem, certifique-se de que o arquivo `.env` contenha:
```env
VITE_LOCAL_MODE=false
```

## Geração de questões na Vercel

Configure as variáveis do servidor indicadas em `.env.example`. A cota de geração é compartilhada entre instâncias via Redis REST. A integração aceita `KV_REST_API_URL` e `KV_REST_API_TOKEN` ou `UPSTASH_REDIS_REST_URL` e `UPSTASH_REDIS_REST_TOKEN`. Se o contador estiver indisponível, a API retorna HTTP 503 antes de solicitar questões ao Gemini.

O painel usa o endpoint de IA da própria origem por padrão. Para hospedar essa API em outro domínio, inclua a origem do servidor em `connect-src` no `vercel.json`. Se usar domínio de autenticação Firebase personalizado, inclua-o em `frame-src`.
