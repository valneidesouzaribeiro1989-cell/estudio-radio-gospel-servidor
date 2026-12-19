// Estúdio Rádio Gospel — servidor relay de teste
// Recebe imagem/voz do aplicativo pelo navegador (WebSocket, mídia em pedaços)
// e repassa para o YouTube ou Facebook via RTMP usando o ffmpeg.
//
// Segurança:
// - A chave de transmissão do cliente chega na primeira mensagem da conexão,
//   fica só na memória durante a live e NUNCA é gravada em arquivo nem em log.
// - Só aceita os destinos conhecidos (YouTube e Facebook). Nada de endereço livre.
// - Proteção simples por código de acesso (variável CODIGO_ACESSO).
// - Limite de transmissões ao mesmo tempo (variável MAX_TRANSMISSOES).
//
// Sem nenhuma biblioteca externa: só Node.js + ffmpeg instalados na máquina.

'use strict';

const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

// No Render, a porta vem na variável PORT. No computador, sem PORT, usa 8080.
const PORTA = Number(process.env.PORT || 8080);
const MAX_TRANSMISSOES = Math.max(1, Number(process.env.MAX_TRANSMISSOES || 2));
const PERMITIR_TESTE = process.env.PERMITIR_TESTE === '1';
const TEMPO_SEM_DADOS_MS = 30_000; // encerra se ficar 30s sem receber mídia
// Confirmação de verdade: o aplicativo só pode dizer AO VIVO depois que o
// servidor confirmar que os dados já estão saindo para o destino (YouTube/
// Facebook aceitaram a ligação e estão recebendo). Antes, o servidor mandava
// "pronto" assim que ligava o ffmpeg — antes de qualquer confirmação — e o
// aplicativo já mostrava AO VIVO mesmo com o YouTube sem receber nada
// ("Conecte seu codificador para começar" no YouTube Studio).
const TEMPO_CONFIRMACAO_MS = 35_000; // sem confirmação em 35s: erro claro
const TEMPO_SEM_SAIDA_MS = 25_000; // confirmado, mas saída parada 25s: caiu
const BYTES_CONFIRMACAO = 200_000; // ~0,8s de live a 1928k já saindo
const DURACAO_MAXIMA_MS = Number(process.env.DURACAO_MAXIMA_HORAS || 4) * 3600_000;
const TAMANHO_MAX_MENSAGEM = 8 * 1024 * 1024; // 8 MB por pedaço de mídia

// Código de acesso: o ideal é definir CODIGO_ACESSO no servidor.
// Se não definir, gera um código novo a cada vez que o servidor liga
// e mostra uma única vez no terminal (não fica gravado em arquivo).
let CODIGO_ACESSO = process.env.CODIGO_ACESSO || '';
let codigoGerado = false;
if (!CODIGO_ACESSO) {
  CODIGO_ACESSO = crypto.randomBytes(6).toString('hex');
  codigoGerado = true;
}

// Destinos permitidos. O endereço é fixo aqui; o cliente só manda a chave.
const DESTINOS = {
  youtube: 'rtmp://a.rtmp.youtube.com/live2/',
  facebook: 'rtmps://live-api-s.facebook.com:443/rtmp/',
};

const NOMES_DESTINOS = { youtube: 'YouTube', facebook: 'Facebook', teste: 'teste 1', teste2: 'teste 2' };

// Chave válida: letras, números e poucos sinais. Sem barra, espaço ou "?",
// para ninguém conseguir montar outro endereço disfarçado de chave.
const CHAVE_VALIDA = /^[A-Za-z0-9._\-~]{8,300}$/;

// Nunca deixar um erro solto derrubar o servidor inteiro (foi o que deixou
// o Render respondendo 502): registra e continua de pé.
process.on('uncaughtException', (erro) => log(`Erro inesperado (servidor continua de pé): ${erro.message}`));
process.on('unhandledRejection', (erro) => log(`Promessa rejeitada (servidor continua de pé): ${erro && erro.message}`));

const inicioServidor = Date.now();
const transmissoes = new Set(); // conexões ao vivo agora (sem guardar chave)

// ---------- utilidades ----------

function log(mensagem) {
  console.log(`[${new Date().toISOString()}] ${mensagem}`);
}

// Tira a chave de qualquer texto antes de mostrar no log
// (o ffmpeg costuma imprimir o endereço completo, com a chave junto).
function esconderChave(texto, chave) {
  if (!chave) return texto;
  return String(texto).split(chave).join('[chave escondida]');
}

