# Historial de cambios de Prisma Agent

Sólo para el equipo: **no se empaqueta en el ejecutable** (`build.sh` sólo copia `package.json`, `bin/` y `src/`) ni se
muestra en la web. Lo que ven las computadoras es el *changelog* que se escribe al publicar cada versión en Prisma
(Administración → Prisma Agent → Versiones). Acá va el detalle para nosotros.

## Cómo se numera

- **Reinicio del 29/12/2026**: la numeración vuelve a empezar en **1.0.0** (código que venía como 1.0.2, más el log por impresora). Se borran las versiones publicadas en Prisma; las entradas 1.0.1 y 1.0.2 de abajo quedan sólo como historia.
- Serie **1.0.x**, sumando de a un patch. El 23/12/2026 se reinició la numeración: el código que venía como 1.1.55 pasó a ser la **1.0.0** (se borraron las versiones y los tags anteriores; el servidor ya no exige 1.1.x para ninguna función).
- **Las betas siguen la numeración de producción**: la próxima beta es siempre **mayor que la versión de la rama
  `production`** (la Estable) y que cualquier versión ya publicada; nunca se repite un número. Al promover una beta a
  Estable es la misma versión (no se vuelve a armar), y `production` queda igual a lo promovido.
- `development` = canal Beta · `production` = canal Estable. Proceso completo: skill `prism-agent-release` (repo de Prisma 3D,
  `.agents/skills/`).
- Una entrada por versión, la más nueva arriba. Formato: `## X.Y.Z (canal) — AAAA-MM-DD`.



## 1.0.0 (beta) — 2026-12-29

Reinicio de numeración (ver arriba). Incluye todo lo de las 1.0.1 y 1.0.2 más:
- Log por impresora (`src/printer-log.js`): un archivo por día en `<config>/printer-logs/<id>/AAAA-MM-DD.log`, que se queda en la computadora (no se sube solo). Guarda las líneas del log del servicio que nombran a la impresora (`«nombre»`) y lo que se anota con `writePrinterLog` (comandos del puente que fallan o terminan). Se borran los días con más de 14 y cada día se corta en 2 MB. Gancho `onLogLine` en `src/log.js`; `registerPrinters` en cada sincronización del puente. El taller pide el día desde la ficha de la impresora (Ver log).

## 1.0.2 (beta) — 2026-12-28

Impresoras de otras marcas (BETA), todo por el agente. Probado SOLO contra simuladores (`spikes/mock-printers.mjs`), ningún equipo real todavía.
- Drivers en `src/bridge/drivers/`: `octoprint`, `moonraker` (Snapmaker U1), `flashforge` (HTTP 8898 y texto 8899) y `creality` (websocket local 9999, CFS); simulador con `HEXPRINT_BRIDGE_SIMULATE=1`. Enlace por driver en `driver-link.js`.
- Comandos del puente: `driver.probe` (probar conexión), `driver.appkey` (clave de OctoPrint), `driver.control` (pausar, reanudar, cancelar), `driver.upload` (bajar el G-code del server y subirlo a la impresora, con o sin empezar), `driver.slot` (escribir el material de una ranura de la CFS), `driver.discover` (buscar impresoras en la red).
- Telemetría normalizada con capas y tiempo restante (metadatos de Moonraker, plugin de capas de OctoPrint, estimado de FlashForge) y ranuras de filamento.
- Cámara: foto por segundo desde OctoPrint, Moonraker, FlashForge y Creality (MJPEG en el 8080). Las Creality con WebRTC usan `werift` (dependencia nueva) y `ffmpeg` del sistema (opcional: sin él avisa qué instalar); se cierra sola a los 30 s sin pedidos.
- Arreglo: `camera.watch` y los comandos de control llegaban solo a las Bambu («Esa impresora no es de este puente»); `camera.watch` ya no exige la lectura de estado en las de otras marcas (fallaba al arrancar).
- Sin confirmar con equipo real: ruta del G-code subido a Creality, `boxId` y presión de `modifyMaterial`, formato HTTP del 8898 de FlashForge, códec de la cámara WebRTC.

## 1.0.1 (beta) — 2026-12-26

- Arreglo: el monitor de impresoras a veces mostraba "sin AMS" por unos segundos mientras se cargaba un filamento. La impresora manda avisos parciales y el agente los reemplazaba en vez de sumarlos. Ahora los suma y la lista de unidades se mantiene.

## 1.0.0 (beta) — 2026-12-23

Reinicio de la numeración (el código es el de la 1.1.55, más la pantalla nueva con rail, la bienvenida como asistente y la paleta HexPrint).
- Las computadoras con una versión mayor vuelven solas a esta (el servidor la marca como obligatoria al publicarla).
- Antes de publicar: en Super Admin, Agente, Borrar todas las versiones; y borrar los tags viejos del repo.

## 1.1.55 (beta) — 2026-12-17

- **Puente: acepta `upgrade.start`.** `validatePayload` suma la raíz `upgrade`, pero sólo el comando `start` del módulo `ota`, solo (sin otras raíces), con versión `NN.NN.NN.NN` y un `.zip` de la CDN oficial de Bambu (`public-cdn.bblmw.com` / `upgrade-file.bambulab.com`, ruta `/upgrade/device/….zip`, https) o un `.zip` de la tarjeta SD (`ftp:///nombre.zip`). Es el experimento `bambu:firmware-install` del server; lo demás de `upgrade` (confirmaciones, `ams`, etc.) se sigue rechazando.

## 1.1.54 (beta) — 2026-12-17

