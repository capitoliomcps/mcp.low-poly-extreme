import json
import asyncio
import pytest
import server
from scene_spec import SceneSpec


def call(action, **kwargs):
    response = asyncio.run(server.mcp.call_tool(action, kwargs))
    return response.structured_content or json.loads(response.content[0].text)


@pytest.mark.parametrize('compact', ['0','1'])
def test_versioned_instances(tmp_path, monkeypatch, compact):
    monkeypatch.setenv('LOW_POLY_WORKSPACE_DIR', str(tmp_path))
    monkeypatch.setenv('LOW_POLY_COMPACT_HISTORY', compact)
    def create(name, color):
        spec = SceneSpec(name=name, insertion_appearance='color',
                         objects=[dict(id='original', kind='cube', color=color, location=[5,0,0])])
        return asyncio.run(server.create_low_poly_scene(spec))
    a = create('origem', '#aaaaaa')
    b = create('destino', '#ffffff')
    def publish(scene, **kw):
        return call('publish_low_poly_project_asset', project='default', asset_id='modelo',
                    object_id='original', scene_id=scene['scene_id'], revision=scene['revision'], **kw)
    assert publish(a)['version'] == 1
    assert publish(a, expected_version=1)['version'] == 1
    assert publish(b, expected_version=1)['version'] == 2
    with pytest.raises(Exception, match='biblioteca mudou'):
        publish(a, expected_version=1)
    assert call('list_low_poly_project_assets', project='outro')['assets'] == []
    assert call('list_low_poly_project_assets', project='default')['assets'][0]['version'] == 2
    def insert(base, name, version):
        return call('insert_low_poly_project_asset', project='default', asset_id='modelo',
                    version=version, object_id=name, location=[1,2,3],
                    scene_id=b['scene_id'], base_revision=base['revision'])
    one = insert(b, 'um', 1)
    with pytest.raises(Exception, match='já existe'):
        insert(one, 'um', 2)
    two = insert(one, 'dois', 2)
    def objects(scene):
        return server.get_low_poly_scene(scene['scene_id'],scene['revision'])['scene']['objects']
    assert len(objects(a)) == len(objects(b)) == 1
    assert len(objects(one)) == 2
    _, first, second = objects(two)
    assert first['project_asset'] == {'asset_id':'modelo','version':1}
    assert first['location'] == [1,2,3]
    assert (first['color'],second['color']) == ('#aaaaaa','#ffffff')
    with pytest.raises(Exception, match='outra revisão'):
        insert(one, 'tres', 1)
    def adopt(base):
        return call('update_low_poly_project_instance', project='default', scene_id=b['scene_id'],
                    base_revision=base['revision'], object_id='um', version=2)
    upgraded = adopt(two)
    assert objects(upgraded)[1]['color'] == '#ffffff'
    assert objects(upgraded)[1]['location'] == [1,2,3]
    assert objects(two)[1]['color'] == '#aaaaaa'
    assert adopt(upgraded)['unchanged']
    three = publish(a, expected_version=2)
    assert three['version'] == 3
    edited = asyncio.run(server.revise_low_poly_scene(
        b['scene_id'], upgraded['revision'],
        upsert_objects=[server.ObjectChanges(id='um', color='#abcdef')]))
    with pytest.raises(Exception, match='Conflito no campo color'):
        call('update_low_poly_project_instance', project='default', scene_id=b['scene_id'],
             base_revision=edited['revision'], object_id='um', version=3)
    assert objects(edited)[1]['color'] == '#abcdef'
