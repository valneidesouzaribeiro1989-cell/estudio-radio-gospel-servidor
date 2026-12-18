// Teste local do servidor relay. Não transmite para canal nenhum:
// usa o destino "teste", que processa a mídia e joga fora.
// Rode com: node teste.js

'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORTA = 18080;
const BASE = `http://127.0.0.1:${PORTA}`;
const CODIGO = 'codigo-de-teste-123';
const CHAVE_SECRETA = 'CHAVE-SECRETA-TESTE-NAO-PODE-APARECER-NO-LOG';

let passaram = 0;
let falharam = 0;
function conferir(nome, condicao) {
  if (condicao) {
    passaram++;
    console.log(`OK   ${nome}`);
  } else {
    falharam++;
    console.log(`FALHOU ${nome}`);
  }
}
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// Gera um videozinho de teste (imagem + som) no formato que o navegador manda.
function gerarMidiaTeste() {
  const arquivo = path.join(os.tmpdir(), 'radio-gospel-teste.webm');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
    '-c:v', 'libvpx', '-b:v', '800k', '-c:a', 'libopus', '-shortest',
    arquivo,
  ]);
  return fs.readFileSync(arquivo);
}

// Abre uma conexão, manda o pedido de iniciar e devolve a primeira resposta.
function tentarIniciar(pedido) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORTA}/transmitir`);
    const timer = setTimeout(() => { try { ws.close(); } catch {} resolve(null); }, 5000);
    ws.onopen = () => ws.send(JSON.stringify({ tipo: 'iniciar', ...pedido }));
    ws.onmessage = (ev) => {
      clearTimeout(timer);
      resolve({ ws, resposta: JSON.parse(ev.data) });
    };
    ws.onerror = () => { clearTimeout(timer); resolve(null); };
  });
}

async function principal() {
  const saidaServidor = [];
  const servidor = spawn('node', ['server.js'], {
    cwd: __dirname,
    env: {
      ...process.env,
      PORT: String(PORTA),
      CODIGO_ACESSO: CODIGO,
      MAX_TRANSMISSOES: '2',
      PERMITIR_TESTE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  servidor.stdout.on('data', (d) => saidaServidor.push(d.toString()));
  servidor.stderr.on('data', (d) => saidaServidor.push(d.toString()));

  try {
    await esperar(800);

    // Página de estado e JSON de estado
    const pagina = await (await fetch(BASE + '/')).text();
    conferir('página de estado abre em português', pagina.includes('Servidor de teste ligado'));
    const estado = await (await fetch(BASE + '/estado')).json();
    conferir('estado mostra limite de 2 transmissões', estado.ok && estado.limiteTransmissoes === 2 && estado.transmissoesAtivas === 0);
    const paginaTeste = await (await fetch(BASE + '/teste')).text();
    conferir('página de teste abre', paginaTeste.includes('Teste de transmissão'));

    // Recusas
    let r = await tentarIniciar({ destino: 'teste', chave: CHAVE_SECRETA, codigo: 'errado' });
    conferir('recusa código de acesso errado', r && r.resposta.tipo === 'erro');
    if (r) r.ws.close();

    r = await tentarIniciar({ destino: 'site-qualquer', chave: CHAVE_SECRETA, codigo: CODIGO });
    conferir('recusa destino desconhecido', r && r.resposta.tipo === 'erro');
    if (r) r.ws.close();

    r = await tentarIniciar({ destino: 'youtube', chave: 'rtmp://outro-lugar/chave', codigo: CODIGO });
    conferir('recusa chave com endereço junto', r && r.resposta.tipo === 'erro');
    if (r) r.ws.close();

    r = await tentarIniciar({ destino: 'youtube', chave: 'curta', codigo: CODIGO });
    conferir('recusa chave curta demais', r && r.resposta.tipo === 'erro');
    if (r) r.ws.close();

    // Transmissão de teste completa (mídia de verdade, destino que joga fora)
    const midia = gerarMidiaTeste();
    r = await tentarIniciar({ destino: 'teste', chave: CHAVE_SECRETA, codigo: CODIGO, modo: 'camera' });
    conferir('aceita transmissão de teste válida', r && r.resposta.tipo === 'pronto');
    if (r && r.resposta.tipo === 'pronto') {
      const ws = r.ws;
      for (let i = 0; i < midia.length; i += 65536) {
        ws.send(midia.subarray(i, i + 65536));
        await esperar(60);
      }
      await esperar(700);
      const durante = await (await fetch(BASE + '/estado')).json();
      conferir('estado conta 1 transmissão ativa durante a live', durante.transmissoesAtivas === 1);
      ws.send(JSON.stringify({ tipo: 'parar' }));
      await esperar(600);
      const depois = await (await fetch(BASE + '/estado')).json();
      conferir('transmissão encerra e libera a vaga', depois.transmissoesAtivas === 0);
      ws.close();
    }

    // Limite de transmissões ao mesmo tempo
    const a = await tentarIniciar({ destino: 'teste', chave: CHAVE_SECRETA, codigo: CODIGO });
    const b = await tentarIniciar({ destino: 'teste', chave: CHAVE_SECRETA, codigo: CODIGO });
    const c = await tentarIniciar({ destino: 'teste', chave: CHAVE_SECRETA, codigo: CODIGO });
    conferir('duas transmissões entram (limite do teste)', a.resposta.tipo === 'pronto' && b.resposta.tipo === 'pronto');
    conferir('terceira transmissão é recusada pelo limite', c && c.resposta.tipo === 'erro');
    for (const x of [a, b, c]) if (x) x.ws.close();
    await esperar(500);

    // A chave nunca aparece no log do servidor
    const logCompleto = saidaServidor.join('');
    conferir('chave de transmissão NÃO aparece no log', !logCompleto.includes(CHAVE_SECRETA));
    conferir('log mostra transmissões sem expor chave', logCompleto.includes('Transmissão iniciada'));
  } finally {
    servidor.kill('SIGKILL');
  }

  console.log(`\nResultado: ${passaram} passaram, ${falharam} falharam.`);
  process.exit(falharam ? 1 : 0);
}

principal().catch((erro) => {
  console.error('Erro no teste:', erro);
  process.exit(1);
});