- **Puente: firmware directo de la CDN de Bambu.** `ftp.put` acepta `cdn: {url}` (sólo `public-cdn.bblmw.com` y `upgrade-file.bambulab.com`, ruta `/upgrade/device/….zip`, sin seguir redirecciones): el agente baja el `.zip` y lo sube por FTPS sin pasar por el server. Informa la capacidad `cdn_direct`.
- **No actualizarse en medio de una impresión.** `applyUpdate` (y la pregunta de `maybeUpdate`) esperan mientras alguna impresora del puente esté imprimiendo, preparando o en pausa (`Bridge.printingNow()`); vale también para actualizaciones obligatorias y para «Actualizar ahora». Avisa en el log cada 10 min mientras espera.

## 1.1.53 (beta) — 2026-12-17

- **Puente: versión de firmware.** `src/bridge/mqtt-link.js` pide `get_version` al conectar y cada 6 h, lee el módulo `ota` de
  `info.module[]` (`sw_ver`) y lo guarda en `firmware`. `summary()` lo suma y viaja al server en `info.printers[].firmware`
  junto a cada reporte o latido; `BridgeController::touch()` lo guarda en `printers.firmware_version`.

## 1.1.52 (beta) — 2026-12-16

- Popup/menú/anillo: muestran los envíos a impresora en curso (`sends` de `GET /commands`: bajando al puente, subiendo, pidiendo el inicio) desde que se toca Imprimir, con título, etapa, MB y barra; tocar la fila abre el trabajo (`send:ID`). Mientras hay un envío se consulta cada 2 s (`SENDING_EVERY_MS`) en vez de cada 10 s. Requiere el server con `AgentPrintStatus::sends()` desplegado.
- Título de la impresión: `PrintStatus.update` ya no reutiliza el título guardado de la impresora en una impresión en curso (mostraba el de la anterior); sólo lo conserva para el aviso de fin. El server nombra "Trabajo sin importar · archivo" a lo que no tiene modelo del catálogo.

## 1.1.51 (beta) — 2026-12-14

- macOS: esquinas redondeadas con máscara estirable en la píldora, el popup y la ventanita (sin puntas en la sombra). Había tirado abajo el ícono en 1.1.48 porque en JXA `NSImageResizingModeStretch` vale 0; el modo estirar es 1 (`roundedMask`).
- macOS: «Actualizado a la…» y otros avisos cortos que salen al arrancar esperan a tener estado (`pendingNotices`) y salen como píldora; si nadie la arma en 8 s, por la ventanita.
- macOS: la tarjeta de Drive revisando usa un icono de sincronizar (no la flecha de subir) y dice «Buscando cambios…» mientras no vio archivos.
- macOS: el pie del popup de impresiones muestra el usuario conectado (avatar con iniciales, nombre, taller y computadora); Monitor y Ajustes pasan a ser iconos.
- Incluye 1.1.48 a 1.1.50 (píldoras para avisos cortos, X con hover, descartar error en la impresora, textos de Drive).

## 1.1.50 (beta) — 2026-12-14

- Texto de la revisión de Drive: «Verificando la carpeta… N archivos verificados» (`drive.scanning`).
- Contiene todo lo de 1.1.48 y 1.1.49 (que arregla el ícono de macOS): al promover a Estable llega todo junto.

## 1.1.49 (beta) — 2026-12-14

- Arregla la 1.1.48 en macOS: el auxiliar del ícono caía al arrancar (`image returned from _cornerMask must have a resizing mode of NSImageResizingModeStretch`) por la máscara de imagen (`maskImage`) de la píldora, el popup y la ventanita. Vuelve el redondeo por layer (`cornerRadius` + `masksToBounds`); la sombra se sigue recalculando con `invalidateShadow`.
- Lección: probar el auxiliar de macOS antes de publicar (extraer `MAC_SCRIPT` y correrlo con `osascript -l JavaScript`).

## 1.1.48 (beta) — 2026-12-14

- macOS: los avisos cortos (`notify()` sin botones ni foto, título ≤ 30 y texto ≤ 42 caracteres) salen como píldora (`PrintStatus.showNotice`, `setNoticeSink` registrado en run.js y en la demo); los largos o con botones siguen en la ventanita.
- macOS: la X de la píldora es un botón redondo que aparece sólo con el mouse encima (chequeo en cada tick). Máscara de imagen en lugar de layer con `cornerRadius` en la píldora, el popup de impresiones y la ventanita vieja (`roundedMask`, sin puntas en la sombra).
- Error de impresión: tocar o cerrar la píldora lo marca como visto (`PrintStatus.acknowledge`) y el ícono vuelve a lo normal hasta que la impresora cambie de estado. La X además llama a `POST /prints/{id}/clear-error` (MQTT `clean_print_error` + `uiop`, servidor ≥ commit 91e796cf).
- Demo: escenarios `notices` y `print`; la demo por terminal arma su propio estado de píldoras.
- Windows y Linux: sin cambios.

## 1.1.47 (beta) — 2026-12-14

- macOS: «Hay una versión nueva» ya no abre un diálogo con botones: es una píldora del ícono (`PrintStatus.showUpdateAvailable`, 10 min) que al tocarla actualiza (acción `update`). Se anuncia una vez por versión (snooze de 24 h); «Buscar actualizaciones» del menú actualiza directo.
- macOS: la actualización se ve como una subida: anillo del ícono, píldora y tarjeta en el popup (fase `update` de las tarjetas, símbolo `arrow.down.circle`), con MB bajados, tiempo restante, «Verificando la descarga» y «Reiniciando». Si falla, la tarjeta se va y sale el aviso de error.
- Inicio de la pantalla local: el aviso ya no repite la URL del taller.
- Windows y Linux: sin cambios (siguen con la ventanita y el diálogo de antes).

## 1.1.46 (beta) — 2026-12-14

