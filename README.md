# Estúdio Rádio Gospel — servidor de teste

Este é o servidor que fica no meio do caminho:

**celular da pessoa → este servidor → YouTube ou Facebook da pessoa**

Cada igreja/locutor cola a **própria chave de transmissão** no aplicativo e entra
ao vivo no canal dela. A chave chega ao servidor na hora da live, fica só na
memória enquanto a live dura e **nunca é gravada em arquivo nem aparece em log**.

## O que já está pronto aqui

- Recebe imagem e voz do aplicativo pelo navegador (WebSocket, mídia em pedaços,
  do jeito que o `MediaRecorder` do celular manda).
- Repassa para o **YouTube** e para o **Facebook** via RTMP usando o ffmpeg,
  já convertendo para o formato que eles aceitam (H.264 + AAC).
- Modo **câmera** (imagem + voz) e modo **rádio** (só voz, com imagem parada atrás).
- Só aceita YouTube e Facebook como destino — ninguém consegue mandar a live
  para outro endereço disfarçado.
- **Código de acesso**: só transmite quem tiver o código.
- **Limite de transmissões ao mesmo tempo** (padrão: 2, é servidor de teste).
- Encerra sozinho se a live parar de mandar imagem/voz ou passar do tempo máximo.
- Página de estado em português simples e página `/teste` para testar
  câmera/microfone mandando para o servidor.
- **Nenhuma biblioteca externa**: só Node.js (18 ou mais novo) e ffmpeg instalados.

## Como ligar para testar (sem pagar nada)

Na pasta do servidor:

```bash
node server.js
```

Ele liga na porta 8080 e mostra no terminal um **código de acesso** gerado na
hora (muda a cada vez que liga). Para usar um código fixo:

```bash
CODIGO_ACESSO=meu-codigo-secreto node server.js
```

Depois abra no navegador:

- `http://localhost:8080/` — página de estado (quantas lives, limite).
- `http://localhost:8080/teste` — página de teste com câmera e microfone.

Para conferir se está tudo funcionando sem transmitir para canal nenhum:

```bash
node teste.js
```

O teste sobe o servidor, confere as páginas, tenta código errado, destino
errado e chave errada (tem que recusar), manda um videozinho de verdade para
um destino de teste que joga a mídia fora, confere o limite de transmissões
e garante que a chave não aparece no log.

### Ajustes (variáveis ao ligar)

| Variável | Para que serve | Padrão |
|---|---|---|
| `PORT` | porta do servidor | `8080` |
| `CODIGO_ACESSO` | código que o cliente precisa para transmitir | gerado na hora |
| `MAX_TRANSMISSOES` | quantas lives ao mesmo tempo | `2` |
| `DURACAO_MAXIMA_HORAS` | tempo máximo de uma live | `4` |
| `PERMITIR_TESTE` | `1` libera o destino de teste local (nunca em produção) | desligado |

## Como o aplicativo conversa com o servidor

1. O aplicativo abre uma conexão WebSocket em `/transmitir`
   (em produção: `wss://endereco-do-servidor/transmitir`).
2. Manda uma primeira mensagem em texto (JSON):

   ```json
   {"tipo":"iniciar","destino":"youtube","chave":"CHAVE-DO-CANAL","codigo":"CODIGO-DE-ACESSO","modo":"camera"}
   ```

   - `destino`: `youtube` ou `facebook`
   - `chave`: só a chave do canal da pessoa, sem endereço junto
   - `codigo`: código de acesso do cliente
   - `modo`: `camera` ou `radio`
3. O servidor responde `{"tipo":"pronto", ...}` ou `{"tipo":"erro","mensagem":"..."}`.
4. O aplicativo manda a mídia em pedaços binários (ex.: `MediaRecorder` com
   `video/webm;codecs=vp8,opus`, pedaço a cada 1 segundo).
5. Para encerrar: `{"tipo":"parar"}` ou fechar a conexão.

A página `/teste` é um exemplo completo desse passo a passo funcionando.

## Subir no Render grátis pelo GitHub

Esta pasta já está pronta para isso: tem `Dockerfile` (Node.js + ffmpeg),
`.dockerignore` e `render.yaml`. O servidor lê a porta da variável `PORT`,
que é a porta que o Render manda — não precisa mexer em nada no código.

1. Suba os arquivos desta pasta para um repositório no GitHub
   (o `Dockerfile` precisa ficar na raiz, do lado do `server.js`).
