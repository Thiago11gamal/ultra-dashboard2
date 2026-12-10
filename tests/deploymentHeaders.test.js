// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('autoriza cada script de inicialização pelo conteúdo exato no HTML', () => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const headers = config.headers.find(rule => rule.source === '/(.*)').headers;
  const policy = headers.find(header => header.key === 'Content-Security-Policy').value;
  const scripts = policy.split(';').map(part => part.trim()).find(part => part.startsWith('script-src ')).split(/\s+/);
  expect(scripts).toContain("'self'");
  expect(scripts).not.toContain("'unsafe-inline'");
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
  for (const [, attributes, source] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/.test(attributes) || !source.trim()) continue;
    const hash = createHash('sha256').update(source).digest('base64');
    expect(scripts).toContain(`'sha256-${hash}'`);
  }
});