- macOS: el avance de Drive se ve como una impresión (anillo del ícono, píldora y tarjeta en el popup) en vez de la ventanita aparte.
- macOS: mientras se verifica un archivo subido, la tarjeta, la fila del popup y el ícono de la barra muestran una lupa (`magnifyingglass` / `doc.text.magnifyingglass`) en vez de la flecha de subida.
- macOS: la ventanita de avisos parte el texto en renglones (hasta 5) y crece hacia abajo en vez de cortarlo con «…» (`measureText` / `applyHeight` en `progress-ui.js`).
- Un 3MF sin G-code (proyecto sin slicear) se avisa con título propio, «El archivo no está sliceado», y con qué hacer. Se reconoce por el texto del error del servidor.
- Windows y Linux (popup con tarjetas, anillo y píldora) quedan fuera de esta versión: siguen en la rama `ui-windows`.

## 1.1.45 (beta) — 2026-12-14

- **Popup de impresiones: cancelada a propósito.** El servidor (`AgentPrintStatus`) ahora manda `cancelled` y `reason` por cada impresión. Una impresión con `status: error` y
  `cancelled: true` (códigos de Bambu `0300400C` y `0500400E`, «La tarea ha sido cancelada») se muestra como `cancelled`: tarjeta gris con ✕, subtítulo «{impresora} · cancelada», 10 s, y no cuenta como problema
  (no dispara el aviso de error). Nueva clave `print.cancelled` en es/en.
- **Falla real: motivo en el subtítulo.** Con `status: error` y `reason`, el subtítulo es «{impresora} · {motivo}» (el servidor lo manda cortado a 90 caracteres) en vez del genérico «se detuvo por un problema».
- Un servidor viejo no manda los campos nuevos y el agente se comporta como antes; un agente viejo ignora los campos nuevos.
- Rutas de docs actualizadas en README y mensajes (`docs/agente/…`, por la reorganización de `docs/` del server). Sin cambios en `helpers/macos` (no hay que recompilar PrismaNotify).

## 1.1.44 (beta) — 2026-12-13

- macOS: los avisos del server (terminó, falló o se canceló una impresión; "¿apago el enchufe?") salen como tarjeta del agente con anillo e icono, foto y hasta dos botones (`showMessage` con `actions`, `icon`, `durationMs`; `run.js` `showAlertCard`). Los botones `api` sin campo de texto responden por RESPONSES_DIR + `drainAlertResponses`; sólo los que piden texto (rechazar con motivo) siguen como notificación nativa. El resultado de la respuesta también sale como tarjeta.
- Apagar / Mantener encendida (antes Apagar ya / No apagar / Ver impresoras). Fin de impresión: Ver impresión y, si hay otro trabajo planificado en la cola de la impresora, Ver próximo trabajo (sin Ver monitor).
- La etapa que informa la impresora (`stage`: calibrando, calentando, cambiando filamento…) va en el subtítulo de la fila y de la píldora.
- Popup: Ajustes sólo con el icono (tooltip); el botón del monitor pasa a Ver cola (abre `/print-jobs/queue`).
- Subida de un archivo (macOS): al quedar lista la tarjeta se queda unos segundos en verde en lugar del aviso viejo.

## 1.1.43 (beta) — 2026-12-13

- Arreglo del cierre del auxiliar de macOS al abrir el popup (visto en macOS 27.2: `Tray helper killed (SIGKILL)` justo después de `popup: render start`). La línea separadora del popup asignaba `$.NSColor.separatorColor.CGColor` a un layer; el `CGColor` de un color del sistema con alfa mata el proceso en algunas versiones. Ahora es un `NSBox` con `fillColor`: ya no queda ningún `CGColor` en el auxiliar.
- Marcas en `tray-helper.log` por etapa del armado del popup (`header`, `header done`, `rows done`, `render end`): si vuelve a caer, la última dice en qué paso.

## 1.1.42 (beta) — 2026-12-12

- macOS: los avisos que sólo abren una pantalla (terminó, falló, se canceló una impresión) salen en la ventanita del agente, con la foto grande, igual que el avance. Los que piden responder (aprobar, rechazar, apagar un enchufe) siguen en el centro de notificaciones; y si el auxiliar de la bandeja no está vivo (`popupAlive()`), todos vuelven a él.
- El anillo de una impresión en curso pasa de amarillo a verde a medida que avanza (arranca el cambio al 40% y llega a verde pleno al 95%): en el popup, en el ícono de la barra y en la tarjeta del aviso. Pausada, con error y las subidas no cambian de color.

## 1.1.41 (beta) — 2026-12-12

Diagnóstico de dos fallas que se vieron en otra Mac. Sin cambios de comportamiento.

- Foto de la impresión: si el servidor no la devuelve, el log dice por qué (`Could not download the print photo: HTTP 404 (motivo)`). El servidor responde JSON con `message` (sin permiso, no hay impresión en curso, la impresión no tiene imagen). Requiere el servidor actualizado para ver el motivo; con uno viejo queda el HTTP 404 pelado.
- Auxiliar de macOS (bandeja): cuando cae, el agente copia al log normal las últimas líneas de `tray-helper.log`, cuántos segundos vivió y el sistema (`darwin` + versión). Y el auxiliar anota `helper started` y `popup: render start/end`, para saber hasta dónde llegó cuando macOS lo mata con SIGKILL (que no deja ningún error).

## 1.1.40 (beta) — 2026-12-12

Requiere el servidor con `GET /prints/{id}/thumb` (foto de la placa); sin él, las tarjetas quedan con el porcentaje.

