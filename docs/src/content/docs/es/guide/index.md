---
title: Uso del playground
description: Escribir y ejecutar un programa en C en playground-cc 0.1.
sidebar:
  order: 1
---

playground-cc ejecuta programas en C en tu navegador. No se envía nada a ningún
servidor: el programa se ejecuta en la página, en un proceso en segundo plano,
así que un programa largo o infinito nunca congela la página.

## Escribir y ejecutar

- Escribe tu programa en el editor de la izquierda. Empieza con un programa hola
  mundo. Resalta el C y empareja las llaves, y no completa el código por ti.
- Pulsa **Ejecutar**, o **Ctrl+Enter** (**⌘+Enter** en macOS) en cualquier parte
  de la página. Mientras el programa se ejecuta, el editor es de solo lectura,
  así que cada línea a la que apunta un diagnóstico es el código que se ejecutó.
- Pasado un segundo, **Ejecutar** se convierte en **Detener**, que termina el
  programa al instante. Un programa corto termina antes, así que el botón nunca
  parpadea.
- El código no se conserva al recargar o cerrar la página.

## La consola

- La consola, a la derecha, muestra exactamente lo que escribió el programa.
  `\n` salta de línea y `\t` avanza al siguiente múltiplo de 8 columnas. No hay
  emulación de terminal: cualquier otro carácter de control se ve como su escape
  de C (`\r`, `\b`, `\x1b`), y los caracteres Unicode invisibles como su código
  (`U+202E`), en un color propio, así que nada en la salida puede ocultar ni
  reordenar texto.
- Cuando la salida no termina en un salto de línea, una marca con la tecla Enter
  sigue a su último carácter, así que `printf("x")` y `printf("x\n")` se ven
  distintos.
- Una línea tras la salida dice cómo terminó el programa: su estado de salida,
  que se detuvo, o un [diagnóstico](diagnostics/).
- El botón de copiar copia exactamente lo que escribió el programa. El scroll
  sigue la salida nueva salvo que subas.

## Diagnósticos

Cuando un programa tiene un error, o hace algo que C deja sin definir, se detiene
con un diagnóstico: un mensaje, la línea y la columna a las que apunta y, durante
la ejecución, la pila de llamadas. Elige una línea y columna para llevar el
editor ahí. El editor también subraya el lugar hasta que cambies el código o
vuelvas a ejecutar. La [página de diagnósticos](diagnostics/) los lista todos.

## Ajustes

El botón del engranaje, a la derecha de la barra superior, abre los ajustes: el
idioma (inglés o español) y el tema (sistema, claro u oscuro). Siguen a tu
navegador y a tu sistema hasta que eliges; la elección se guarda en este
dispositivo. El menú también enlaza al código fuente y a las licencias de
terceros.

## En el teléfono

Con menos de 768 píxeles de ancho, el editor y la consola pasan a ser dos
pestañas, **Código** y **Consola**. Ejecutar cambia a la consola, que además
muestra el estado de la ejecución, y elegir una línea de un diagnóstico vuelve
al código.

## Teclado

Todas las acciones funcionan con el teclado. En el editor, Tab sangra; pulsa
Escape y luego Tab para sacar el foco. El divisor entre el editor y la consola se
mueve con las flechas cuando tiene el foco, o arrastrándolo.
