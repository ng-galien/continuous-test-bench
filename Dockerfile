# Image du banc : paquet construit, Node 24, PostgreSQL, Chromium de Playwright, Hurl, git.

FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.json tsconfig.build.json README.md CHANGELOG.md ./
RUN npm ci --ignore-scripts
COPY scripts ./scripts
COPY bench ./bench
COPY docs ./docs
RUN node scripts/build.ts && mkdir /out && npm pack --ignore-scripts --pack-destination /out

FROM node:24-bookworm-slim
ARG PG_MAJOR=17
ARG HURL_VERSION=8.0.1

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git gnupg postgresql-common \
 && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
 && apt-get install -y --no-install-recommends postgresql-${PG_MAJOR} \
 && arch="$(dpkg --print-architecture)" \
 && curl -fsSL --retry 3 -o /tmp/hurl.deb "https://github.com/Orange-OpenSource/hurl/releases/download/${HURL_VERSION}/hurl_${HURL_VERSION}_${arch}.deb" \
 && apt-get install -y --no-install-recommends /tmp/hurl.deb \
 && rm -rf /tmp/hurl.deb /var/lib/apt/lists/*

COPY --from=build /out/ /tmp/paquet/
RUN npm install -g /tmp/paquet/continuous-test-bench-*.tgz && rm -rf /tmp/paquet

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN cd "$(npm root -g)/continuous-test-bench" \
 && npx playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/*

# Le serveur PostgreSQL refuse de tourner en root : le banc tourne sous l'utilisateur node.
ENV CTB_STATE_DIR=/var/lib/ctb \
    CTB_PG_BIN=/usr/lib/postgresql/${PG_MAJOR}/bin
RUN mkdir -p /var/lib/ctb && chown node:node /var/lib/ctb
USER node
VOLUME /var/lib/ctb

# ctb up lance base, banc et écran en arrière-plan ; le conteneur suit le journal du banc et arrête tout sur SIGTERM.
CMD ["sh", "-c", "trap 'ctb down; exit 0' TERM INT; ctb up || exit 1; tail -F \"$CTB_STATE_DIR/.run/bench.log\" & wait $!"]