- Popup de macOS: el porcentaje y los textos ya no salen corridos respecto del anillo. El número se dibuja dentro del anillo (se mide y se centra a mano) y cada texto se ajusta a su propio alto: la posición vertical de un campo de texto cambia entre versiones de macOS.
- Con UNA impresión, la tarjeta muestra la foto de la placa (o del modelo) en lugar de repetir el porcentaje que ya está arriba; con varias, cada tarjeta sigue con su porcentaje porque van distintas. La foto se baja una vez por impresión a `print-thumbs/` (quedan las últimas 24).
- Hora estimada de finalización en cada tarjeta («termina 21:53», con «mañana» o el día si no es hoy) y en el encabezado (la última en terminar).
- Abrir la impresión: la fila se resalta al pasar el mouse y lleva una flecha; el click abre la impresión (o la bandeja, en una subida).
- Encabezado según el estado: con todas con problema dice «Impresión con problemas» (antes seguía diciendo «Imprimiendo ahora» con 0 %), con todas pausadas «Impresión pausada»; el anillo muestra el símbolo en vez de un 0 % sin sentido. En la barra de menú, un problema ya no muestra el porcentaje.
- Subida de archivos (macOS): se muestra como las impresiones. Anillo azul en la barra con el avance, aviso en píldora que se actualiza solo («Subiendo archivo», «Verificando archivo») y tarjeta en el popup. Sigue el aviso final de siempre («Importado correctamente» o el error). Respeta «avisos de escritorio» de Mi perfil. En Windows y Linux queda la ventanita de antes.
- Arreglo de un cierre del auxiliar de macOS: asignar a una capa el `CGColor` de un color armado a mano (con transparencia) mata el proceso entero con SIGKILL, y con él el ícono de la barra. Los resaltados usan un `NSBox`. Además, cada acción del auxiliar (click en el ícono, en una fila, etc.) va envuelta en un manejo de errores y los errores quedan en `tray-helper.log` (carpeta de estado); si el auxiliar cae, el agente lo anota en su log con el código de salida.
- Puente: responde el comando `bridge.ping` (chequeo de vida del server; con contestar alcanza).
- Pendiente de confirmar en la otra Mac donde el ícono desaparecía al hacer click: si era este mismo cierre. Si vuelve a pasar, `tray-helper.log` dice por qué.

## 1.1.39 (beta) — 2026-12-12

- Barra de menú de macOS: el ícono muestra el avance de las impresiones en un anillo (con el número de impresiones en curso cuando hay varias), un aviso flotante en forma de píldora al empezar, terminar, pausar o fallar (sólo para lo suscripto en la web), y el bloque «Imprimiendo ahora» en el menú.
- Con varias impresiones, el porcentaje es el total de todas juntas, ponderado por duración (lo hecho sobre lo total, con la duración sacada de `percent` y `remaining_minutes`; sin tiempo restante pesa como el promedio de las demás).
- Click izquierdo en el ícono (macOS): popup con el avance total y una tarjeta por impresión (hasta 6), con acceso al Monitor y a Ajustes; se cierra al hacer click afuera. Click derecho o Ctrl+click: el menú de siempre. Windows y Linux siguen con el menú. Sin probar en pantalla al publicar: revisar posición del popup, cierre al click afuera y el menú con click derecho.

## 1.1.38 (beta) — 2026-12-08

- Avisos de macOS: los que piden respuesta (apagar la impresora, aprobar) no mostraban los botones a la vista. Desde el identificador nuevo de la 1.1.36, macOS registró la app con estilo «Tira», que los esconde bajo «Opciones». El ayudante declara estilo «Alertas» por defecto, y si igual está en «Tira» agrega un subtítulo que dice dónde responder. El log anota con qué estilo salió cada aviso. macOS no cambia el estilo de una app ya registrada: se cambia en Ajustes del Sistema, Notificaciones, HexPrint Agent.

- Actualización: la pantalla de Inicio muestra una barra con el porcentaje, los megas y el tiempo que falta mientras baja e instala la versión nueva.

## 1.1.37 (beta) — 2026-12-08

- Drive: cerrar la ventanita de avance con la X ya no apaga la preferencia ni muestra el aviso «Ventanita de Drive oculta»; sólo la oculta hasta que termina esa sincronización. Quien la había cerrado antes la tiene apagada: se prende en Ajustes.
- Drive: avance en megas con tiempo restante (subida y bajada; en dos sentidos sigue por cantidad de archivos), tarjeta de avance en Inicio, avance también al subir cambios sueltos y resumen al terminar. Las partes de subida bajan de 32 a 8 MB para que la barra avance más seguido.

## 1.1.36 (beta) — 2026-12-07

- Avisos de macOS: el ayudante pasa a `HexPrintNotify.app` con identificador `com.hexprint.agent.notify`. macOS guardaba el nombre «Prisma Sync» y el icono viejo por el identificador anterior; con uno nuevo se registra de cero con «HexPrint Agent» y el icono actual. Al arrancar, el agente borra el ayudante anterior y lo da de baja en Launch Services. La primera vez macOS vuelve a pedir permiso de notificaciones (Ajustes del Sistema, Notificaciones, HexPrint Agent). Sin probar en Windows.

- Puente: `ftp.put` baja el archivo directo de Google Drive cuando el server manda `drive` (`file_id`, token de acceso de ~1 h, `size`, `md5`) en lugar de `token`. Lo verifica (tamaño y md5) y lo sube a la impresora igual que siempre; el archivo no pasa por el server. El puente informa `caps: ['drive_direct']` en su estado y el server sólo usa este camino con los que lo informan. Sin cambiar la versión.

## 1.1.35 (beta) — 2026-12-06

- Sin emojis: el estado del ícono («Sincronizado», «Pausado»), el error de la tarjeta de Drive (ahora con icono) y las páginas del login en el navegador.

## 1.1.34 (beta) — 2026-12-06

