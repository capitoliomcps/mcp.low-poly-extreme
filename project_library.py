"""Immutable per-project object versions. Renderers use the embedded instance only."""
import asyncio
import json
import os
import tempfile
from typing import Annotated

from mcp.types import ToolAnnotations
from pydantic import Field

from projects import project_lock
from scene_spec import Position, Revision, SceneObject, Slug

Version = Annotated[int, Field(strict=True, ge=1)]
LOCAL = {'id', 'project_asset', 'location', 'rotation_z', 'pitch', 'roll', 'keyframes', 'interpolation', 'captured_walk'}


def definition(obj):
    data = SceneObject.model_validate(obj).model_dump(mode='json', exclude=LOCAL)
    if (data.get('actor') or {}).get('seat_exit'):
        raise ValueError('Sitting_Exit depende das superfícies da cena. Remova o vínculo antes de publicar o ator.')
    if data.get('articulations'):
        raise ValueError('Publique um objeto sem articulações vinculadas à cena.')
    return data


def register(mcp, api):
    read = ToolAnnotations(readOnlyHint=True, openWorldHint=False)
    write = ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False)

    def folder(project, asset_id):
        return api.workspace_path(project, '.project-assets', asset_id)

    def latest(path):
        return max((int(f.stem) for f in path.glob('*.json') if f.stem.isdecimal()), default=0)

    def load(project, asset_id, version):
        path = api.workspace_path(project, '.project-assets', asset_id, f'{version}.json')
        if not path.is_file():
            raise api.Refusal('Versão ausente na biblioteca deste projeto.')
        return json.loads(path.read_text(encoding='utf8'))

    @mcp.tool(meta={"ui": {"visibility": ["model", "app"]}}, annotations=read)
    def list_low_poly_project_assets(project: Slug) -> dict:
        """Lista os elementos compartilhados e a última versão de cada um."""
        root = api.workspace_path(project, '.project-assets')
        assets = []
        for path in sorted(root.glob('*')):
            if path.is_symlink() or not path.is_dir():
                continue
            version = latest(path)
            if version:
                item = load(project, path.name, version)
                assets.append({'asset_id': path.name, 'version': version, 'kind': item['definition']['kind']})
        return {'project': project, 'assets': assets}

    @mcp.tool(meta={"ui": {"visibility": ["model", "app"]}}, annotations=read)
    def get_low_poly_project_asset(project: Slug, asset_id: Slug, version: Version) -> dict:
        """Consulta a definição e a origem de uma versão fixa da biblioteca."""
        return load(project, asset_id, version)

    @mcp.tool(meta={"ui": {"visibility": ["model", "app"]}}, annotations=write)
    def publish_low_poly_project_asset(project: Slug, scene_id: Slug, revision: Revision,
                                       object_id: Slug, asset_id: Slug, expected_version: Version | None = None) -> dict:
        """Publica objeto da revisão sem deslocamento nem trajetória. Para atualizar informe a versão atual.
        Não altera cenas. Personagens mantêm a configuração de atuação do objeto de origem."""
        scene = api.read_json(api.revision_path(project, scene_id, revision) / 'scene.json')
        obj = next((o for o in scene['objects'] if o['id'] == object_id), None)
        if not obj:
            raise api.Refusal('Objeto ausente na revisão indicada.')
        try:
            data = definition(obj)
        except ValueError as exc:
            raise api.Refusal(str(exc)) from exc
        with project_lock(api.workspace()):
            path = folder(project, asset_id)
            head = latest(path)
            if head != (expected_version or 0):
                raise api.Refusal('A versão da biblioteca mudou. Consulte a lista antes de publicar.')
            if head:
                previous = load(project, asset_id, head)
                if previous['definition'] == data:
                    return previous
                if previous['definition']['kind'] != data['kind']:
                    raise api.Refusal('Use outro identificador para um tipo diferente.')
            record = dict(asset_id=asset_id, version=head+1, definition=data,
                          source=dict(scene_id=scene_id, revision=revision, object_id=object_id))
            path.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=path, mode='w', delete=False) as tmp:
                json.dump(record, tmp, allow_nan=False)
            os.replace(tmp.name, path / f'{head+1}.json')
            return record

    def current(project, scene_id, base_revision):
        path = api.revision_path(project, scene_id, base_revision)
        if api.latest_revision(project, scene_id) != path:
            raise api.Refusal('A cena recebeu outra revisão. Confira a edição antes de aplicar.')
        return api.read_json(path / 'scene.json')

    @mcp.tool(meta={"ui": {"visibility": ["model", "app"]}}, annotations=write)
    async def update_low_poly_project_instance(project: Slug, scene_id: Slug, base_revision: Revision,
                                               object_id: Slug, version: Version) -> dict:
        """Adota uma versão em uma única instância. Mantém transformações e alterações locais sem conflito."""
        data = current(project, scene_id, base_revision)
        obj = next((o for o in data['objects'] if o['id'] == object_id), None)
        pin = obj and obj.get('project_asset')
        if not pin:
            raise api.Refusal('Escolha uma instância da biblioteca.')
        old = load(project, pin['asset_id'], pin['version'])['definition']
        new = load(project, pin['asset_id'], version)['definition']
        local = definition(obj)
        if local['kind'] != new['kind']:
            raise api.Refusal('O tipo local mudou. Insira uma nova instância.')
        if version == pin['version']:
            return {'scene_id': scene_id, 'revision': base_revision, 'unchanged': True}
        for key in sorted(old.keys() | new.keys()):
            if old.get(key) == new.get(key):
                continue
            if local.get(key) != old.get(key) and local.get(key) != new.get(key):
                raise api.Refusal(f'Conflito no campo {key}. Confira a alteração local.')
            if key in new:
                obj[key] = new[key]
            else:
                obj.pop(key, None)
        pin['version'] = version
        return await asyncio.to_thread(api.build_revision, project, scene_id, api.validated_scene(data),
                                       base_revision, require_current=True)

    @mcp.tool(meta={"ui": {"visibility": ["model", "app"]}}, annotations=write)
    async def insert_low_poly_project_asset(project: Slug, asset_id: Slug, version: Version,
                                            scene_id: Slug, base_revision: Revision,
                                            object_id: Slug, location: Position) -> dict:
        """Insere uma cópia independente com ID livre e versão explícita. Não substitui objetos existentes."""
        item = load(project, asset_id, version)
        data = current(project, scene_id, base_revision)
        ids = {o['id'] for o in data['objects']}
        if object_id in ids:
            raise api.Refusal('Esse ID já existe na cena. Escolha outro para a nova instância.')
        data['objects'].append(dict(item['definition'], id=object_id, location=location,
                                    project_asset=dict(asset_id=asset_id, version=version)))
        spec, new = api.prepare_insertions(api.validated_scene(data), ids)
        pending = await asyncio.to_thread(api.stage_appearance_choice, project, scene_id, spec, new, base_revision, None)
        if pending:
            return pending
        return await asyncio.to_thread(api.build_revision, project, scene_id, spec, base_revision, require_current=True)
