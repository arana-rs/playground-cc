---
title: El C que acepta
description: El subconjunto de C17 que ejecuta playground-cc 0.2, y el comportamiento indefinido que detecta.
sidebar:
  order: 2
---

playground-cc sigue C17 tal como lo leen GCC y Clang con `-std=c17`, en Linux
x86-64: un programa imprime lo que imprime compilado de forma nativa. La versión
0.2 ejecuta un subconjunto escalar. Todo lo que queda fuera se detiene antes de
la ejecución con un diagnóstico que lo nombra, nunca con un resultado erróneo.

## El lenguaje

- Todos los elementos léxicos de C17: comentarios, constantes, escapes,
  trígrafos, dígrafos y continuación de línea.
- Todos los tipos escalares LP64: `void`, `_Bool`, `char` (con signo, 1 byte),
  `signed char`, `unsigned char`, `short` y `unsigned short` (2 bytes), `int` y
  `unsigned int` (4 bytes), `long` y `unsigned long` (8 bytes), `long long` y
  `unsigned long long` (8 bytes), `float` (coma flotante simple IEEE 754, 4 bytes)
  y `double` (coma flotante doble IEEE 754, 8 bytes), con las promociones de
  enteros de C17, las conversiones aritméticas habituales, conversiones
  explícitas (casts), `sizeof` y `_Alignof`. Una constante de carácter (`'a'`) es
  un `int`, como en C.
- Funciones con parámetros y valores de retorno, y recursión.
- Variables locales con ámbito de bloque, variables globales (con definiciones
  tentativas e inicialización a cero), variables y funciones `static` (en
  ámbito de bloque y de archivo, salvo `main`), variables `const` y
  `_Static_assert`.
- Operadores aritméticos, de bits (`&`, `|`, `^`, `~`, `<<`, `>>`), de
  comparación, lógicos, de asignación y de asignación compuesta (`&=`, `|=`,
  `^=`, `<<=`, `>>=` incluidos), `++`, `--`, `?:` y el operador coma.
- `if`, `else`, `while`, `do`, `for`, `switch`, `break`, `continue` y `return`.
- Literales de cadena como argumentos de una función de la biblioteca, como
  `printf("hola\n")`.
- `#include` de las cabeceras de abajo, `#define` de tipo objeto (con pegado de
  tokens `##`), la directiva nula (`#` sola) y `#error`.
- `main` como `int main(void)` o `int main()`. Llegar al final de `main` devuelve
  0. El estado de salida es el valor que devuelve `main`, o el que se pasa a
  `exit`, módulo 256.

Todo lo demás, como arrays, punteros, estructuras, uniones, enumeraciones,
`typedef` de usuario, `long double`, macros con parámetros, `#undef` o `#if`, se
detiene con `unsupported.construct`.

## La biblioteca

| Cabecera | Contenido |
|---|---|
| `<stdio.h>` | `printf` (todas las conversiones de C17 salvo `%n`, `%lc`, `%ls`, `%p` y `L`), `putchar`, `puts`, `EOF` |
| `<stdlib.h>` | `exit`, `EXIT_SUCCESS`, `EXIT_FAILURE` |
| `<stdbool.h>` | `bool`, `true`, `false`, `__bool_true_false_are_defined` |
| `<limits.h>` | Macros de límites enteros (`CHAR_BIT`, `INT_MIN`, `INT_MAX`, `LLONG_MAX`…) |
| `<stdint.h>` | Tipos enteros de ancho fijo, mínimo, rápido, tamaño de puntero y ancho máximo (`int8_t`…`uint64_t`, `intptr_t`, `intmax_t`…) y sus macros de límites |
| `<stddef.h>` | `size_t`, `ptrdiff_t`, `wchar_t` |
| `<float.h>` | Macros `FLT_*` y `DBL_*`, `FLT_RADIX`, `FLT_ROUNDS`, `FLT_EVAL_METHOD`, `DECIMAL_DIG` |

- `printf` admite `d`, `i`, `u`, `o`, `x`, `X`, `c`, `s`, `f`, `F`, `e`, `E`,
  `g`, `G`, `a`, `A` y `%%`, con los indicadores `-`, `+`, espacio, `#` y `0`,
  ancho y precisión (`*` incluido), y los modificadores de longitud `hh`, `h`,
  `l`, `ll`, `j`, `z` y `t`, produciendo los mismos bytes que glibc (redondeo
  exacto al par más cercano para coma flotante). Las conversiones válidas de C17
  excluidas (`%n`, `%lc`, `%ls`, `%p` y `L`) se detienen con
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
- desplazamiento por una cantidad negativa o igual o mayor que el ancho en bits
  del tipo, o desplazar a la izquierda un valor con signo negativo o desbordar
  un desplazamiento a la izquierda con signo (`ub.invalid_shift`);
- convertir un valor en coma flotante que sea NaN, infinito o quede fuera de
  rango a un tipo entero distinto de `_Bool` (`ub.float_conversion`);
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
