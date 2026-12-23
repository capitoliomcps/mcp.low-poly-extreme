# Manifestos sem número de versão: trocar de versão não invalida as camadas pesadas
# (FFmpeg, Python, módulos do Node e Chromium), que passam a ser reaproveitadas
# entre versões. Só o código, nas camadas finais, muda a cada versão.
FROM node:22-bookworm-slim AS manifests
WORKDIR /m
COPY package.json package-lock.json ./
RUN node -e "const fs=require('fs');for(const f of ['package.json','package-lock.json']){const j=JSON.parse(fs.readFileSync(f,'utf8'));j.version='0.0.0';if(j.packages&&j.packages['']){j.packages[''].version='0.0.0';}fs.writeFileSync(f,JSON.stringify(j,null,2)+'\n');}"

FROM node:22-bookworm-slim

ENV PATH="/opt/venv/bin:${PATH}" \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    LOW_POLY_WORKSPACE_DIR=/workspace \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
WORKDIR /app

# 1. Sistema e Python: muda só quando requirements.txt muda.
COPY requirements.txt ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv \
    && python3 -m venv /opt/venv \
    && pip install --no-cache-dir -r requirements.txt \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /workspace \
    && chown node:node /workspace

# 2. Node e Chromium: muda só quando as dependências do package-lock mudam.
COPY --from=manifests /m/package.json /m/package-lock.json ./
RUN apt-get update \
    && npm ci \
    && ./node_modules/.bin/playwright install --with-deps chromium \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*

# 3. Código e manifestos reais (versão): camadas leves, refeitas a cada versão.
COPY package.json package-lock.json ./
COPY server.py review_notes.py project_library.py scene_catalog.py scene_continuity.py cinematic_timeline.py timeline_audio.py timeline_review.py timeline_guides.py chat_media.py chat_http.py download_links.py render_jobs.py render_worker.py revision_store.py compact_cache.py contact_patches.py scene_spec.py references.py direction.py direction_method.py film_studies.py take_plan.py take_spec.py take_rehearsal.py take_commit.py composition.py cinematic_director.py architecture.py architecture_spec.py architecture_volume.py crowds.py crowd_spec.py asset_rules.py library_assets.py choreography.py choreography_spec.py functional_spaces.py paths.py help_guide.py updates.py projects.py appearance.py camera_moves.py camera_library.json trajectories.py RELEASE_NOTES.md ./
COPY cinemateca/estudos/*.md ./cinemateca/estudos/
COPY examples ./examples
COPY templates ./templates
COPY scripts ./scripts
COPY web ./web

# Cópias locais podem trazer fontes com permissão 0600. O processo node
# precisa ler o código e atravessar os diretórios, sem poder modificá-los.
RUN chmod -R a+rX ./*.py ./*.json RELEASE_NOTES.md cinemateca examples templates scripts web
USER node
RUN LOW_POLY_UPDATE_CHECK=0 python3 -c "import server"
ENTRYPOINT ["python3", "/app/server.py"]
