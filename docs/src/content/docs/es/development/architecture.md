---
title: Arquitectura
description: Cómo está construido playground-cc 0.3.
sidebar:
  order: 2
---

El sitio son archivos estáticos: no hay backend. Un programa en C se ejecuta en
el navegador, dentro de un motor escrito en TypeScript, en un Web Worker.

## El motor (`engine/`)

- **Una cadena de etapas**: analizador léxico, preprocesador, analizador
  sintáctico, comprobador y, por último, un intérprete de bytecode respaldado
  por un modelo de memoria por bloques con inicialización y procedencia de
  punteros byte a byte. Nunca genera JavaScript.
- **Pasos**: cada trabajo, antes de la ejecución y durante ella, cuesta pasos,
  descontados del presupuesto de pasos. El motor avanza en tandas de pasos y
  puede pausarse entre dos cualesquiera, así que una ejecución se puede detener
  en cualquier momento.
- **Los diagnósticos son datos**: un código, sus argumentos, un rango (archivo,
  línea y columna, en unidades UTF-16) y, durante la ejecución, la pila de
  llamadas. El motor no escribe texto de mensajes; el sitio traduce cada código.
- **Biblioteca**: `printf`, `putchar`, `puts` y las funciones de `<string.h>`
  avanzan byte a byte entre pasos, con los mismos resultados y comprobaciones
  que glibc.
- El motor no tiene tipos del DOM ni de Workers, y no importa nada del sitio.

## El Worker

- Un Worker por pestaña ejecuta el motor en tandas de 50.000 pasos, y cede entre
  tandas para atender un Detener al instante.
- La página y el Worker intercambian los mensajes `run`, `stop`, `output` y
  `ended`. Cada ejecución tiene un id, así que los mensajes tardíos de una
  ejecución detenida se descartan.
- La salida se decodifica como UTF-8 a medida que llega. Si el Worker no atiende
  un Detener en 2 segundos, la página lo termina, y crea otro para la siguiente
  ejecución.

## La página (`web/`)

- Vite, React, Tailwind CSS con componentes de shadcn/ui, y CodeMirror para el
  editor. Paraglide compila los catálogos de mensajes (`web/messages/en.json` y
  `es.json`) en una función por mensaje.
- La salida del programa siempre se muestra como texto, nunca como HTML.
- El build comprueba las licencias del bundle y escribe los avisos.
