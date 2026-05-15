FROM mcr.microsoft.com/playwright:v1.44.0-jammy

WORKDIR /app

# Install deps first (cache layer)
COPY package.json .
RUN npm install --omit=dev

# Install only Firefox (lighter than all browsers)
RUN npx playwright install firefox

COPY server.js .

EXPOSE 3000

CMD ["node", "server.js"]
