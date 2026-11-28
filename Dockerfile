FROM apify/actor-node-playwright-chrome:22

COPY --chown=myuser:myuser package*.json ./

RUN npm install --omit=dev --no-audit --no-fund

COPY --chown=myuser:myuser . ./

CMD npm start --silent