- Idioma: español e inglés. Selector ES / EN en la cabecera de la configuración y la bienvenida; se guarda en `prefs.json` (`lang`) y, si no hay elección, se usa el idioma del sistema. Textos en `src/lang/es.json` y `en.json` (`src/i18n.js`); el menú del ícono también sale en el idioma elegido y se rearma al cambiarlo (`setLanguage`/`onLanguageChange`).
- Ventana local nueva: Inicio (estado, contadores, acciones rápidas y últimos subidos) y Ajustes (iniciar con la computadora, ventanita de progreso, versión y canal, cuenta y cerrar sesión). Importación con estado vacío y Registro con filtros rápidos. «Configuración» del ícono abre esta ventana. Endpoints `api/home` y `api/action` (lista cerrada de acciones, `configAction` en `run.js`).
- `api/lang` sólo acepta idiomas del diccionario (antes escribía cualquier clave en las preferencias).
- Quedan en español los avisos del sistema, la ventanita de progreso y la salida de la terminal.
- Las pantallas locales pasan a `src/ui/` (HTML, CSS y JS aparte); `build.sh` las embebe en el ejecutable.
- Marca HexPrint en las pantallas locales (`src/brand.js`) y en el ícono de la barra de menú de macOS; textos revisados.
- Ya no se sugiere una carpeta de importación: sin elegirla no se vigila ni se crea nada. El servidor sigue mandando la
  anterior a los agentes hasta 1.1.33 que nunca eligieron, así que la próxima versión tiene que ser mayor.

## 1.1.33 (beta) — 2026-12-05

- La configuración pasa a `~/.config/hexprint-agent`; la anterior se mueve sola y queda un acceso con el nombre viejo.
- Nombre visible «HexPrint Sync» → «HexPrint Agent» (`productName`, acceso de macOS y Windows, ayudante de avisos recompilado;
  el acceso anterior se borra: `LEGACY_APP_TITLES`).
- «Cerrar sesión» en el menú del ícono: confirma (si hay ventanita), frena importación, puente y Drive, revoca y reinicia el
  servicio, que abre la bienvenida.
- Sin probar el cierre de sesión en un equipo ni en Windows.

## 1.1.32 (beta) — 2026-12-05

- Bienvenida local (`src/welcome-ui.js`) al arrancar sin sesión y desde «Iniciar sesión»: dirección del taller, login en el
  navegador o QR (device flow; el servidor manda `qr_svg`, sin él se muestra el código). Linux sin pantalla sigue por terminal.
- Comando `setup --url` para los instaladores: deja la dirección y la sesión se inicia en la bienvenida.
- Respeta `modules.agent_drive_sync` de `/config`: sin él no hay menú, pestaña ni sincronización con Drive.
- Al cambiar de taller se aparta (renombra) la caché `drive-sync`.
- Sin probar un inicio de sesión real ni el QR con un celular; sin probar en Windows.

## 1.1.31 (beta) — 2026-12-04

- Marca escrita «HexPrint» en textos de CLI, ventanas, avisos, `productName` y ayudante de macOS (recompilado).
  El User-Agent sigue siendo `HexprintAgent/`.
- Sin probar en equipos instalados.

## 1.1.30 (beta) — 2026-12-04

- El ejecutable y el proceso pasan a llamarse `hexprint-agent` (`src/rename-binary.js`): al arrancar como `prisma-agent` se copia
  con el nombre nuevo, deja el anterior como enlace (Windows: `.cmd`) y reescribe el lanzador del servicio.
- Carpetas, sesión, llavero y nombre del servicio no cambian. En macOS y Linux el proceso toma el nombre nuevo al volver a iniciar sesión.
- Sin probar en Windows.

## 1.1.29 (beta) — 2026-12-04

- Barra de menú de macOS: `trayImage()` (antes `cubeImage()`) dibuja el isotipo hexagonal de Hexprint en lugar del cubo.
- `User-Agent`: `HexprintAgent/<versión>` (antes `PrismaAgent`).
- El ejecutable y el proceso siguen llamándose `prisma-agent`.

## 1.1.28 (beta) — 2026-12-03

- Marca Hexprint: nombre visible «Hexprint Agent» / «Hexprint Sync» (`productName`, acceso de macOS y Windows, ventana de configuración, avisos,
  README) e íconos nuevos (`app-icon.js`, `tray-icon.js`). `PrismaNotify` recompilado por el cambio de `Info.plist`. Comando `prisma-agent`, rutas,
  identificadores y User-Agent no cambian: las instalaciones actuales se actualizan sin reconfigurar.
- Al crear el acceso se borra el anterior («Prism Sync» / «Prisma Sync») para que no queden dos (`LEGACY_APP_TITLES`). En Windows el `.ico` se
  reescribe si cambió.

## 1.1.27 (beta) — 2026-12-01

- Suscripción (SaaS): el servidor corta el acceso de la empresa con HTTP 402 y un `code` (`subscription_suspended`, `payment_disputed`,
  `account_closing`). `Agent.blockForSubscription()` pausa el agente (`blocked = 'subscription'`), muestra el motivo en el ícono y en el aviso, y
  reintenta solo como con la sesión vencida. Se atiende en `refreshConfig()`, en el sondeo de `/commands` y en la subida (el archivo queda en la
  carpeta y se reprocesa cuando vuelve el acceso; no se mueve a error).
- Nombre visible «Prisma Sync» → «Prism Sync» (`productName`, acceso de macOS/Windows, ventana de configuración, avisos, README). El ayudante de
  macOS (`PrismaNotify`) se recompiló porque cambió su `Info.plist` (nombre del bundle). Rutas, comandos (`prisma-agent`) e identificadores no cambian.

## 1.1.26 (beta) — 2026-11-13

- Drive, bajada (`PullTask.download`, también usada por los dos sentidos): una bajada de `COORDENADAS3D.zip` (1,4 GB) terminó con 2,9 GB escritos
  («bajó 2911914436 de 1443459739 bytes») aunque Drive no cambió de tamaño. Causa sin confirmar (algún reintento con `Range` que llegó mal).
  Ahora: una respuesta 206 cuyo `Content-Range` no empieza en el `offset` pedido se descarta y se reintenta sin escribir; y si llegan más bytes
  que `entry.size` se corta con `Fatal('llegaron más bytes de los esperados')` en vez de seguir llenando el disco.
