// A delayed approval can complete alongside another editor's copy.
export function copyRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function attachSceneManager({
  panel,
  call,
  getContext,
  onSelectScene,
  onNewScene,
  onDuplicate,
  onRenamedActive,
  onArchivedActive,
  onSyncControls,
}) {
  const select = panel['scene-select'];
  const newButton = panel['new-scene'];
  const duplicateButton = panel['duplicate-scene'];
  const manageButton = panel['manage-scenes'];
  const statusEl = panel['scene-status'];
  const noticeEl = panel['scene-notice'];
  const noticeText = panel['scene-notice-text'];
  const noticeOpen = panel['scene-notice-open'];
  const noticeDismiss = panel['scene-notice-dismiss'];

  const dialog = panel['scene-catalog-dialog'];
  const includeArchivedInput = panel['scene-catalog-include-archived'];
  const archivedCountBadge = panel['scene-catalog-archived-count'];
  const summaryEl = panel['scene-catalog-summary'];
  const catalogStatusEl = panel['scene-catalog-status'];
  const catalogList = panel['scene-catalog-list'];
  const loadMoreButton = panel['scene-catalog-more'];
  const refreshButton = panel['scene-catalog-refresh'];
  const closeButton = panel['scene-catalog-close'];

  let activeScenes = [];
  let scenesTruncated = false;
  let archivedCount = 0;
  let catalogVersion = 0;
  let scenesEtag = '';
  let knownHeads = new Map();
  let knownIds = new Set();
  let notice = null;
  let statusMessage = '';
  let statusIsDraftGuard = false;

  let dialogEntries = [];
  let dialogNextOffset = null;
  let dialogTotal = 0;
  let dialogVersion = 0;
  let dialogIncludeArchived = false;
  let dialogBusy = false;
  // The catalog can refresh while it covers the monitor. Only reopening it
  // captures a new review target, never a poll, a page change or a refresh.
  let reviewTarget;
  let editingRenameId = null;
  let renameDraft = '';
  let catalogRequest = 0;
  let disposed = false;

  function setStatus(text = '', error = false, { draftGuard = false } = {}) {
    statusMessage = text;
    statusIsDraftGuard = Boolean(text && draftGuard);
    statusEl.textContent = text;
    statusEl.hidden = !text;
    statusEl.dataset.error = String(Boolean(text && error));
  }

  function setCatalogStatus(text = '', error = false) {
    catalogStatusEl.textContent = text;
    catalogStatusEl.hidden = !text;
    catalogStatusEl.dataset.error = String(Boolean(text && error));
  }

  function currentSelectValue(ctx) {
    if (ctx.pendingNewScene) return '__new__';
    if (ctx.sceneId) return ctx.sceneId;
    return activeScenes[0]?.scene_id ?? '';
  }

  function titleForScene(sceneId, fallbackName) {
    const match = activeScenes.find(item => item.scene_id === sceneId)
      ?? dialogEntries.find(item => item.scene_id === sceneId);
    if (match?.title) return match.title;
    if (fallbackName) {
      const readable = fallbackName.replace(/[-_]+/g, ' ');
      return readable.charAt(0).toLocaleUpperCase('pt-BR') + readable.slice(1);
    }
    return sceneId || 'Prévia da cena';
  }

  function syncToolbar() {
    const ctx = getContext();
    const visible = Boolean(ctx.project) && (
      ctx.projectReady
      || Boolean(ctx.sceneId)
      || activeScenes.length > 0
      || archivedCount > 0
      || ctx.pendingNewScene
    );
    panel['scene-toolbar'].hidden = !visible;

    const options = [];
    if (ctx.pendingNewScene) {
      const option = document.createElement('option');
      option.value = '__new__';
      option.textContent = 'Nova cena (palco vazio)';
      options.push(option);
    }
    if (activeScenes.length === 0 && !ctx.sceneId && !ctx.pendingNewScene) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = archivedCount > 0 ? 'Somente cenas arquivadas' : 'Nenhuma cena salva';
      options.push(option);
    } else {
      for (const item of activeScenes) {
        const option = document.createElement('option');
        option.value = item.scene_id;
        option.textContent = `${item.position}. ${item.title}${item.approved_revision ? " · aprovada" : ""}`;
        options.push(option);
      }
      if (ctx.sceneId && !activeScenes.some(item => item.scene_id === ctx.sceneId)) {
        const option = document.createElement('option');
        option.value = ctx.sceneId;
        const catalogEntry = dialogEntries.find(item => item.scene_id === ctx.sceneId);
        const suffix = catalogEntry?.archived ? ' (arquivada)' : '';
        option.textContent = titleForScene(ctx.sceneId, ctx.sceneName) + suffix;
        options.push(option);
      }
    }
    select.replaceChildren(...options);
    select.value = currentSelectValue(ctx);

    const disconnected = !ctx.connected || !ctx.project;
    select.disabled = disconnected || (!ctx.pendingNewScene && activeScenes.length === 0 && !ctx.sceneId);
    newButton.disabled = disconnected || !visible || ctx.pendingNewScene;
    duplicateButton.disabled = disconnected || Boolean(ctx.duplicating) || !ctx.sceneId || !ctx.revision || ctx.pendingNewScene;
    panel['timeline-open'].disabled = panel['continue-scene'].disabled = duplicateButton.disabled;
    const item = activeScenes.find(s => s.scene_id === ctx.sceneId);
    const origin = item?.origin;
    panel['scene-origin'].hidden = !origin;
    if (origin) {
      const source = titleForScene(origin.scene_id, origin.scene_id);
      const change = item.origin_status === 'changed' ? ' · origem revisada, cópia preservada' :
        item.origin_status === 'missing' ? ' · origem indisponível' : '';
      panel['scene-origin'].textContent = 'De ' + source + ' · q' + origin.frame +
        (origin.timeline === 'video' ? ' do vídeo' : ' da cena') + change;
    }
    manageButton.disabled = disconnected || !visible;

    if (statusIsDraftGuard && !ctx.draftReason()) {
      setStatus('');
    }

    noticeEl.hidden = !notice;
    if (notice) {
      noticeText.textContent = notice.text;
      noticeOpen.hidden = !notice.sceneId;
      noticeOpen.disabled = disconnected;
    }
  }

  function syncFromCatalogPayload(payload, { detectChanges = true } = {}) {
    if (!payload) return;
    const ctx = getContext();
    const list = Array.isArray(payload.scenes) ? payload.scenes : undefined;
    const nextVersion = payload.scenes_version ?? payload.version;
    const nextEtag = payload.scenes_etag ?? payload.etag;
    const nextArchived = payload.archived_scene_count ?? payload.archived_count;

    if (typeof nextVersion === 'number') catalogVersion = nextVersion;
    if (typeof nextArchived === 'number') archivedCount = nextArchived;
    if (Object.hasOwn(payload, 'scenes_truncated')) scenesTruncated = Boolean(payload.scenes_truncated);

    const etagChanged = typeof nextEtag === 'string' && nextEtag !== scenesEtag;
    if (typeof nextEtag === 'string') scenesEtag = nextEtag;

    if (list) {
      if (detectChanges && knownHeads.size > 0 && !ctx.pendingNewScene) {
        for (const item of list) {
          if (!item?.scene_id) continue;
          if (item.scene_id === ctx.sceneId || item.scene_id === ctx.followScene) continue;
          const prevHead = knownHeads.get(item.scene_id);
          if (prevHead === undefined && !knownIds.has(item.scene_id)) {
            notice = {
              sceneId: item.scene_id,
              title: item.title,
              text: `Nova cena no projeto: ${item.title}`,
            };
          } else if (prevHead !== undefined && item.head_revision && prevHead !== item.head_revision) {
            notice = {
              sceneId: item.scene_id,
              title: item.title,
              text: `Outra cena atualizada: ${item.title}`,
            };
          }
        }
      }
      activeScenes = list;
      const nextHeads = new Map();
      for (const item of list) {
        if (!item?.scene_id) continue;
        nextHeads.set(item.scene_id, item.head_revision ?? null);
        knownIds.add(item.scene_id);
      }
      if (ctx.sceneId) {
        knownIds.add(ctx.sceneId);
        if (!nextHeads.has(ctx.sceneId)) {
          nextHeads.set(ctx.sceneId, ctx.revision ?? knownHeads.get(ctx.sceneId) ?? null);
        }
      }
      knownHeads = nextHeads;
    }

    if (ctx.sceneId && notice?.sceneId === ctx.sceneId) {
      notice = null;
    }

    if (dialog.open && etagChanged && !dialogBusy) {
      if (editingRenameId) {
        setCatalogStatus('O catálogo mudou em segundo plano. Recarregue quando terminar de editar.');
      } else {
        void loadCatalog({ offset: 0, append: false, keepStatus: false });
      }
    }
    syncToolbar();
  }

  function monitorTarget(ctx) {
    if (!ctx.connected || !ctx.project || !ctx.sceneId || !ctx.revision || ctx.pendingNewScene ||
        ctx.canReviewRevision === false || (ctx.followScene && ctx.sceneId !== ctx.followScene)) return null;
    return { project: ctx.project, sceneId: ctx.sceneId, revision: ctx.revision };
  }

  function canConfirm(item, ctx) {
    const shown = monitorTarget(ctx);
    return reviewTarget && shown && shown.project === reviewTarget.project &&
      shown.sceneId === reviewTarget.sceneId && shown.sceneId === item.scene_id &&
      shown.revision === reviewTarget.revision && shown.revision === item.head_revision;
  }

  function renderDialog() {
    const ctx = getContext();
    archivedCountBadge.textContent = String(archivedCount);
    includeArchivedInput.checked = dialogIncludeArchived;
    includeArchivedInput.disabled = dialogBusy;
    refreshButton.disabled = dialogBusy;
    closeButton.disabled = dialogBusy;

    const activeTotal = Math.max(0, dialogTotal - (dialogIncludeArchived ? archivedCount : 0));
    const parts = [
      `${activeTotal} ${activeTotal === 1 ? 'cena ativa' : 'cenas ativas'}`,
      `${archivedCount} ${archivedCount === 1 ? 'arquivada' : 'arquivadas'}`,
      `v${dialogVersion}`,
    ];
    if (scenesTruncated) parts.push('seletor limitado a 200');
    summaryEl.textContent = parts.join(' · ');

    loadMoreButton.hidden = dialogNextOffset === null;
    loadMoreButton.disabled = dialogBusy;

    const activeIds = dialogEntries.filter(item => !item.archived).map(item => item.scene_id);

    if (dialogEntries.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'scene-catalog-empty';
      empty.textContent = dialogIncludeArchived
        ? 'Nenhuma cena salva neste projeto.'
        : archivedCount > 0
          ? 'Nenhuma cena ativa. Marque “Mostrar arquivadas” para restaurar.'
          : 'Nenhuma cena salva neste projeto.';
      catalogList.replaceChildren(empty);
      return;
    }

    const rows = dialogEntries.map(item => {
      const row = document.createElement('li');
      row.className = 'scene-catalog-item';
      row.dataset.sceneId = item.scene_id;
      row.dataset.archived = String(Boolean(item.archived));

      const head = document.createElement('div');
      head.className = 'scene-catalog-head';

      const badges = document.createElement('div');
      badges.className = 'scene-catalog-badges';

      const posBadge = document.createElement('span');
      posBadge.className = 'scene-catalog-badge';
      posBadge.dataset.kind = item.archived ? 'archived' : 'position';
      posBadge.textContent = item.archived ? 'Arquivada' : `#${item.position}`;
      badges.append(posBadge);

      const isCurrent = item.scene_id === ctx.sceneId && !ctx.pendingNewScene;
      if (isCurrent) {
        const currentBadge = document.createElement('span');
        currentBadge.className = 'scene-catalog-badge';
        currentBadge.dataset.kind = 'current';
        currentBadge.textContent = 'No monitor';
        badges.append(currentBadge);
      }
      if (item.preview) {
        const previewBadge = document.createElement('span');
        previewBadge.className = 'scene-catalog-badge';
        previewBadge.textContent = 'Prévia salva';
        badges.append(previewBadge);
      }

      const info = document.createElement('div');
      info.className = 'scene-catalog-info';
      const titleEl = document.createElement('strong');
      titleEl.textContent = item.title;
      const metaEl = document.createElement('small');
      const revShort = item.head_revision ? `rev ${item.head_revision.slice(0, 7)}` : 'sem revisão';
      const revCount = `${item.revision_count ?? 0} ${(item.revision_count ?? 0) === 1 ? 'revisão' : 'revisões'}`;
      metaEl.textContent = `${item.name} · ${revShort} · ${revCount}`;
      info.append(titleEl, metaEl);
      head.append(badges, info);

      const actions = document.createElement('div');
      actions.className = 'scene-catalog-actions';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'secondary-button';
      openBtn.textContent = isCurrent ? 'Aberta' : 'Abrir';
      openBtn.disabled = dialogBusy || isCurrent || !item.head_revision;
      openBtn.addEventListener('click', () => {
        const reason = getContext().draftReason();
        if (reason) {
          setCatalogStatus(reason, true);
          return;
        }
        void openSceneFromDialog(item.scene_id);
      });

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'secondary-button';
      renameBtn.textContent = 'Renomear';
      renameBtn.disabled = dialogBusy;
      renameBtn.addEventListener('click', () => {
        editingRenameId = item.scene_id;
        renameDraft = item.title;
        setCatalogStatus('');
        renderDialog();
      });

      const duplicateBtn = document.createElement('button');
      duplicateBtn.type = 'button';
      duplicateBtn.className = 'secondary-button';
      duplicateBtn.textContent = 'Duplicar';
      duplicateBtn.disabled = dialogBusy || !item.head_revision;
      duplicateBtn.addEventListener('click', () => {
        void duplicateFromDialog(item);
      });

      const approval = document.createElement('button');
      approval.type = 'button';
      approval.className = 'secondary-button';
      const approved = !item.approved_revision;
      // Unlocking an existing approval must work even if this scene cannot
      // render. The catalog version still guards the selected approval.
      const available = current => current.connected && current.project === ctx.project &&
        (approved ? canConfirm(item, current) : Boolean(item.approved_revision));
      approval.disabled = dialogBusy || !available(ctx);
      if (!approved) {
        metaEl.textContent += ' · protegida em ' + item.approved_revision;
      } else if (!canConfirm(item, ctx)) {
        approval.title = isCurrent
          ? 'Feche o catálogo, confira a revisão atual no monitor e reabra o catálogo.'
          : 'Abra a cena no monitor para conferir a revisão antes de protegê-la.';
        if (isCurrent) {
          const warning = document.createElement('small');
          warning.textContent = approval.title;
          info.append(warning);
        }
      }
      approval.textContent = approved ? 'Aprovar e proteger' : 'Desproteger';
      approval.addEventListener('click', async () => {
        if (disposed || !dialog.open || dialogBusy || !catalogList.contains(approval)) return;
        const current = getContext();
        if (!available(current)) {
          setCatalogStatus(approved ? 'Confira a revisão atual no monitor e reabra o catálogo.'
            : 'Reabra o catálogo do projeto para desproteger a cena.', true);
          renderDialog();
          return;
        }
        const reason = current.draftReason();
        if (reason) return setCatalogStatus(reason, true);
        const result = await mutateCatalog('approve_low_poly_scene', {
          scene_id:item.scene_id, approved, ...(approved && {base_revision:reviewTarget.revision}),
        }, approved ? 'Revisão protegida. Duplique para editar uma cópia.' : 'Cena liberada para edição.');
        if (result && !disposed) await loadCatalog({ offset:0, append:false, keepStatus:true });
      });
      actions.append(openBtn, renameBtn, duplicateBtn, approval);

      if (!item.archived) {
        const activeIndex = activeIds.indexOf(item.scene_id);
        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'secondary-button';
        upBtn.textContent = '↑';
        upBtn.title = 'Mover para cima';
        upBtn.setAttribute('aria-label', `Mover ${item.title} para cima`);
        upBtn.disabled = dialogBusy || activeIndex <= 0;
        upBtn.addEventListener('click', () => {
          const nextOrder = [...activeIds];
          [nextOrder[activeIndex - 1], nextOrder[activeIndex]] = [nextOrder[activeIndex], nextOrder[activeIndex - 1]];
          void reorderScenes(nextOrder);
        });

        const downBtn = document.createElement('button');
        downBtn.type = 'button';
        downBtn.className = 'secondary-button';
        downBtn.textContent = '↓';
        downBtn.title = 'Mover para baixo';
        downBtn.setAttribute('aria-label', `Mover ${item.title} para baixo`);
        downBtn.disabled = dialogBusy || activeIndex < 0 || activeIndex >= activeIds.length - 1;
        downBtn.addEventListener('click', () => {
          const nextOrder = [...activeIds];
          [nextOrder[activeIndex], nextOrder[activeIndex + 1]] = [nextOrder[activeIndex + 1], nextOrder[activeIndex]];
          void reorderScenes(nextOrder);
        });
        actions.append(upBtn, downBtn);
      }

      const archiveBtn = document.createElement('button');
      archiveBtn.type = 'button';
      archiveBtn.className = 'secondary-button';
      archiveBtn.textContent = item.archived ? 'Restaurar' : 'Arquivar';
      archiveBtn.disabled = dialogBusy;
      archiveBtn.addEventListener('click', () => {
        if (isCurrent && !item.archived) {
          const reason = getContext().draftReason();
          if (reason) {
            setCatalogStatus(reason, true);
            return;
          }
        }
        void toggleArchive(item);
      });
      actions.append(archiveBtn);

      row.append(head, actions);

      if (editingRenameId === item.scene_id) {
        const form = document.createElement('form');
        form.className = 'scene-rename-form';
        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 80;
        input.value = renameDraft;
        input.placeholder = item.name;
        input.setAttribute('aria-label', 'Novo título da cena');
        input.disabled = dialogBusy;
        input.addEventListener('input', () => { renameDraft = input.value; });

        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'primary-action';
        saveBtn.textContent = 'Salvar título';
        saveBtn.disabled = dialogBusy;

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'secondary-button';
        cancelBtn.textContent = 'Cancelar';
        cancelBtn.disabled = dialogBusy;
        cancelBtn.addEventListener('click', () => {
          editingRenameId = null;
          renameDraft = '';
          renderDialog();
        });

        form.addEventListener('submit', (event) => {
          event.preventDefault();
          void submitRename(item.scene_id, input.value);
        });

        form.append(input, saveBtn, cancelBtn);
        row.append(form);
        queueMicrotask(() => {
          if (dialog.open && form.contains(input) && document.activeElement !== input) {
            input.focus();
            input.select();
          }
        });
      }

      return row;
    });

    catalogList.replaceChildren(...rows);
  }

  async function loadCatalog({ offset = 0, append = false, keepStatus = false } = {}) {
    const ctx = getContext();
    if (!ctx.project) return;
    const req = ++catalogRequest;
    const reqProject = ctx.project;
    dialogBusy = true;
    if (!keepStatus) setCatalogStatus('Carregando cenas…');
    renderDialog();
    try {
      const result = await call('list_low_poly_scene_catalog', {
        project: reqProject,
        include_archived: dialogIncludeArchived,
        offset,
        limit: 50,
      });
      if (disposed || req !== catalogRequest || getContext().project !== reqProject) return;
      dialogVersion = result.version ?? 0;
      dialogTotal = result.total ?? (result.scenes?.length ?? 0);
      dialogNextOffset = result.next_offset ?? null;
      archivedCount = result.archived_count ?? archivedCount;
      catalogVersion = dialogVersion;
      if (typeof result.etag === 'string') scenesEtag = result.etag;
      const incoming = Array.isArray(result.scenes) ? result.scenes : [];
      dialogEntries = append ? [...dialogEntries, ...incoming] : incoming;
      if (!append && !dialogIncludeArchived) {
        activeScenes = dialogEntries;
        syncToolbar();
      }
      if (!keepStatus) setCatalogStatus('');
    } catch (error) {
      if (disposed || req !== catalogRequest || getContext().project !== reqProject) return;
      setCatalogStatus(error.message, true);
    } finally {
      if (!disposed && req === catalogRequest) {
        dialogBusy = false;
        renderDialog();
      }
    }
  }

  function isTimeoutError(error) {
    return /timeout|timed out|exceeded|aborted|-32001/i.test(error?.message || String(error || ''));
  }

  async function mutateCatalog(toolName, args, successMessage) {
    const ctx = getContext();
    const req = ++catalogRequest;
    const reqProject = ctx.project;
    dialogBusy = true;
    setCatalogStatus('Aguardando aprovação…');
    renderDialog();
    try {
      const result = await call(toolName, {
        project: reqProject,
        expected_version: dialogVersion,
        ...args,
      });
      if (disposed || req !== catalogRequest || getContext().project !== reqProject) return null;
      if (typeof result?.version === 'number') {
        dialogVersion = catalogVersion = result.version;
      }
      if (typeof result?.etag === 'string') scenesEtag = result.etag;
      if (Array.isArray(result?.scenes)) {
        syncFromCatalogPayload(result, { detectChanges: false });
      }
      setCatalogStatus(successMessage);
      return result;
    } catch (error) {
      if (disposed || req !== catalogRequest || getContext().project !== reqProject) return null;
      if (isTimeoutError(error)) {
        setCatalogStatus('A operação demorou (aprovação ou conclusão em andamento). Recarregando a lista…');
        dialogBusy = false;
        await loadCatalog({ offset: 0, append: false, keepStatus: true });
        return null;
      }
      setCatalogStatus(error.message, true);
      if (/mudou|Recarregue|versão|recebeu outra revisão/i.test(error.message || '')) {
        dialogBusy = false;
        await loadCatalog({ offset: 0, append: false, keepStatus: true });
        return null;
      }
      return null;
    } finally {
      if (!disposed && req === catalogRequest) {
        dialogBusy = false;
        renderDialog();
      }
    }
  }

  async function submitRename(sceneId, rawTitle) {
    const title = rawTitle.trim().slice(0, 80);
    const result = await mutateCatalog('rename_low_poly_scene', { scene_id: sceneId, title },
      title ? 'Cena renomeada.' : 'Título restaurado para o nome da cena.');
    if (!result || disposed) return;
    editingRenameId = null;
    renameDraft = '';
    const updated = result.scene;
    if (updated) {
      dialogEntries = dialogEntries.map(entry => (entry.scene_id === sceneId ? { ...entry, ...updated } : entry));
      if (getContext().sceneId === sceneId) onRenamedActive(updated);
    }
    renderDialog();
  }

  async function reorderScenes(sceneIds) {
    const result = await mutateCatalog('reorder_low_poly_scenes', { scene_ids: sceneIds }, 'Ordem atualizada.');
    if (!result || disposed) return;
    await loadCatalog({ offset: 0, append: false, keepStatus: true });
  }

  async function toggleArchive(item) {
    const nextArchived = !item.archived;
    const result = await mutateCatalog(
      'archive_low_poly_scene',
      { scene_id: item.scene_id, archived: nextArchived },
      nextArchived ? 'Cena arquivada sem apagar revisões.' : 'Cena restaurada para a lista ativa.',
    );
    if (!result || disposed) return;
    if (nextArchived && getContext().sceneId === item.scene_id) {
      onArchivedActive(result);
    }
    await loadCatalog({ offset: 0, append: false, keepStatus: true });
  }

  async function openSceneFromDialog(targetSceneId) {
    if (dialog.open) dialog.close();
    await switchWithGuard(() => onSelectScene(targetSceneId));
  }

  async function duplicateFromDialog(item) {
    const ctx = getContext();
    const reason = ctx.draftReason();
    const req = ++catalogRequest;
    const reqProject = ctx.project;
    const copyRequest = copyRequestId();
    const etagBefore = scenesEtag;
    dialogBusy = true;
    setCatalogStatus('Duplicando cena (aguardando aprovação e prévia)…');
    renderDialog();
    try {
      const result = await call('duplicate_low_poly_scene', {
        copy_request: copyRequest,
        project: reqProject,
        scene_id: item.scene_id,
        base_revision: item.head_revision,
      });
      if (disposed || req !== catalogRequest || getContext().project !== reqProject) return;
      if (result?.catalog) syncFromCatalogPayload(result.catalog, { detectChanges: false });
      if (reason) {
        setCatalogStatus(`Cópia criada: ${result?.title || result?.scene_id}. Rascunho atual no monitor foi preservado.`);
        dialogBusy = false;
        await loadCatalog({ offset: 0, append: false, keepStatus: true });
        return;
      }
      if (dialog.open) dialog.close();
      await onDuplicate({ scene_id: item.scene_id, base_revision: item.head_revision, result });
    } catch (error) {
      if (disposed || req !== catalogRequest || getContext().project !== reqProject) return;
      if (isTimeoutError(error)) {
        if (dialog.open) dialog.close();
        await onDuplicate({
          scene_id: item.scene_id,
          base_revision: item.head_revision,
          timedOut: true,
          copyRequest,
          etagBefore,
        });
        return;
      }
      setCatalogStatus(error.message, true);
    } finally {
      if (!disposed && req === catalogRequest) {
        dialogBusy = false;
        renderDialog();
      }
    }
  }

  async function switchWithGuard(action) {
    const ctx = getContext();
    const reason = ctx.draftReason();
    if (reason) {
      setStatus(reason, true, { draftGuard: true });
      syncToolbar();
      return false;
    }
    setStatus('');
    try {
      await action();
      return true;
    } catch (error) {
      if (!disposed) {
        setStatus(error.message, true);
        syncToolbar();
      }
      return false;
    }
  }

  select.addEventListener('change', () => {
    const value = select.value;
    const ctx = getContext();
    if (!value) return;
    if (value === '__new__') {
      if (!ctx.pendingNewScene) void switchWithGuard(() => onNewScene());
      return;
    }
    if (!ctx.pendingNewScene && value === ctx.sceneId) return;
    void switchWithGuard(() => onSelectScene(value));
  });

  newButton.addEventListener('click', () => {
    void switchWithGuard(() => onNewScene());
  });

  duplicateButton.addEventListener('click', () => {
    const ctx = getContext();
    if (!ctx.sceneId || !ctx.revision) return;
    void switchWithGuard(() => onDuplicate({ scene_id: ctx.sceneId, base_revision: ctx.revision }));
  });

  manageButton.addEventListener('click', () => {
    editingRenameId = null;
    renameDraft = '';
    setCatalogStatus('');
    if (!dialog.open) {
      reviewTarget = monitorTarget(getContext());
      dialog.showModal();
    }
    void loadCatalog({ offset: 0, append: false });
  });

  includeArchivedInput.addEventListener('change', () => {
    dialogIncludeArchived = includeArchivedInput.checked;
    editingRenameId = null;
    void loadCatalog({ offset: 0, append: false });
  });

  refreshButton.addEventListener('click', () => {
    editingRenameId = null;
    void loadCatalog({ offset: 0, append: false });
  });

  loadMoreButton.addEventListener('click', () => {
    if (dialogNextOffset === null) return;
    void loadCatalog({ offset: dialogNextOffset, append: true });
  });

  closeButton.addEventListener('click', () => {
    if (dialog.open) dialog.close();
  });

  dialog.addEventListener('close', () => {
    catalogRequest += 1;
    dialogBusy = false;
    editingRenameId = null;
    renameDraft = '';
  });

  noticeOpen.addEventListener('click', () => {
    const target = notice?.sceneId;
    if (!target) return;
    void switchWithGuard(async () => {
      notice = null;
      syncToolbar();
      await onSelectScene(target);
    });
  });

  noticeDismiss.addEventListener('click', () => {
    notice = null;
    syncToolbar();
  });

  return {
    get activeScenes() { return activeScenes; },
    get knownIds() { return knownIds; },
    get version() { return catalogVersion; },
    get etag() { return scenesEtag; },
    get archivedCount() { return archivedCount; },
    titleFor: titleForScene,
    setStatus,
    clearNotice() {
      notice = null;
      syncToolbar();
    },
    findNewSceneId(previousIds, state) {
      if (state?.scene_id && !previousIds.has(state.scene_id)) return state.scene_id;
      const list = Array.isArray(state?.scenes) ? state.scenes : [];
      const created = list.find(item => item?.scene_id && !previousIds.has(item.scene_id));
      return created?.scene_id ?? null;
    },
    update(payload) {
      syncFromCatalogPayload(payload, { detectChanges: true });
    },
    refresh: syncToolbar,
    reset() {
      catalogRequest += 1;
      activeScenes = [];
      scenesTruncated = false;
      archivedCount = 0;
      catalogVersion = 0;
      scenesEtag = '';
      knownHeads = new Map();
      knownIds = new Set();
      notice = null;
      dialogEntries = [];
      dialogNextOffset = null;
      dialogTotal = 0;
      dialogVersion = 0;
      dialogIncludeArchived = false;
      dialogBusy = false;
      editingRenameId = null;
      renameDraft = '';
      setStatus('');
      setCatalogStatus('');
      if (dialog.open) dialog.close();
      syncToolbar();
    },
    dispose() {
      disposed = true;
      catalogRequest += 1;
      if (dialog.open) dialog.close();
      onSyncControls?.();
    },
  };
}
