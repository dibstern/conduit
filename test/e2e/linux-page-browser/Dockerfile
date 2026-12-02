FROM node:26.10.0-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    npm_config_verify_deps_before_run=false \
    pnpm_config_verify_deps_before_run=false

# The libraries chrome-headless-shell links that the Node image lacks.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       libnss3 libatk1.0-0 libatspi2.0-0 libdbus-1-3 libxcomposite1 libxdamage1 \
       libxfixes3 libxrandr2 libgbm1 libxkbcommon0 libasound2 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@11.17.0 \
    && useradd --create-home --uid 1001 --shell /bin/bash conduit \
    && mkdir -p /artifacts /repo /var/lib/conduit-e2e \
    && chown conduit:conduit /artifacts /repo /var/lib/conduit-e2e

WORKDIR /repo
COPY --chown=conduit:conduit repo/ /repo/
USER conduit
RUN pnpm install --frozen-lockfile
USER root
# The real installer fetches the pinned browser once, for every scenario.
RUN bash test/e2e/linux-page-browser/container-run.sh install

ENTRYPOINT ["/bin/bash", "/repo/test/e2e/linux-page-browser/container-run.sh"]
