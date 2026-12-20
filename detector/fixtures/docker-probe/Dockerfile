ARG BASE=node:22-bookworm-slim
FROM ${BASE}
WORKDIR /opt/flakeops
COPY probe.cjs node_modules/jest/bin/jest.js
RUN printf '%s\n' '{"version":"29.7.0"}' > node_modules/jest/package.json && \
    printf '%s' '{"packages":{"node_modules/jest":{"version":"29.7.0"}}}' | sha256sum | cut -d ' ' -f 1 > lock.sha256
