FROM node:24-alpine
WORKDIR /app
COPY . .
RUN mkdir /data && chown node /data
ENV DATA_DIR=/data NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
