# Both apps in one container: MobiFinAcc at /, MobiPOS at /pos/
FROM node:22-slim
WORKDIR /app
COPY mobifinacc/package.json mobifinacc/package-lock.json mobifinacc/
RUN cd mobifinacc && npm ci --omit=dev && mkdir /data && chown node /data
COPY mobifinacc/server mobifinacc/server
COPY mobifinacc/public mobifinacc/public
COPY mobipos/public mobipos/public
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "mobifinacc/server/main.js"]
