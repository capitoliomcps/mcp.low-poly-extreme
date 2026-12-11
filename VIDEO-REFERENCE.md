# Referência do vídeo low poly

`lowpoly.mp4` é um reel vertical de cerca de 1min08s. Ele compara trechos de uma perseguição em 3D facetado com versões realistas e mostra como o autor monta o vídeo low poly usado como referência. Os tempos desta página localizam os textos no reel. Os tempos no prompt descrevem a duração da cena que o autor pediu.

## Textos em tela

| Tempo no reel | Texto exibido e contexto |
| --- | --- |
| 00:00–00:14 | “WAIT FOR THE TUTORIAL”. A montagem compara câmera, trajetória da moto e tráfego em duas versões. Uma ficha do piloto mostra vistas de frente, de costas e um close. |
| 00:17–00:18 | “MADE WITH ZERO 3D SOFTWARE” e “PURE HTML + CSS”. O cartão `scene.html` ilustra `<div class="rider">`, `.bike{ transform: rotateY(12deg) }` e `.cam{ animation: chase 15s }`. |
| 00:22–00:26 | “SAVE THIS REEL” e “the full process, step by step”. |
| 00:27–00:30 | “STEP 1 · CLAUDE” e “MAKE A FOLDER”. A legenda diz “create a folder and select it”. |
| 00:30–00:33 | “STEP 2 · PROMPT” e “HTML + THREE.JS”. O texto começa com “Use HTML and CSS with ThreeJs to create this scene -”. |
| 00:34–00:40 | “STEP 3 · ITERATE” e “ASK FOR CHANGES”. O prompt continua rolando. A legenda diz “Change the camera angle,”. |
| 00:41–00:45 | “TWEAK ANYTHING”, seguido de “CHARACTER POSITION”, “LIGHTING” e “ACTION SCENE”. Os exemplos aparecem como “CHARACTER · MOVED”, “LIGHTING · GOLDEN HOUR” e “ACTION · RAMP JUMP”. |
| 00:46–00:47 | “NO CODE NEEDED” e “JUST PROMPT”. A revisão digitada é `bigger jump, golden-hour light`. |
| 00:48–00:52 | “SCENE FINAL?”, seguido de “STEP 4 · FFMPEG” e “HTML → VIDEO”. O comando mostrado é `ffmpeg -i frames/%04d.png scene.mp4`. |
| 00:55–01:02 | O autor mostra uma etapa posterior que combina a referência do personagem, o vídeo low poly e um prompt para obter o acabamento realista. |
| 01:04–01:07 | “FREE GUIDE”, “WANT THE GUIDE?” e “Comment ‘MAGI’”. É a chamada promocional do autor. |

O cartão “PURE HTML + CSS” é a apresentação inicial. O passo de criação explicita Three.js. O comando do FFmpeg recebe uma sequência de imagens já capturadas do navegador. A captura dos quadros precede a codificação.

## Trechos legíveis do prompt de cena

O cabeçalho é “ULTRA-PHOTOREALISTIC CINEMATIC VFX | 15-SECOND INSANE CITY STREET ESCAPE”. No começo do prompt, em torno de 00:30–00:32, aparecem estas frases:

> Exactly 15 seconds. ONE continuous, uninterrupted take. Fixed 24mm cinematic IMAX lens. EIGHT seamlessly connected camera trajectories. NO cuts, zooms, teleportation, or camera resets.

> SIX spectacular, near-impossible escapes at EXACTLY 2.00, 4.00, 6.00, 8.00, 10.00, and 12.00 seconds.

> GLOBAL 25% SPEED ONLY during: 1.85–2.15s | 3.85–4.15s | 5.85–6.15s | 7.85–8.15s | 9.85–10.15s | 11.85–12.15s

> Everything else runs at FULL SPEED. All timings refer to FINAL SCREEN TIME. Slow motion affects the entire scene uniformly.

O prompt pede que a moto já esteja em movimento no primeiro quadro. A rota atravessa seis obstáculos em ordem, um ônibus e um táxi, a porta de um furgão e uma scooter, um andaime, dois autorriquixás, um carrinho de feira e uma vala de obra. A cena termina aos 15,00 s, com a moto ainda avançando pelo viaduto enquanto a câmera sobe.

No bloco “ABSOLUTE CONTINUITY RULES”, legível em torno de 00:38–00:39, o texto fixa uma moto, um piloto e duas rodas anelares alinhadas. A moto preserva a carenagem marfim, o maquinário escuro aparente, o banco preto e os acentos âmbar. A “CHARACTER SHEET” fixa identidade, proporções, armadura e capacete. O texto exige que as janelas de desaceleração afetem a moto, o piloto, os veículos, os pedestres, os objetos do ambiente e a câmera por igual. O reel mostra comparações editadas. A duração exata, a continuidade e a sincronização são exigências do prompt exibido.

## Aplicação ao LOW POLY DIRECTOR

O escopo é a referência 3D low poly local. O MCP guarda os objetos, câmera, luz, duração, quadros-chave e janelas de velocidade em uma especificação editável. HTML e CSS apresentam a cena gerada em Three.js. A exportação captura cada quadro no tempo definido e usa FFmpeg para montar o MP4 na taxa configurada.

O exemplo [`urban-take.json`](examples/urban-take.json) usa a técnica em uma cena original de 7 segundos e 24 fps, com uma moto âmbar, dois carros, mudança de faixa e uma câmera que passa da traseira para a lateral e termina subindo à frente. Uma janela de desaceleração acompanha a travessia da faixa. Os textos e comandos do reel estão transcritos como material de análise. O exemplo e o fluxo de exportação são locais.
