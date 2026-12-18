# Estúdio Rádio Gospel — servidor de teste para o Render (grátis)
# Node.js + ffmpeg, sem nenhuma biblioteca externa.
FROM node:20-bookworm-slim

# ffmpeg é quem repassa a live para o YouTube/Facebook (RTMP).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Só o que o servidor precisa para rodar.
COPY package.json server.js ./

# Roda sem ser administrador, por segurança.
USER node

# O Render manda a porta na variável PORT; o server.js já lê essa variável.
# Sem PORT (teste no computador), ele usa a 8080.
EXPOSE 8080

CMD ["node", "server.js"]
