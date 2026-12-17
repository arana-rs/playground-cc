---
title: Límites de ejecución
description: Los límites de una ejecución en playground-cc 0.3.
sidebar:
  order: 3
---

Cada ejecución tiene límites, así que ningún programa puede congelar la página
ni agotar su memoria. Se cuentan en pasos, bytes o niveles, nunca en tiempo, así
que un programa se detiene en el mismo punto en cualquier ordenador. Superar uno
detiene el programa con su diagnóstico.

| Límite | Valor | Diagnóstico |
|---|---|---|
| Pasos: operaciones del programa, y de leerlo y comprobarlo antes de la ejecución | 50.000.000 | `limit.steps` |
| Salida | 1 MiB | `limit.output` |
| Pila | 8 MiB | `limit.stack` |
| Datos estáticos: variables globales, `static` y literales de cadena | 16 MiB | `limit.static_data` |
| Tamaño del código | 256 KiB | `limit.source` |
| Anidamiento de expresiones, sentencias y declaradores | 256 niveles | `limit.nesting` |

- Un paso es una operación: un operador, un salto, una llamada o un retorno. Una
  función de la biblioteca y un inicializador de array local dan un paso por
  cada byte que procesan.
- Un bucle infinito termina en el límite de pasos, en unos segundos, si no lo
  detienes antes.
- Dos valores solo acortan lo que se muestra: un diagnóstico muestra hasta 100
  marcos de la pila (y dice cuántos más hay), y un nombre o texto de un
  diagnóstico se corta a los 200 caracteres.
- Estos valores pueden cambiar en versiones posteriores.