2. No Render: **New → Web Service**, escolha o repositório.
   Ele reconhece o `Dockerfile` sozinho (ambiente **Docker**).
3. Escolha o plano **Free** (grátis). Se pedir cartão, pare.
4. Em **Environment Variables** (variáveis), crie `CODIGO_ACESSO` com um
   código inventado por você, colado direto no Render — nunca mande esse
   código no chat. Sem ele, o servidor gera um código novo a cada vez que
   liga e mostra nos **Logs** do Render.
5. Toque em **Create Web Service** e espere ficar **Live**.
6. Abra o endereço que o Render der: a página de estado tem que abrir,
   e `/teste` no final do endereço abre a página de teste.

Aviso honesto: no plano grátis o servidor **dorme** quando ninguém usa,
então a primeira abertura pode demorar um pouco para acordar. Serve para
testar; para cliente pagante, depois troca por servidor pago com as vendas.

## Limites honestos do teste (leia antes de vender)

- **Isto é um servidor de teste, não o servidor final.** Ele aguenta poucas
  lives ao mesmo tempo (limite padrão: 2) e foi feito para provar que a
  ligação funciona.
- **Hospedagem grátis tem pegadinhas**: serviços gratuitos costumam dormir
  quando ninguém usa (a primeira live demora a acordar), limitar banda de
  saída e/ou pedir cartão só para verificar a conta. Dá para testar de graça,
  mas não dá para prometer live profissional para cliente pagante em cima de
  hospedagem grátis.
- **Banda de saída é o custo de verdade.** Uma live em HD usa por volta de
  2,5 Mbps, ou seja, mais ou menos **1,1 GB por hora de live** saindo do
  servidor. Dez igrejas transmitindo 2 horas no domingo = cerca de 22 GB
  naquele dia. É isso que o servidor pago precisa aguentar.
- **Instagram** não entra por enquanto: ele não aceita esse tipo de ligação
  (RTMP) para a maioria das contas. YouTube e Facebook aceitam.
- **Um código de acesso para todos** é proteção de teste. No servidor de
  verdade, cada cliente tem o próprio código, ligado ao plano dele: acabou
  os 7 dias grátis e não pagou, o código para de funcionar.
- Em produção precisa de **HTTPS/WSS** (endereço seguro). A hospedagem ou um
  proxy na frente do servidor cuida disso; sem isso, o navegador nem abre a
  câmera na página do aplicativo.

## O caminho para o servidor forte (pago com as vendas)

A ideia do Ney: **não tirar dinheiro do bolso antes de vender**. O caminho:

1. **Agora (grátis):** testar este servidor localmente e com 1 ou 2 pessoas de
   confiança, usando o canal delas em live **não listada/privada** no YouTube
   para conferir imagem, voz e atraso.
2. **Primeiras vendas:** com os primeiros clientes nos 7 dias grátis, contratar
   um servidor pago simples (um VPS com 2 núcleos e 4 GB de memória costuma
   bastar para começar; confira o preço na hora, a faixa comum é de dezenas de
   reais por mês). **Um cliente Igreja Pro (R$ 79,90/mês) ou dois a três
   clientes Básico (R$ 29,90/mês) já pagam esse servidor** — o custo sai das
   vendas, como o Ney quer.
3. **Pagamento ligado:** planos de assinatura no Mercado Pago (7 dias grátis,
   depois Básico R$ 29,90/mês ou Igreja Pro R$ 79,90/mês), com o código de
   acesso de cada cliente ligando/desligando conforme o pagamento.
4. **Crescendo:** aumentar o limite de transmissões e o tamanho do servidor
   conforme o número de igrejas ao vivo ao mesmo tempo (domingo de manhã é o
   horário de pico). Se um dia forem muitas lives, separar em mais de um
   servidor.

Não existe servidor que "desconta a parte dele sozinho" da venda: o que existe
é o dinheiro do plano caindo para o Ney e o custo do servidor saindo dali.
Com o preço dos planos acima, a conta fecha já nos primeiros clientes.

## O que falta para ligar de verdade

1. Hospedar este servidor num endereço público com HTTPS/WSS.
2. Ligar o aplicativo Estúdio Rádio Gospel a esse endereço (o passo a passo
   está acima e a página `/teste` mostra funcionando).
3. Testar com um canal de verdade em live privada/não listada antes de vender.
4. Código de acesso por cliente, ligado aos 7 dias grátis e aos planos.
5. Planos de assinatura no Mercado Pago para receber dos clientes.