- Pendiente (no incluido): `BothTask.scan()` usa `plan.decided` sin revisar si la respuesta de `/both/reconcile` vino vacía (visto el 12/11
  19:56 tras 3 min de espera: «null is not an object (evaluating 'W.decided')»).

## 1.1.25 (beta) — 2026-11-12

- Puente: `ftp.put` sube con **`curl`** como proceso hijo (`uploadCurl`) en vez de `basic-ftp`. Con el mismo archivo curl subía 3 MB a «auma»
  a ~150 KB/s sin problema y `basic-ftp` dejaba a la impresora sin atender (MQTT mudo, subida que no terminaba, sin error). El access code va por
  stdin (`-K -`), nunca en los argumentos; el avance sale del medidor `-#`. Mantiene el perro guardián de 60 s, el chequeo de llegada por tamaño
  y el reintento por 550. Si no hay `curl` en el PATH cae a `basic-ftp` como antes.
- Cámara del puente: si abre y no llega ningún frame («no mandó datos»), esa impresora queda 10 min sin reintentos (`CameraService.cooldown`).
  Antes se abría cada ~1,5 min con el monitor abierto y cargaba a la impresora.
- Log `[ftp-debug]` cada 10 s durante la subida: bytes, velocidad y segundos desde el último avance (DIAGNÓSTICO, sacar cuando se entienda).

## 1.1.24 (beta) — 2026-11-12

- Log del puente: cada comando informado muestra su origen (`web: usuario · /ruta` o `cli: comando · clase`), que el server
  agrega al payload (`origin`). Sirve para saber quién pide cada `camera.watch` o `mqtt.*`.

## 1.1.23 (beta) — 2026-11-11

- Puente (DIAGNÓSTICO TEMPORAL, líneas `[mqtt-debug]` en el log): ciclo de vida del MQTT de cada impresora (connect, reconnect, disconnect, end, caída con
  segundos sin reportes), aviso cada 60 s si está «conectado» pero la A1 no manda reportes (no reconecta, sólo avisa), y cada `mqtt.publish` /
  `mqtt.request` con su comando, el estado del enlace y el resultado (publicado / respondió / sin respuesta). Para entender por qué la impresora queda
  «Sin conexión» tras una subida de archivo. Sacar cuando se entienda.

## 1.1.22 (beta) — 2026-11-11

- Puente: `ftp.put` y el resto de las operaciones FTPS fuerzan PASV clásico (`prepareTransfer = enterPassiveModeIPv4`), como el `curl` del server
  (`CURLOPT_FTP_USE_EPSV=false`); `basic-ftp` probaba EPSV primero y las Bambu lo manejan mal.
- Puente: terminados los bytes de `ftp.put`, mientras se espera el «226» se consulta el tamaño por otra conexión cada 10 s; con el archivo
  completo en 2 consultas seguidas se cierra el control y se da el envío por hecho (antes se esperaba hasta 5 min el «226» y recién ahí `arrivedIntact`).

## 1.1.21 (beta) — 2026-11-11

- Puente: si `ftp.put` da `Timeout (control socket)` (la A1 no contestó el «226» tras el último byte), antes de fallar se le pregunta el
  tamaño del archivo con una conexión nueva (hasta 6 veces, cada 10 s, `FtpService.arrivedIntact`). Si está completo se da el envío por
  hecho y sigue con el comando de imprimir; si no, falla como siempre. Visto 11/11: el archivo había llegado y hubo que reiniciar y reenviar.

## 1.1.20 (beta) — 2026-11-09

- Puente: se saca la pausa del `pushall` MQTT durante las transferencias (1.1.19): era una hipótesis sin evidencia y dejaba a las otras impresoras sin estado. Se mantiene el resto de la 1.1.19.

## 1.1.19 (beta) — 2026-11-09

- Puente: el progreso del envío informa dos pasos (`phase` en `POST /bridge/commands/{id}/progress`): `download` (server → puente) y `upload` (puente → impresora).
- Puente: durante `ftp.put`/`ftp.get` se pausa el `pushall` MQTT de todas las impresoras (`MqttLink.quiet()`); al terminar pide un estado completo. Una A1 con FTPS + MQTT + cámara dejaba de contestar.
- Puente: la cámara loguea «en vivo» recién con el primer frame (antes al abrir la sesión) y `camera.watch` falla si la impresora no está conectada por MQTT.
- Modo sólo puente (`HEXPRINT_AGENT_BRIDGE_ONLY=1`): `notify()` no hace nada y se descartan avisos de escritorio, selector de carpeta, demo, contadores y Drive que llegan de `/commands`.

## 1.1.18 (beta) — 2026-11-09

- Puente: más paciencia al subir a la impresora. Tras el último byte de un `ftp.put` la A1 descomprime/graba el 3MF antes de contestar «226» y puede
  tardar más de 3 min (con la pantalla lenta o colgada y sin atender MQTT). El timeout del canal de control pasó de 180 s a 5 min
  (`CONTROL_TIMEOUT_PUT_MS`) y el tope duro de `ftp.put`/`ftp.get` de 6 a 9 min, para que no corte antes que el control.
- Motivo: en la prueba del 09/11 una subida de 1 MB a «Prisma» llegó al 100% y murió con «Timeout (control socket)» a los 3 min sin que el
  archivo se grabara; la impresora dejó de reportar por MQTT mientras duró. Si sigue pasando con 5 min, la causa es otra (ver el log del puente).

## 1.1.17 (beta) — 2026-11-09

