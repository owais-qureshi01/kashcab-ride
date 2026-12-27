FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY server.js logic.ts db.ts places.ts app.ts start.ts schema.sql ./
COPY index.html operations.html manifest.json sw.js icon.svg icon-192.png icon-512.png robots.txt sitemap.xml google243778315b8d73f7.html ./
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