function compararSeguro(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ---------- WebSocket (feito à mão, sem biblioteca) ----------

function aceitarWebSocket(req, socket) {
  const chaveWs = req.headers['sec-websocket-key'];
  if (!chaveWs) return false;
  const aceito = crypto
    .createHash('sha1')
    .update(chaveWs + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${aceito}\r\n\r\n`
  );
  return true;
}

function enviarTexto(socket, texto) {
  if (socket.destroyed) return;
  const dados = Buffer.from(texto, 'utf8');
  let cabecalho;
  if (dados.length < 126) {
    cabecalho = Buffer.from([0x81, dados.length]);
  } else if (dados.length < 65536) {
    cabecalho = Buffer.alloc(4);
    cabecalho[0] = 0x81;
    cabecalho[1] = 126;
    cabecalho.writeUInt16BE(dados.length, 2);
  } else {
    cabecalho = Buffer.alloc(10);
    cabecalho[0] = 0x81;
    cabecalho[1] = 127;
    cabecalho.writeBigUInt64BE(BigInt(dados.length), 2);
  }
  socket.write(Buffer.concat([cabecalho, dados]));
}

function enviarJson(socket, objeto) {
  enviarTexto(socket, JSON.stringify(objeto));
}

function enviarControle(socket, opcode, dados = Buffer.alloc(0)) {
  if (socket.destroyed) return;
  const cabecalho = Buffer.from([0x80 | opcode, dados.length]);
  socket.write(Buffer.concat([cabecalho, dados]));
}

// Lê os quadros do WebSocket e entrega mensagens completas (texto ou binário).
class LeitorWebSocket {
  constructor(socket, aoMensagem, aoFechar) {
    this.socket = socket;
    this.aoMensagem = aoMensagem;
    this.aoFechar = aoFechar;
    this.buffer = Buffer.alloc(0);
    this.fragmentos = [];
    this.tipoFragmento = null;
    this.tamanhoFragmentos = 0;
    this.fechado = false;
    socket.on('data', (pedaco) => this.receber(pedaco));
    socket.on('close', () => this.fechar());
    socket.on('error', () => this.fechar());
  }

  fechar() {
    if (this.fechado) return;
    this.fechado = true;
    this.aoFechar();
  }

  receber(pedaco) {
    this.buffer = Buffer.concat([this.buffer, pedaco]);
    for (;;) {
      const quadro = this.lerQuadro();
      if (!quadro) return;
      if (quadro === 'erro') {
        enviarControle(this.socket, 0x8);
        this.socket.destroy();
        this.fechar();
        return;
      }
      const { fin, opcode, dados } = quadro;
      if (opcode === 0x8) {
        // fechar
        enviarControle(this.socket, 0x8);
        this.socket.end();
        this.fechar();
        return;
      }
      if (opcode === 0x9) {
        enviarControle(this.socket, 0xa, dados); // ping -> pong
        continue;
      }
      if (opcode === 0xa) continue; // pong
      if (opcode === 0x1 || opcode === 0x2) {
        this.tipoFragmento = opcode;
        this.fragmentos = [dados];
        this.tamanhoFragmentos = dados.length;
      } else if (opcode === 0x0 && this.tipoFragmento !== null) {
        this.fragmentos.push(dados);
        this.tamanhoFragmentos += dados.length;
      } else {
        continue;
      }
      if (this.tamanhoFragmentos > TAMANHO_MAX_MENSAGEM) {
        enviarJson(this.socket, { tipo: 'erro', mensagem: 'Pedaço de mídia grande demais.' });
        this.socket.destroy();
        this.fechar();
        return;
      }
      if (fin) {
        const completo = Buffer.concat(this.fragmentos);
        const tipo = this.tipoFragmento;
        this.fragmentos = [];
        this.tipoFragmento = null;
        this.tamanhoFragmentos = 0;
        this.aoMensagem(tipo === 0x1 ? 'texto' : 'binario', completo);
      }
    }
  }

  lerQuadro() {
    const b = this.buffer;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const mascarado = (b[1] & 0x80) !== 0;
    let tamanho = b[1] & 0x7f;
    let pos = 2;
    if (tamanho === 126) {
      if (b.length < pos + 2) return null;
      tamanho = b.readUInt16BE(pos);
      pos += 2;
    } else if (tamanho === 127) {
      if (b.length < pos + 8) return null;
      const grande = b.readBigUInt64BE(pos);
      if (grande > BigInt(TAMANHO_MAX_MENSAGEM)) return 'erro';
      tamanho = Number(grande);
      pos += 8;
    }
    let mascara = null;
    if (mascarado) {
      if (b.length < pos + 4) return null;
      mascara = b.subarray(pos, pos + 4);
      pos += 4;
    }
    if (b.length < pos + tamanho) return null;
    let dados = b.subarray(pos, pos + tamanho);
    if (mascara) {
      dados = Buffer.from(dados);
      for (let i = 0; i < dados.length; i++) dados[i] ^= mascara[i % 4];
    }
    this.buffer = b.subarray(pos + tamanho);
    return { fin, opcode, dados };
  }
}

// ---------- transmissão (ffmpeg -> YouTube/Facebook) ----------

function enderecoDestino(destino, chave) {
  if (destino === 'teste' || destino === 'teste2') {
    // Destinos de teste local: gravam num arquivo para medir a saída.
    // Não vão para canal nenhum. Só existem com PERMITIR_TESTE=1.
    return `/tmp/estudio-radio-gospel-${destino}.flv`;
  }
  return DESTINOS[destino] + chave;
}

function argumentosFfmpeg(destinos, modo) {
  // "-progress pipe:1": o ffmpeg conta, na saída padrão, quantos quadros e
  // quantos bytes já saíram para o destino. É com isso que o servidor sabe
  // de verdade que o YouTube/Facebook aceitou e está recebendo — sem isso,
  // ninguém sabia e o aplicativo dizia AO VIVO no escuro.
  const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1',
    '-y', '-thread_queue_size', '512', '-i', 'pipe:0'];
  if (modo === 'radio') {
    // Só voz: coloca uma imagem parada atrás para o YouTube/Facebook aceitarem.
    // O "-re" faz a imagem andar no ritmo do relógio (30 quadros por segundo
    // de verdade). Sem ele, o ffmpeg gera a imagem correndo na frente da voz,
    // acumula atraso/memória e o YouTube recebe rajada e depois buraco.
    args.push('-re', '-f', 'lavfi', '-i', 'color=c=0x101828:s=1280x720:r=30');
    args.push('-map', '1:v', '-map', '0:a', '-shortest');
  } else {
    // Imagem + voz (câmera ou capa): dizer os mapas explicitamente.
    // Sem "-map", a saída dupla (tee, YouTube+Facebook ao mesmo tempo)
    // falha na hora com "Output file does not contain any stream" e a
    // live junta com imagem nunca chegava a lugar nenhum.
    // O "?" torna o mapa opcional: se faltar um dos dois, não quebra.
    args.push('-map', '0:v?', '-map', '0:a?');
  }
  // Leve de propósito: o plano grátis do Render tem pouca memória (512 MB).
  // ultrafast + 1 thread + teto de 720p evitam o servidor cair por falta de memória.
  //
  // Ritmo constante (CBR) de verdade, como o YouTube pede: 720p a 30 quadros,
  // quadro-chave a cada 2 segundos (-g 60, sem quadro-chave extra por cena) e
  // 1800k de vídeo o tempo todo. O "nal-hrd=cbr" é o ponto principal: imagem
  // parada (Modo Rádio) quase não gasta dados, e sem ele a transmissão saía
  // com só ~150k no total — o YouTube reclamava "não está recebendo vídeo
  // suficiente" e marcava a saúde como Ruim. Com ele, o ffmpeg completa o
  // ritmo com enchimento e o YouTube recebe os ~1928k constantes (1800 de
  // vídeo + 128 de voz) que ele recomenda para 720p.
  args.push(
    '-vf', "fps=30,scale='min(1280,iw)':-2,format=yuv420p",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
    '-r', '30', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-b:v', '1800k', '-minrate', '1800k', '-maxrate', '1800k', '-bufsize', '1800k',
    '-x264-params', 'nal-hrd=cbr:force-cfr=1',
    // Voz contínua mesmo se a internet oscilar: preenche buraco pequeno de
    // tempo em vez de deixar o som picotar/atrasar em relação à imagem.
    '-af', 'aresample=async=1:first_pts=0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-max_muxing_queue_size', '1024'
  );
  if (destinos.length === 1) {
    args.push('-f', 'flv', enderecoDestino(destinos[0].destino, destinos[0].chave));
  } else {
    // YouTube + Facebook ao mesmo tempo: a imagem/voz é preparada UMA vez só
    // (um ffmpeg, um encode) e o "tee" copia o mesmo fluxo para os dois
    // lugares. Assim não pesa o dobro no Render grátis. Se um destino
    // falhar, o "onfail=ignore" mantém o outro no ar.
    const saidas = destinos
      .map((d) => `[f=flv:onfail=ignore]${enderecoDestino(d.destino, d.chave)}`)
      .join('|');
    args.push('-f', 'tee', saidas);
  }
  return args;
}

function tratarConexao(socket) {
  const conexao = {
    socket,
    ffmpeg: null,
    chaves: [], // só na memória, apagadas ao encerrar
    destinos: [],
    destinosFalharam: new Set(),
    iniciada: false,
    encerrada: false,
    bytesRecebidos: 0,
    timerSemDados: null,
    timerDuracao: null,
    confirmado: false, // destino aceitou e está recebendo de verdade
    bytesSaida: 0, // bytes que o ffmpeg já mandou para o destino
    quadrosSaida: 0, // quadros já saindo (live junta não conta bytes)
    tempoSaidaUs: 0, // tempo de live já saindo, em microssegundos
    ultimaSaidaEm: 0, // última vez que a saída cresceu
    timerConfirmacao: null,
    timerSaida: null,
  };

  function encerrar(motivo) {
    if (conexao.encerrada) return;
    conexao.encerrada = true;
    clearTimeout(conexao.timerSemDados);
    clearTimeout(conexao.timerDuracao);
    clearTimeout(conexao.timerConfirmacao);
    clearInterval(conexao.timerSaida);
    transmissoes.delete(conexao);
    if (conexao.ffmpeg) {
      try { conexao.ffmpeg.stdin.end(); } catch {}
      const proc = conexao.ffmpeg;
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 3000).unref();
      conexao.ffmpeg = null;
    }
    conexao.chaves = [];
    if (motivo) log(`Transmissão encerrada (${motivo}). Ativas agora: ${transmissoes.size}.`);
  }

  function recusar(mensagem) {
    enviarJson(socket, { tipo: 'erro', mensagem });
    log(`Conexão recusada: ${mensagem}`);
    setTimeout(() => { try { socket.end(); } catch {} }, 100).unref();
    encerrar(null);
  }

  function renovarTimerSemDados() {
    clearTimeout(conexao.timerSemDados);
    conexao.timerSemDados = setTimeout(() => {
      enviarJson(socket, { tipo: 'erro', mensagem: 'A transmissão parou de mandar imagem/voz e foi encerrada.' });
      encerrar('sem dados');
      try { socket.end(); } catch {}
    }, TEMPO_SEM_DADOS_MS);
    conexao.timerSemDados.unref();
  }

  function iniciar(pedido) {
    // 1) código de acesso do cliente
    if (!compararSeguro(pedido.codigo, CODIGO_ACESSO)) {
      return recusar('Código de acesso errado. Confira o código e tente de novo.');
    }
    // 2) destinos e chaves: formato novo junta YouTube e Facebook
    //    ({ chaves: { youtube, facebook } }, só os preenchidos) e o formato
    //    antigo de um destino só ({ destino, chave }) continua valendo.
    let pedidos = [];
    if (pedido.chaves && typeof pedido.chaves === 'object') {
      for (const destino of Object.keys(pedido.chaves)) {
        const chave = String(pedido.chaves[destino] || '').trim();
        if (chave) pedidos.push({ destino: String(destino).toLowerCase(), chave });
      }
    } else if (pedido.destino || pedido.chave) {
      pedidos.push({
        destino: String(pedido.destino || '').toLowerCase(),
        chave: String(pedido.chave || '').trim(),
      });
    }
    if (!pedidos.length) {
      return recusar('Cole a chave de transmissão do YouTube, do Facebook, ou as duas, e tente de novo.');
    }
    for (const p of pedidos) {
      const destinoOk = p.destino in DESTINOS || ((p.destino === 'teste' || p.destino === 'teste2') && PERMITIR_TESTE);
      if (!destinoOk) {
        return recusar('Destino não aceito. Use YouTube ou Facebook.');
      }
      // chave com formato válido (só a chave, sem endereço junto)
      if (!CHAVE_VALIDA.test(p.chave)) {
        return recusar(`Chave de transmissão do ${NOMES_DESTINOS[p.destino]} inválida. Cole só a chave do canal, sem o endereço junto.`);
      }
    }
    // 3) limite de transmissões ao mesmo tempo
    if (transmissoes.size >= MAX_TRANSMISSOES) {
      return recusar('O servidor de teste está cheio agora. Tente de novo daqui a pouco.');
    }
    const modo = pedido.modo === 'radio' ? 'radio' : 'camera';

    conexao.chaves = pedidos.map((p) => p.chave);
    conexao.destinos = pedidos.map((p) => p.destino);
    conexao.iniciada = true;
    transmissoes.add(conexao);

    const ffmpeg = spawn('ffmpeg', argumentosFfmpeg(pedidos, modo), {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    conexao.ffmpeg = ffmpeg;

    const nomesVivos = () => conexao.destinos
      .filter((d) => !conexao.destinosFalharam.has(d))
      .map((d) => NOMES_DESTINOS[d]);
    const mensagemRecusa = () => {
      const nomes = conexao.destinos.map((d) => NOMES_DESTINOS[d]).join(' e ');
      return `O ${nomes} não aceitou a transmissão, então a live NÃO entrou no ar. ` +
        'Confira: a chave colada no aplicativo é da mesma live que está aberta lá? ' +
        'Se você criou uma live nova no YouTube Studio, copie a chave dessa live nova e cole de novo no aplicativo. ' +
        'Se a live antiga ainda estiver aberta com a mesma chave, encerre ela antes. Depois toque em Entrar no ar de novo.';
    };

    // Progresso do ffmpeg (quadros/bytes já saindo para o destino).
    // Só quando já saiu mídia de verdade é que o servidor confirma
    // "aovivo" para o aplicativo mostrar AO VIVO.
    let restoProgresso = '';
    ffmpeg.stdout.on('data', (pedaco) => {
      restoProgresso += pedaco.toString();
      const linhas = restoProgresso.split('\n');
      restoProgresso = linhas.pop();
      for (const linha of linhas) {
        const igual = linha.indexOf('=');
        if (igual < 0) continue;
        const campo = linha.slice(0, igual).trim();
        const valor = linha.slice(igual + 1).trim();
        if (campo === 'total_size') {
          const bytes = Number(valor);
          if (Number.isFinite(bytes) && bytes > conexao.bytesSaida) {
            conexao.bytesSaida = bytes;
            conexao.ultimaSaidaEm = Date.now();
          }
        }
        // Na live junta (tee) o ffmpeg não conta bytes (total_size
        // vem "N/A"): aí quem prova a saída são os quadros e o tempo
        // de live já escritos. Se todos os destinos recusarem, o
        // ffmpeg sai antes de escrever quadro nenhum.
        if (campo === 'frame') {
          const quadros = Number(valor);
          if (Number.isFinite(quadros) && quadros > conexao.quadrosSaida) {
            conexao.quadrosSaida = quadros;
            conexao.ultimaSaidaEm = Date.now();
          }
        }
        if (campo === 'out_time_ms') { // apesar do nome, vem em microssegundos
          const tempo = Number(valor);
          if (Number.isFinite(tempo) && tempo > conexao.tempoSaidaUs) {
            conexao.tempoSaidaUs = tempo;
          }
        }
        const saidaReal = conexao.bytesSaida >= BYTES_CONFIRMACAO ||
          (conexao.quadrosSaida >= 45 && conexao.tempoSaidaUs >= 1_500_000);
        if (campo === 'progress' && !conexao.confirmado && saidaReal &&
            nomesVivos().length > 0) {
          conexao.confirmado = true;
          clearTimeout(conexao.timerConfirmacao);
          const vivos = nomesVivos();
          enviarJson(socket, {
            tipo: 'aovivo',
            destinos: conexao.destinos.filter((d) => !conexao.destinosFalharam.has(d)),
            mensagem: `Confirmado: a live está chegando no ${vivos.join(' e ')}.`,
          });
          log(`Transmissão confirmada no ${vivos.join(' + ')} (${conexao.bytesSaida} bytes, ${conexao.quadrosSaida} quadros já saíram).`);
        }
      }
    });

    // Sem confirmação no prazo: o destino não aceitou (chave de outra
    // live, live antiga aberta, recusa do YouTube/Facebook...). Avisa
    // em português simples e encerra, em vez de deixar o aplicativo
    // dizendo AO VIVO sem nada chegar lá.
    conexao.timerConfirmacao = setTimeout(() => {
      if (conexao.encerrada || conexao.confirmado) return;
      enviarJson(socket, { tipo: 'erro', mensagem: mensagemRecusa() });
      log(`Sem confirmação do destino em ${TEMPO_CONFIRMACAO_MS / 1000}s; encerrando. Bytes recebidos: ${conexao.bytesRecebidos}, bytes saídos: ${conexao.bytesSaida}.`);
      encerrar('destino não confirmou');
      try { socket.end(); } catch {}
    }, TEMPO_CONFIRMACAO_MS);
    conexao.timerConfirmacao.unref();

    // Depois de confirmado, se a saída parar de crescer por muito
    // tempo, a live caiu no destino: avisa em vez de fingir que está
    // no ar. (A entrada continua chegando; quem parou foi a saída.)
    conexao.timerSaida = setInterval(() => {
      if (conexao.encerrada || !conexao.confirmado) return;
      if (Date.now() - conexao.ultimaSaidaEm > TEMPO_SEM_SAIDA_MS) {
        enviarJson(socket, {
          tipo: 'encerrada',
          mensagem: `A live caiu no ${nomesVivos().join(' e ')}: parou de chegar imagem/voz lá. Confira a internet e a chave, e toque em Entrar no ar de novo.`,
        });
        log('Saída parada depois de confirmada; encerrando.');
        encerrar('saída parada');
        try { socket.end(); } catch {}
      }
    }, 5000);
    conexao.timerSaida.unref();

    let restoErros = '';
    ffmpeg.stderr.on('data', (pedaco) => {
      let texto = pedaco.toString();
      for (const chave of conexao.chaves) texto = esconderChave(texto, chave);
      texto = texto.trim();
      if (!texto) return;
      log(`ffmpeg (${conexao.destinos.join('+')}): ${texto.slice(0, 300)}`);
      // Junta com o pedaço anterior: o endereço do destino pode vir
      // partido entre dois pedaços do ffmpeg.
      restoErros = (restoErros + '\n' + texto).slice(-4000);
      // Um destino caiu mas o outro continua (tee com onfail=ignore):
      // avisa o aplicativo qual falhou, em português simples, sem encerrar.
      // Só conta como falha linha de erro de verdade (Slave/failed/
      // Cannot open), não qualquer menção ao endereço.
      if (conexao.destinos.length > 1) {
        for (const destino of conexao.destinos) {
          const marca = destino === 'youtube' ? 'a.rtmp.youtube.com'
            : destino === 'facebook' ? 'live-api-s.facebook.com'
            : `estudio-radio-gospel-${destino}.flv`;
          const linhaDeErro = restoErros.split('\n').some((linha) =>
            linha.includes(marca) &&
            /(slave|failed|cannot open|connection refused|error opening)/i.test(linha));
          if (linhaDeErro && !conexao.destinosFalharam.has(destino)) {
            conexao.destinosFalharam.add(destino);
            const outros = conexao.destinos.filter((d) => d !== destino && !conexao.destinosFalharam.has(d));
            enviarJson(socket, {
              tipo: 'aviso',
              mensagem: outros.length
                ? `A live caiu no ${NOMES_DESTINOS[destino]}, mas continua no ${outros.map((d) => NOMES_DESTINOS[d]).join(' e ')}. Confira a chave do ${NOMES_DESTINOS[destino]} depois da live.`
                : `A live caiu no ${NOMES_DESTINOS[destino]}.`,
            });
          }
        }
      }
    });
    ffmpeg.on('error', (erro) => {
      enviarJson(socket, { tipo: 'erro', mensagem: 'O servidor não conseguiu iniciar a transmissão. O ffmpeg está instalado?' });
      log(`Erro ao iniciar ffmpeg: ${erro.message}`);
      encerrar('ffmpeg não iniciou');
      try { socket.end(); } catch {}
    });
    ffmpeg.on('close', (codigoSaida) => {
      if (!conexao.encerrada) {
        enviarJson(socket, {
          tipo: 'encerrada',
          mensagem: codigoSaida === 0
            ? 'Transmissão encerrada.'
            : conexao.confirmado
              ? `A live caiu no ${nomesVivos().join(' e ')}. Confira a internet e a chave, e toque em Entrar no ar de novo.`
              : mensagemRecusa(),
        });
        encerrar(`ffmpeg saiu com código ${codigoSaida}`);
        try { socket.end(); } catch {}
      }
    });
    ffmpeg.stdin.on('error', () => {}); // EPIPE tratado no close
    ffmpeg.stdin.on('drain', () => { try { socket.resume(); } catch {} });

    conexao.timerDuracao = setTimeout(() => {
      enviarJson(socket, { tipo: 'encerrada', mensagem: 'Tempo máximo da transmissão de teste atingido.' });
      encerrar('duração máxima');
      try { socket.end(); } catch {}
    }, DURACAO_MAXIMA_MS);
    conexao.timerDuracao.unref();

    renovarTimerSemDados();
    // "pronto" = pode começar a mandar mídia. NÃO é confirmação de
    // live: a confirmação vem depois, na mensagem "aovivo", quando
    // os dados já estiverem saindo para o destino de verdade.
    enviarJson(socket, { tipo: 'pronto', mensagem: 'Servidor pronto. Pode mandar a imagem e a voz. Aguardando o destino aceitar…' });
    log(`Transmissão iniciada para ${conexao.destinos.join(' + ')} (modo ${modo}). Ativas agora: ${transmissoes.size}.`);
  }

  new LeitorWebSocket(
    socket,
    (tipo, dados) => {
      if (conexao.encerrada) return;
      if (!conexao.iniciada) {
        if (tipo !== 'texto') return recusar('Primeiro mande os dados da transmissão (destino, chave e código).');
        let pedido;
        try {
          pedido = JSON.parse(dados.toString('utf8'));
        } catch {
          return recusar('Dados da transmissão ilegíveis.');
        }
        if (pedido.tipo !== 'iniciar') return recusar('Primeiro mande o pedido de iniciar a transmissão.');
        iniciar(pedido);
        return;
      }
      if (tipo === 'texto') {
        let comando = null;
        try { comando = JSON.parse(dados.toString('utf8')); } catch {}
        if (comando && comando.tipo === 'parar') {
          enviarJson(socket, { tipo: 'encerrada', mensagem: 'Transmissão encerrada.' });
          encerrar('pedido do cliente');
          try { socket.end(); } catch {}
        }
        return;
      }
      // mídia em pedaços -> ffmpeg
      conexao.bytesRecebidos += dados.length;
      renovarTimerSemDados();
      if (conexao.ffmpeg && !conexao.ffmpeg.stdin.destroyed) {
        const aceitou = conexao.ffmpeg.stdin.write(dados);
        if (!aceitou) socket.pause(); // espera o ffmpeg respirar
      }
    },
    () => encerrar('cliente desconectou')
  );
}

// ---------- páginas ----------

function paginaEstado() {
  const minutos = Math.floor((Date.now() - inicioServidor) / 60000);
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Estúdio Rádio Gospel — servidor de teste</title>
<style>
  body { font-family: system-ui, sans-serif; background:#0b1220; color:#f4f6fb; margin:0; padding:24px; }
  main { max-width:560px; margin:0 auto; }
  h1 { font-size:26px; }
  .cartao { background:#16213a; border-radius:16px; padding:18px; margin:14px 0; font-size:18px; line-height:1.5; }
  .grande { font-size:34px; font-weight:800; }
  .ok { color:#4ade80; font-weight:700; }
  a { color:#fbbf24; }
</style>
</head>
<body>
<main>
  <h1>📻 Estúdio Rádio Gospel</h1>
  <div class="cartao">
    <div class="ok">Servidor de teste ligado</div>
    <div class="grande">${transmissoes.size} de ${MAX_TRANSMISSOES}</div>
    <div>transmissões ao vivo agora (limite do teste)</div>
  </div>
  <div class="cartao">
    Ligado há ${minutos} minuto(s).<br>
    Destinos aceitos: <strong>YouTube</strong> e <strong>Facebook</strong>.<br>
    A chave de cada canal fica só na memória durante a live: não é gravada nem aparece em log.
  </div>
  <div class="cartao">
    Para testar a câmera e o microfone mandando para este servidor,
    abra a <a href="/teste">página de teste</a>.
  </div>
</main>
</body>
</html>`;
}

function paginaTeste() {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Teste de transmissão — Estúdio Rádio Gospel</title>
<style>
  body { font-family: system-ui, sans-serif; background:#0b1220; color:#f4f6fb; margin:0; padding:20px; }
  main { max-width:560px; margin:0 auto; }
  label { display:block; margin:14px 0 6px; font-weight:700; }
  input, select { width:100%; padding:12px; border-radius:10px; border:1px solid #334155; background:#16213a; color:#fff; font-size:16px; box-sizing:border-box; }
  button { width:100%; padding:16px; margin-top:16px; border:0; border-radius:12px; font-size:18px; font-weight:800; background:#fbbf24; color:#111; }
  button.parar { background:#ef4444; color:#fff; }
  video { width:100%; border-radius:14px; background:#000; margin-top:14px; }
  #aviso { margin-top:14px; font-size:17px; line-height:1.5; }
</style>
</head>
<body>
<main>
  <h1>Teste de transmissão</h1>
  <p>Esta página é só para testar o servidor. A chave fica nesta página e vai direto para o servidor na hora da live — não é gravada.</p>
  <label>Destino</label>
  <select id="destino">
    <option value="youtube">YouTube</option>
    <option value="facebook">Facebook</option>
  </select>
  <label>Chave de transmissão do canal</label>
  <input id="chave" type="password" autocomplete="off" placeholder="Cole só a chave, sem o endereço">
  <label>Código de acesso</label>
  <input id="codigo" type="password" autocomplete="off" placeholder="Código que o servidor mostrou">
  <video id="previa" autoplay muted playsinline></video>
  <button id="botao">Entrar no ar (teste)</button>
  <div id="aviso"></div>
</main>
<script>
let ws = null, gravador = null, stream = null;
const botao = document.getElementById('botao');
const aviso = document.getElementById('aviso');
function falar(texto) { aviso.textContent = texto; }
botao.onclick = async () => {
  if (ws) { parar(); return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    document.getElementById('previa').srcObject = stream;
    const protocolo = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(protocolo + '//' + location.host + '/transmitir');
    ws.onopen = () => {
      ws.send(JSON.stringify({
        tipo: 'iniciar',
        destino: document.getElementById('destino').value,
        chave: document.getElementById('chave').value.trim(),
        codigo: document.getElementById('codigo').value.trim(),
        modo: 'camera'
      }));
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      falar(msg.mensagem || '');
      if (msg.tipo === 'pronto') {
        gravador = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8,opus', videoBitsPerSecond: 1800000 });
        gravador.ondataavailable = async (e) => {
          if (e.data.size && ws && ws.readyState === 1) ws.send(await e.data.arrayBuffer());
        };
        gravador.start(250);
        botao.textContent = 'Encerrar transmissão';
        botao.className = 'parar';
      }
      if (msg.tipo === 'erro' || msg.tipo === 'encerrada') parar(false);
    };
    ws.onclose = () => parar(false);
  } catch (e) {
    falar('Não consegui abrir a câmera/microfone: ' + e.message);
    parar(false);
  }
};
function parar(avisar = true) {
  if (gravador && gravador.state !== 'inactive') gravador.stop();
  if (ws && ws.readyState === 1 && avisar) ws.send(JSON.stringify({ tipo: 'parar' }));
  if (ws) ws.close();
  if (stream) stream.getTracks().forEach(t => t.stop());
  ws = null; gravador = null; stream = null;
  botao.textContent = 'Entrar no ar (teste)';
  botao.className = '';
}
</script>
</body>
</html>`;
}

// ---------- servidor HTTP ----------

const servidor = http.createServer((req, res) => {
  const caminho = (req.url || '/').split('?')[0];
  /* O aplicativo acorda o servidor chamando /estado de outra origem
     (a tela interna do APK). Sem este cabeçalho, o navegador bloqueia
     a leitura da resposta e o aplicativo acha que está fora do ar. */
  if (caminho === '/estado') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
  }
  if (caminho === '/' || caminho === '/estado.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(paginaEstado());
  } else if (caminho === '/teste') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(paginaTeste());
  } else if (caminho === '/estado') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      transmissoesAtivas: transmissoes.size,
      limiteTransmissoes: MAX_TRANSMISSOES,
      ligadoHaSegundos: Math.floor((Date.now() - inicioServidor) / 1000),
      destinos: Object.keys(DESTINOS),
      confirmacaoAoVivo: true, // só confirma AO VIVO com saída real
    }));
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Página não encontrada.');
  }
});

servidor.on('upgrade', (req, socket) => {
  const caminho = (req.url || '').split('?')[0];
  if (caminho !== '/transmitir' || !aceitarWebSocket(req, socket)) {
    socket.destroy();
    return;
  }
  tratarConexao(socket);
});

// 0.0.0.0 = aceita conexão de fora (necessário no Render) e também local.
servidor.listen(PORTA, '0.0.0.0', () => {
  log(`Servidor de teste do Estúdio Rádio Gospel ligado na porta ${PORTA}.`);
  log(`Limite: ${MAX_TRANSMISSOES} transmissão(ões) ao mesmo tempo.`);
  if (codigoGerado) {
    log(`Código de acesso desta vez (anote, muda a cada vez que liga): ${CODIGO_ACESSO}`);
    log('Para usar um código fixo, defina a variável CODIGO_ACESSO ao ligar o servidor.');
  } else {
    log('Código de acesso definido pela variável CODIGO_ACESSO.');
  }
  if (PERMITIR_TESTE) log('Destino "teste" liberado (só para teste local, não vai para canal nenhum).');
});
