# No package to install and nothing to compile: Node.js runs the source as it is.
# The image has no shell, no package manager and no other program.
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe AS node

FROM node
WORKDIR /app
# An empty directory that belongs to the relay: a new volume takes its owner and mode.
COPY --from=node --chown=65532:65532 --chmod=700 /home/nonroot /data
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production PORT=8080 RELAY_DATA_DIR=/data
USER 65532:65532
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s CMD ["/nodejs/bin/node", "/app/src/health.ts"]
# --permission: the process may read its code and its data, write its data, and start nothing.
ENTRYPOINT ["/nodejs/bin/node", "--permission", "--allow-fs-read=/app", "--allow-fs-read=/data", "--allow-fs-write=/data", "--disallow-code-generation-from-strings", "--disable-proto=throw", "--max-old-space-size=128"]
CMD ["/app/src/main.ts"]
