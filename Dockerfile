# 720p 자동 변환을 위해 ffmpeg 포함
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
ENV PORT=3000 MAX_UPLOAD_MB=1024
EXPOSE 3000
USER node
CMD ["node", "server.js"]
