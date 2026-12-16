// CIT-405: CLI `npm run email-teste` (envio avulso pelo transporte SMTP do worker), com transporte e saídas
// injetados. Só dados fictícios.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enviarTeste } from '../src/cli/email-teste.js';

const TAG = { tag: '@CIT-405' };
const config = { emailRemetente: 'CITMail <nao-responda@exemplo.test>' };

function saidas() {
  const dados = { saida: '', erro: '' };
  return {
    dados,
    saida: { write: (t) => { dados.saida += t; } },
    erro: { write: (t) => { dados.erro += t; } },
  };
}

test('CIT-405 CLI email-teste: envia uma mensagem fixa e informa só a contagem de aceitos', TAG, async () => {
  const enviadas = [];
  const transporte = { ligado: true, enviar: async (m) => { enviadas.push(m); return { accepted: ['x'] }; } };
  const s = saidas();
  const codigo = await enviarTeste({ transporte, config, destinatario: 'alguem@exemplo.test', saida: s.saida, erro: s.erro });
  assert.equal(codigo, 0);
  assert.equal(enviadas.length, 1);
  assert.equal(enviadas[0].to, 'alguem@exemplo.test');
  assert.equal(enviadas[0].from, config.emailRemetente);
  assert.equal(s.dados.saida, 'enviado: aceito por 1 destinatário(s)\n');
  assert.ok(!s.dados.saida.includes('alguem@exemplo.test'));
});

test('CIT-405 CLI email-teste: destinatário ausente ou inválido mostra o uso e não envia', TAG, async () => {
  let chamadas = 0;
  const transporte = { ligado: true, enviar: async () => { chamadas += 1; return {}; } };
  for (const destinatario of [undefined, '', 'sem-arroba', 'a@b.test, c@d.test', 'a b@c.test']) {
    const s = saidas();
    assert.equal(await enviarTeste({ transporte, config, destinatario, saida: s.saida, erro: s.erro }), 1, String(destinatario));
    assert.match(s.dados.saida, /^uso: npm run email-teste/);
  }
  assert.equal(chamadas, 0);
});

test('CIT-405 CLI email-teste: transporte desligado sai com 1 sem enviar', TAG, async () => {
  const s = saidas();
  const transporte = { ligado: false, enviar: async () => { throw new Error('nunca'); } };
  assert.equal(await enviarTeste({ transporte, config, destinatario: 'a@b.test', saida: s.saida, erro: s.erro }), 1);
  assert.match(s.dados.erro, /EMAIL_TRANSPORTE=smtp/);
});

test('CIT-405 CLI email-teste: falha do SMTP sai com 1 e imprime só o code e o status, nunca a mensagem do erro', TAG, async () => {
  const falha = Object.assign(new Error('535 senha SEGREDO-FICTICIO recusada por smtp.exemplo.test'), { code: 'EAUTH', responseCode: 535 });
  const transporte = { ligado: true, enviar: async () => { throw falha; } };
  const s = saidas();
  assert.equal(await enviarTeste({ transporte, config, destinatario: 'a@b.test', saida: s.saida, erro: s.erro }), 1);
  assert.equal(s.dados.erro, 'falha no envio: EAUTH (SMTP 535)\n');
  assert.ok(!s.dados.erro.includes('SEGREDO-FICTICIO') && !s.dados.erro.includes('smtp.exemplo.test'));
});
