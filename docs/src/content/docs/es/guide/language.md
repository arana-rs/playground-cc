---
title: El C que acepta
description: El subconjunto de C17 que ejecuta playground-cc 0.1, y el comportamiento indefinido que detecta.
sidebar:
  order: 2
---

playground-cc sigue C17 tal como lo leen GCC y Clang con `-std=c17`, en Linux
x86-64: un programa imprime lo que imprime compilado de forma nativa. La versión
0.1 ejecuta un subconjunto pequeño. Todo lo que queda fuera se detiene antes de
la ejecución con un diagnóstico que lo nombra, nunca con un resultado erróneo.

## El lenguaje

- Todos los elementos léxicos de C17: comentarios, constantes, escapes,
  trígrafos, dígrafos y continuación de línea.
- Los tipos `int` y `void`. Una constante de carácter (`'a'`) es un `int`, como
  en C.
- Funciones con parámetros y valores de retorno, y recursión.
- Variables locales y ámbito de bloque.
- Operadores aritméticos, de comparación, lógicos, de asignación y de asignación
  compuesta, `++`, `--`, `?:` y el operador coma.
- `if`, `else`, `while`, `do`, `for`, `switch`, `break`, `continue` y `return`.
- Literales de cadena como argumentos de una función de la biblioteca, como
  `printf("hola\n")`.
- `#include` de las cabeceras de abajo, la directiva nula (`#` sola) y `#error`.
- `main` como `int main(void)` o `int main()`. Llegar al final de `main` devuelve
  0. El estado de salida es el valor que devuelve `main`, o el que se pasa a
  `exit`, módulo 256.

Todo lo demás, como otros tipos, arrays, punteros, variables globales,
operadores de bits, conversiones explícitas o `#define`, se detiene con
`unsupported.construct`.

## La biblioteca

| Cabecera | Contenido |
|---|---|
| `<stdio.h>` | `printf` con `%d` y `%s`, `putchar`, `puts`, `EOF` |
| `<stdlib.h>` | `exit`, `EXIT_SUCCESS`, `EXIT_FAILURE` |

- `printf` admite `%d` y `%s` sin indicadores, ancho, precisión ni modificador de
  longitud. Cualquier otra conversión válida, `%%` incluida, se detiene con
  `unsupported.conversion`.
- La salida son bytes UTF-8, escritos tal cual. `printf`, `putchar` y `puts`
  devuelven lo que devuelve glibc.
- Cualquier otra cabecera estándar se detiene con `unsupported.header`, y
  cualquier otra función de la biblioteca estándar con `unsupported.function`.

## Comportamiento indefinido

Cada uno de estos detiene el programa donde ocurre, con su diagnóstico y la pila
de llamadas, aunque compilado de forma nativa parecería funcionar:

- división entera o resto por cero (`ub.division_by_zero`);
- desbordamiento de enteros con signo, `INT_MIN / -1` incluido
  (`ub.signed_overflow`);
- leer una variable que nunca recibió un valor (`ub.uninitialized_read`);
- modificar una variable dos veces, o modificarla y leerla, sin un punto de
  secuencia entre medias, como en `i = i++` (`ub.unsequenced`);
- usar el valor de la llamada a una función que terminó sin `return`, salvo
  `main` (`ub.missing_return`);
- un argumento de `printf` que no encaja con su conversión
  (`ub.format_mismatch`), menos argumentos que conversiones
  (`ub.format_missing_argument`), y una conversión mal formada como `%y`
  (`ub.format_invalid`). Antes se escribe el texto previo a la conversión.

La salida escrita antes de un diagnóstico siempre se queda en la consola.
