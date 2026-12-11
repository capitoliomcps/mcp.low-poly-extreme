# Body-kun no visor low poly

As duas malhas de exibição derivam da biblioteca Body-kun do `PREVIS-DIRECTOR/character_library` (`male/BK02_azul.glb` e `female/BK02_azul.glb`), limpas sem os conectores pontiagudos de articulação em `LOW-POLY-EXTREME/assets/bodykun_clean/` (`bodykun_bodychan_clean.blend`, SHA-256 `62402c9a3a2dc9de182f5f9817363ef9e9da1cb5437fda7be83ab4d5e9e5b29f`). Cada arquivo reduzido mantém ~6.900 triângulos da anatomia limpa correspondente, o esqueleto completo de 63 ossos (54 deformadores ativos, incluindo 3 ossos por dedo), as matrizes de ligação idênticas (`inverseBindMatrices`) e os pesos normalizados dos vértices. A redução de faces usa o Meshopt Simplifier distribuído com Three.js considerando posição, normal e continuidade de pesos do rig.

| Arquivo no visor | Malha limpa de origem (`LOW-POLY-EXTREME/assets/bodykun_clean/`) | SHA-256 da origem limpa | Origem base em `PREVIS-DIRECTOR/character_library` | Malha reduzida |
| --- | --- | --- | --- | --- |
| `body-kun-male.glb` | `bodykun_homem_clean.glb` | `8d69c8bf9b31fa3778601cc8303898b36732c79f5b66cf91955f273740f7d68e` | `male/BK02_azul.glb` (`45d8ee2137f64b4fbd0557cdc106c3f12b3e6a708a1a1d2d26f596191cab5a98`) | 6.899 tris / 3.602 verts |
| `body-kun-female.glb` | `bodychan_mulher_clean.glb` | `7d3c9b56b7aa919c2b3df86360b59a9a4ee50bb3074af7f7510be438b37197ab` | `female/BK02_azul.glb` (`514a5b1c0c7511a8a6f538578f07a91a255e3a4e0fdc4bfc31a38c4862e28bae`) | 6.897 tris / 3.664 verts |

O visor carrega o GLB no navegador. O piloto usa o rig para assentar no selim, apoiar os pés e fechar os dedos no guidão. Capacete e proteções são acessórios facetados presos aos ossos. Os personagens de pé, sentados, em marcha/corrida UAL e no transporte com física reutilizam exatamente essas duas anatomias sem conectores pontiagudos.