- Puente: tope duro por comando FTP (`FtpService.withHardLimit`): 6 min para `ftp.put`/`ftp.get` y 90 s para el resto. Corre con `Promise.race`,
  sin depender de que `basic-ftp` rechace su promesa: al vencer cierra los clientes abiertos de esa impresora (`FtpService.clients`), devuelve un error
  claro y libera la cola única de transferencias (`exclusive`) y las pausas de cámara.
- Motivo: un `ftp.put` colgado (la subida «empieza» y no termina) dejaba trabada la cola para siempre y el puente no volvía a transferir hasta
  reiniciarlo. El perro guardián de 60 s de 1.1.15 no alcanzó en ese caso. La causa de fondo del cuelgue sigue sin confirmarse; si el tope
  salta, queda en el log («pasó el tope de … s») para investigarla.

## 1.1.16 (beta) — 2026-11-09

- Puente: las cámaras se cortan antes y durante los envíos de archivos. Cada comando `ftp.*` pausa la cámara de su impresora (antes sólo
  `ftp.put`/`ftp.get`, y el `ftp.size` previo a un envío la encontraba viva) y `ftp.put`/`ftp.get` pausan las de **todas** las
  impresoras del puente (`CameraService.holdAll`/`releaseAll`), porque hay una sola transferencia a la vez y un solo Wi-Fi/máquina.
- `CameraService`: las pausas pasan de `Set` a contador por impresora (`hold`/`release`) más un contador global, para que comandos FTP
  que se solapan no se suelten unos a otros. `watch` y `snapshot` consultan `isHeld()`.
- Motivo: tras un envío el siguiente no arrancaba sin reiniciar el puente (subida que empieza y no termina, con las cámaras de las dos
  impresoras reconectando cada ~13 s). Causa no confirmada: esta beta es para probarlo.

## 1.1.15 (beta) — 2026-11-08

- Puente: `ftp.put` ya no queda colgado cuando la impresora deja de recibir datos. **Perro guardián**: sin un solo byte nuevo en 60 s se
  cierra la conexión y falla con un mensaje claro (antes retenía la cola única de transferencias y la cámara de esa impresora hasta los
  180 s del control, y el server ya lo había dado por muerto a los 90 s: «dejó de informar avance»).
- **Latido cada 15 s** durante la subida (mismo `/progress` con lo último conocido), para que la espera legítima del «226» (la impresora
  graba el archivo) no se tome como envío muerto. Logs por etapa: conectado por FTPS / enviado, verificando tamaño.

## 1.1.14 (beta) — 2026-11-06

- Puente: **timeout en todos los pedidos a la API** (`Api.request`: 30 s; 5 min para subidas/bajadas de archivos y chunks). Antes
  un `fetch` sobre una conexión a medias (Wi-Fi, suspensión, red de Docker) no volvía nunca y dejaba `Bridge.sending` y
  `CommandRunner.polling` en `true` para siempre: sin latido (el server lo daba por caído a los 3 min) ni cola de comandos
  (impresiones que cargaban y no iniciaban), mientras la cámara seguía andando por su propio camino. Ahora el pedido vence con un
  `ApiError` reintentable («El servidor no contestó en N s») y el siguiente tick retoma solo.

## 1.1.13 (beta) — 2026-11-06

- Puente: cuando el MQTT de una impresora **no logra conectar**, el log ahora dice por qué:
  `«Prisma» no conecta por MQTT (IP:8883): <motivo> [código]`, una línea por cambio de motivo (no una cada 5 s). Antes `mqtt-link.js`
  reintentaba cada 5 s en silencio y sólo se logueaba perder una conexión ya establecida, así que una impresora con la cámara en vivo
  pero «sin datos» (MQTT caído) no dejaba ninguna pista en el log. Sin cambios de comportamiento: sólo diagnóstico.

## 1.1.12 (beta) — 2026-11-05

- Puente: ante un `550` de la impresora en `ftp.put` (rechazó escribir el archivo; típico de un homónimo a medias bloqueado tras un envío cortado)
  borra el archivo remoto y reintenta **una vez**. Si vuelve a rechazar, el error explica las causas probables (SD ausente/llena/protegida,
  impresora ocupada) en vez de mostrar sólo «550». `withClient` conserva el código FTP del error (`err.code`).

## 1.1.11 (beta) — 2026-11-05

- Puente: `ftp.put` en **dos etapas**. Antes pasaba los bytes del server a la impresora en streaming, atado a la velocidad (y a los cortes) de
  la descarga. Ahora baja el archivo entero a un temporal del puente, verifica el tamaño, y recién ahí lo sube por FTPS desde el disco; el temporal
  se borra siempre. El avance informado es el de la subida a la impresora.
- Puente: el timeout del FTPS de `ftp.put` pasa de 60 s a 180 s: al terminar los datos la A1/P1 tarda en grabar antes de contestar «226», y el
  corte a los 60 s dejaba el envío en 99% con `Timeout (control socket)`.

## 1.1.10 (beta) — 2026-11-05

- Puente: las transferencias de archivos (`ftp.put`/`ftp.get`) van **de a una en todo el puente**, no sólo por impresora. Dos subidas de 15 MB
  a la vez dejaban a las dos A1 con `Timeout (control socket)` (y a veces «sin red» juntas).
- Puente: mientras se transfiere un archivo, la cámara de esa impresora queda en pausa (`CameraService.hold/release`): el stream se corta,
  `camera.watch` se ignora y `camera.snapshot` falla con «cámara en pausa». Una A1/P1 con FTPS + TLS de cámara + MQTT a la vez deja de contestar.

## 1.1.9 (beta) — 2026-11-05

