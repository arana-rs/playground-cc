---
title: El C que acepta
description: El subconjunto de C11 que ejecuta playground-cc 0.3, y el comportamiento indefinido que detecta.
sidebar:
  order: 2
---

playground-cc sigue C11 tal como lo lee GCC con `-std=c11`, en Linux
x86-64: un programa imprime lo que imprime compilado de forma nativa. La versión
0.3 ejecuta tipos escalares, arrays, punteros y cadenas. Todo lo que queda fuera
se detiene antes de la ejecución con un diagnóstico que lo nombra, nunca con un
resultado erróneo.

## El lenguaje

- Todos los elementos léxicos de C11: comentarios, constantes, escapes,
  trígrafos, dígrafos y continuación de línea.
- Todos los tipos escalares LP64: `void`, `_Bool`, `char` (con signo, 1 byte),
  `signed char`, `unsigned char`, `short` y `unsigned short` (2 bytes), `int` y
  `unsigned int` (4 bytes), `long` y `unsigned long` (8 bytes), `long long` y
  `unsigned long long` (8 bytes), `float` (coma flotante simple IEEE 754, 4 bytes)
  y `double` (coma flotante doble IEEE 754, 8 bytes), con las promociones de
  enteros de C11, las conversiones aritméticas habituales, conversiones
  explícitas (casts), `sizeof` y `_Alignof`. Una constante de carácter (`'a'`) es
  un `int`, como en C.
- Funciones con parámetros y valores de retorno, y recursión.
- Variables locales con ámbito de bloque, variables globales (con definiciones
  tentativas e inicialización a cero), variables y funciones `static` (en
  ámbito de bloque y de archivo, salvo `main`), variables `const` y
  `_Static_assert`.
- Punteros (`&`, `*`, `void *`, `NULL`), aritmética de punteros (`+`, `-`,
  `p - q`, `++`, `--`, `+=`, `-=`), comparaciones de punteros y conversiones
  entre punteros y enteros (salvo convertir un entero no nulo en puntero).
- Arrays de una o varias dimensiones, indexación (`[]`), inicializadores con
  elisión de llaves, arrays de caracteres inicializados con literales de
  cadena, y decaimiento de array a puntero.
- Operadores aritméticos, de bits (`&`, `|`, `^`, `~`, `<<`, `>>`), de
  comparación, lógicos, de asignación y de asignación compuesta (`&=`, `|=`,
  `^=`, `<<=`, `>>=` incluidos), `++`, `--`, `?:` y el operador coma.
- `if`, `else`, `while`, `do`, `for`, `switch`, `break`, `continue` y `return`.
- Literales de cadena como arrays de `char` de solo lectura en cualquier lugar
  donde se use un puntero o un inicializador de array de caracteres.
- `#include` de las cabeceras de abajo, `#define` de tipo objeto (con pegado de
  tokens `##`), la directiva nula (`#` sola) y `#error`.
- `main` como `int main(void)`, `int main()` o `int main(int argc, char *argv[])`
  (con `argc` = 1, `argv[0]` modificable igual a `"main"` y `argv[1]` igual a
  `NULL`). Llegar al final de `main` devuelve 0. El estado de salida es el valor
  que devuelve `main`, o el que se pasa a `exit`, módulo 256.

Todo lo demás, como estructuras, uniones, enumeraciones, `typedef` de usuario,
memoria dinámica en el montón, entrada estándar, `long double`, macros con
parámetros, `#undef` o `#if`, se detiene con `unsupported.construct`.

## La biblioteca

| Cabecera | Contenido |
|---|---|
| `<stdio.h>` | `printf` (todas las conversiones de C11 salvo `%n`, `%lc`, `%ls` y `L`), `putchar`, `puts`, `EOF`, `NULL`, `size_t` |
| `<stdlib.h>` | `exit`, `EXIT_SUCCESS`, `EXIT_FAILURE`, `NULL`, `size_t`, `wchar_t` |
| `<stdbool.h>` | `bool`, `true`, `false`, `__bool_true_false_are_defined` |
| `<limits.h>` | Macros de límites enteros (`CHAR_BIT`, `INT_MIN`, `INT_MAX`, `LLONG_MAX`…) |
| `<stdint.h>` | Tipos enteros de ancho fijo, mínimo, rápido, tamaño de puntero y ancho máximo (`int8_t`…`uint64_t`, `intptr_t`, `intmax_t`…) y sus macros de límites |
| `<stddef.h>` | `size_t`, `ptrdiff_t`, `wchar_t`, `NULL` |
| `<float.h>` | Macros `FLT_*` y `DBL_*`, `FLT_RADIX`, `FLT_ROUNDS`, `FLT_EVAL_METHOD`, `DECIMAL_DIG` |
| `<string.h>` | `strlen`, `strcpy`, `strncpy`, `strcat`, `strncat`, `strcmp`, `strncmp`, `strchr`, `strrchr`, `strstr`, `memcpy`, `memmove`, `memset`, `memcmp`, `size_t`, `NULL` |

- `printf` admite `d`, `i`, `u`, `o`, `x`, `X`, `c`, `s`, `p`, `f`, `F`, `e`,
  `E`, `g`, `G`, `a`, `A` y `%%`, con los indicadores `-`, `+`, espacio, `#` y
  `0`, ancho y precisión (`*` incluido), y los modificadores de longitud `hh`,
  `h`, `l`, `ll`, `j`, `z` y `t`, produciendo los mismos bytes que glibc
  (redondeo exacto al par más cercano para coma flotante, `0x` en minúsculas o
  `(nil)` para `%p`). Las conversiones válidas de C11 excluidas (`%n`, `%lc`,
  `%ls` y `L`) se detienen con `unsupported.conversion`.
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
- leer bytes que nunca recibieron un valor (`ub.uninitialized_read`), salvo al
  copiar a través de `unsigned char`, `memcpy` o `memmove`;
- modificar un objeto dos veces, o modificarlo y leerlo, sin un punto de
  secuencia entre medias, como en `i = i++` o `a[0] = a[0]++`
  (`ub.unsequenced`);
- acceder a un puntero o moverlo fuera de su objeto (`ub.out_of_bounds`,
  permitiendo una posición tras el final sin desreferenciar);
- desreferenciar `NULL` o hacer aritmética de punteros sobre él distinta de
  sumar 0 (`ub.null_dereference`);
- usar un puntero no válido cuyos bytes fueron sobrescritos o mezclados
  (`ub.invalid_pointer`);
- usar un puntero a una variable local después de terminar su ámbito
  (`ub.dangling_pointer`);
- escribir en una cadena literal (`ub.string_literal_write`) o en un objeto
  `const` (`ub.const_write`);
- solapamiento entre origen y destino en `memcpy`, `strcpy`, `strncpy`, `strcat`
  o `strncat` (`ub.overlapping_copy`);
- usar el valor de la llamada a una función que terminó sin `return`, salvo
  `main` (`ub.missing_return`);
- un argumento de `printf` que no encaja con su conversión
  (`ub.format_mismatch`), menos argumentos que conversiones
  (`ub.format_missing_argument`), y una conversión mal formada como `%y`
  (`ub.format_invalid`). Antes se escribe el texto previo a la conversión.

La salida escrita antes de un diagnóstico siempre se queda en la consola.
