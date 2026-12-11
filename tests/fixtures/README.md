# Fixtures de curva Bézier

- `bezier-oracle.json`: referência independente do Codex (`revisao/07/oracle/oracle.py`): cúbica analítica, Simpson adaptativo com 1e-10 m e inversão por bisseção. Não usa código do projeto.
- `bezier-legacy-*.json`, `bezier-authored-*.json`: cenas sem Bézier e as amostras do motor capturadas **antes** desta entrega. O motor novo precisa reproduzi-las exatamente.