- Actualización desde Prisma para los puentes (`GET /commands` trae `update: { auto, now }`):
  - `auto` («Actualizar solo», por computadora): el agente trata la versión de su canal como obligatoria, o sea instala sin preguntar apenas no
    tenga nada en curso. Antes, en un contenedor (sin ventanita) la pregunta nunca se contestaba y se posponía 24 h para siempre.
  - `now` («Actualizar ahora» desde Administración → Prisma Agent → Puentes): marca de tiempo que se atiende una sola vez; relee `/config` y
    cambia de versión sin preguntar (`handleUpdateCommand`).
- Contenedor del puente (`HEXPRINT_AGENT_BRIDGE_ONLY=1` + `/.dockerenv`): después de instalar, el proceso termina y Docker lo relanza
  (`restart: unless-stopped`); antes quedaba bajado pero sin usarse hasta reiniciar a mano. Con `PRISMA_VERSION` fijada en el contenedor el
  entrypoint descarta el binario nuevo al reiniciar: dejarla vacía para actualizar solo.

## 1.1.8 (beta) — 2026-11-04

- Se quita el servidor local de la balanza (`src/scale-local.js`, `127.0.0.1:47651`) que trajo la 1.1.7: dependía del permiso de «Red
  local» de macOS (el agente en segundo plano no lo tiene y el `fetch` al ESP32 daba `EHOSTUNREACH`) y de tener el agente en cada
  compu. La balanza ahora se maneja desde el server por el puente, con `http.poll` / `http.request` que el agente ya tenía (`BridgeHttp`,
  como los enchufes); no hay nada nuevo en el agente. Plan en `docs/PLAN-SCALE-BRIDGE.md` (repo de Prisma 3D).

## 1.1.7 (beta) — 2026-11-04

- **Balanza de la LAN para el navegador** (`src/scale-local.js`): server en `127.0.0.1:47651` (puerto fijo) que hace de puente entre la
  web y el ESP32 (`GET /ping`, `GET /weight`, `POST /tare`, `POST /calibrate` con `?host=&port=`). El peso en vivo y la tara dejan de dar
  la vuelta por internet (el modo nube tardaba ~3,4 s por ciclo). Sólo responde si el `Origin` es el del server al que está vinculado
  el agente (CORS de ese origen + `Access-Control-Allow-Private-Network`), sólo a IPs privadas (reusa `isPrivateIp`), rutas fijas,
  sin redirecciones, timeout 2,5 s. Si el puerto está tomado (otro perfil) avisa en el log y la web cae al server. Se arranca en
  `start()` y se frena junto al puente. Plan en `docs/PLAN-SCALE-LOCAL.md` (repo de Prisma 3D).
- Drive: el log de las sincronizaciones de bajada y de los dos sentidos cuenta los archivos que el server omite (documentos de Google,
  accesos directos).

## 1.1.6 (beta) — 2026-10-30

- **Enrolamiento de puentes**: `login --enroll <código>` canjea en `device/token` un código de un solo uso (24 h) que un admin
  genera en Administración → Prisma Agent → Puentes → «Vincular un puente nuevo». El dispositivo nace con el puente prendido, sin
  navegador ni `/agent/link`. Pensado para el contenedor (`PRISMA_ENROLL_CODE`).
- **Modo sólo puente**: `HEXPRINT_AGENT_BRIDGE_ONLY=1` hace que `startWatcher()` no haga nada y no se configuren las carpetas a Drive
  (`driveSync.configure`). Siguen el puente, los comandos y el auto-update.

## 1.1.5 (beta) — 2026-10-29

- **Sincronización en los dos sentidos** (`direction: both`, `BothTask` en `src/drive-sync.js`). Cuenta lo que hay en cada lado
  (md5), el server decide con la base de la última sincronización y el agente ejecuta: bajar, subir, quitar en la computadora
  o conservar las dos. Lo que cambió en los dos lados no se toca: queda como conflicto para resolver en la web. Sin watcher
  (revisión a los 3 s, cada 15 min y con «Sincronizar ahora»). Pantalla local y `sync list` muestran la nueva dirección.
  El server no le manda carpetas `both` a un agente anterior a `DriveSyncService::BOTH_MIN_AGENT`.

## 1.1.4 (beta) — 2026-10-24

- **Sincronización Drive → computadora.** Cada carpeta sincronizada tiene una dirección, elegida al crearla: *subir* (lo de
  siempre) o *bajar* (`PullTask` en `src/drive-sync.js`). Nunca los dos sentidos a la vez.
- Bajada: el server arma el manifiesto de la carpeta de Drive (con md5) y sirve el contenido; el agente sigue sin credenciales de
  Google. Baja sólo lo distinto, reanuda con `Range` ante cortes y verifica tamaño y md5.
- Seguridad de lo local: lo que se pisa (no es una versión de Drive ya conocida) o se borra va a
  `<carpeta>/.prisma-papelera/AAAA-MM-DD/` (se vacía a los 30 días). Si alguien editó un archivo local y Drive no cambió, se respeta.
- «Reflejar borrados» en bajada (nace apagado): lo que desaparece de Drive va a esa papelera; una baja masiva o un manifiesto
  vacío no se aplican y se avisa. Sólo toca lo que bajó el propio agente.
- La pantalla local del agente y `prisma-agent sync` muestran la dirección y permiten crear carpetas de bajada.
- Requiere en Prisma: migración `2026_10_24_160000` (`direction`, `md5`, `remote_modified_at`). Un agente anterior a la 1.1.4 no
  recibe las carpetas de bajada.

## 1.1.3 (beta) — 2026-10-20

- Avisos con acciones: botones que llaman a la API y campo de texto en macOS (`PrismaNotify`).

## 1.1.2 (beta) — 2026-10-19

- Avisos nativos con botones (macOS y Windows).
- Canales de actualización (Estable / Beta) elegibles desde el agente (`prisma-agent channel`).

## 1.1.1 (estable) — 2026-10-19

- Versión de producción de partida de este historial. Lo anterior (1.0.x, 1.1.0) no está detallado acá.
