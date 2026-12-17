---
title: Diagnósticos
description: Cada diagnóstico que puede mostrar playground-cc 0.3, y qué significa.
sidebar:
  order: 4
---

Cuando un programa no puede ejecutarse, o se detiene, la consola muestra un diagnóstico: su mensaje, la línea y la columna a las que apunta (al elegirlas, el editor va ahí) y, durante la ejecución, la pila de llamadas. El editor marca el mismo lugar.

En los mensajes de abajo, una palabra entre llaves representa un detalle de tu programa: un nombre, un tipo, una conversión o un límite. Cada diagnóstico tiene además un código, que se muestra aquí y es el mismo en todos los idiomas.

## Sintaxis

El texto no es C válido. Detienen el programa antes de que empiece.

| Código | Mensaje |
|---|---|
| `syntax.unterminated_comment` | Este comentario no termina: falta «*/». |
| `syntax.unterminated_char` | A esta constante de carácter le falta la «'» de cierre. |
| `syntax.unterminated_string` | A esta cadena le falta la «"» de cierre. |
| `syntax.stray_character` | El carácter «{character}» no puede ir aquí. |
| `syntax.invalid_identifier_character` | El carácter «{character}» no está permitido aquí en un nombre. |
| `syntax.invalid_ucn` | Nombre de carácter universal no válido: «{ucn}». |
| `syntax.invalid_escape` | Secuencia de escape desconocida: «{escape}». |
| `syntax.escape_out_of_range` | La secuencia de escape «{escape}» no cabe en un byte. |
| `syntax.empty_char_constant` | Constante de carácter vacía. |
| `syntax.invalid_number` | Número no válido: «{number}». |
| `syntax.constant_too_large` | La constante «{number}» es demasiado grande. |
| `syntax.invalid_directive` | Directiva desconocida: «#{directive}». |
| `syntax.invalid_include` | «#include» necesita el nombre de una cabecera, como <stdio.h>. |
| `syntax.extra_tokens` | Sobra texto al final de «#{directive}». |
| `syntax.directive_whitespace` | Un salto de página o una tabulación vertical no pueden ir dentro de una directiva. |
| `syntax.define_whitespace` | «#define» necesita un espacio entre el nombre de la macro y su reemplazo. |
| `syntax.macro_redefined` | La macro «{name}» se vuelve a definir con otro valor. |
| `syntax.invalid_paste` | Uso no válido de «##» en «#define». |
| `syntax.expected_token` | Se esperaba «{token}». |
| `syntax.expected_expression` | Se esperaba una expresión. |
| `syntax.expected_identifier` | Se esperaba un nombre. |
| `syntax.expected_string` | Se esperaba una cadena literal. |
| `syntax.expected_type` | Se esperaba un tipo. |
| `syntax.expected_declaration` | Se esperaba una declaración. |
| `syntax.expected_statement` | Aquí no puede ir una declaración, solo una sentencia. |
| `syntax.invalid_type_specifiers` | Combinación de especificadores de tipo no válida en esta declaración. |
| `syntax.invalid_storage_class` | «static» no está permitido aquí. |
| `syntax.empty_declaration` | Esta declaración no declara nada. |
| `syntax.break_outside_loop` | «break» fuera de un bucle o de un «switch». |
| `syntax.continue_outside_loop` | «continue» fuera de un bucle. |
| `syntax.case_outside_switch` | «case» o «default» fuera de un «switch». |
| `syntax.duplicate_default` | Un segundo «default» en el mismo «switch». |
| `syntax.for_declaration` | No se puede declarar una función en un «for». |

## Nombres

Falta un nombre, se repite o se usa donde C no lo permite. Antes de la ejecución.

| Código | Mensaje |
|---|---|
| `name.undeclared` | «{name}» no está declarado. |
| `name.redefined` | «{name}» ya está declarado. |
| `name.unnamed_parameter` | Un parámetro de la definición de una función necesita un nombre. |
| `name.undefined_function` | Se llama a la función «{name}», pero no está definida. |
| `name.missing_main` | El programa no tiene función «main». |

## Tipos

Un valor, una llamada o una declaración no encaja con los tipos que pide C. Antes de la ejecución.

| Código | Mensaje |
|---|---|
| `type.void_object` | La variable «{name}» no puede ser de tipo «void». |
| `type.void_value` | Una expresión «void» no tiene un valor que usar. |
| `type.not_assignable` | No se puede asignar, incrementar ni decrementar este valor: no es modificable. |
| `type.const_assign` | No se puede modificar la variable «const» «{name}». |
| `type.expected_integer` | Se esperaba un entero, no «{type}». |
| `type.invalid_sizeof` | No se puede aplicar «{operator}» a este tipo. |
| `type.static_assert` | Falló la aserción estática: {message} |
| `type.not_pointer` | No se puede desreferenciar ni indexar el tipo «{type}». |
| `type.not_addressable` | No se puede tomar la dirección de esta expresión. |
| `type.incomplete_type` | El tipo «{type}» está incompleto aquí. |
| `type.invalid_array_size` | El tamaño de un array no puede ser negativo. |
| `type.invalid_array_element` | Un array no puede tener elementos de tipo «{type}». |
| `type.function_returning_array` | «{name}» no puede devolver un array. |
| `type.incompatible_types` | Tipos incompatibles: no se puede usar «{from}» como «{to}». |
| `type.invalid_operands` | Operandos no válidos para el operador «{operator}». |
| `type.not_callable` | Solo se puede llamar a una función. |
| `type.too_few_arguments` | Faltan argumentos en la llamada a «{function}». |
| `type.too_many_arguments` | Sobran argumentos en la llamada a «{function}». |
| `type.argument_type` | El argumento {position} de «{function}» es de un tipo incorrecto. |
| `type.return_value_in_void` | «{function}» devuelve «void», así que su «return» no puede llevar un valor. |
| `type.missing_return_value` | «{function}» devuelve un valor, así que su «return» no puede estar vacío. |
| `type.conflicting_types` | «{name}» se declara otra vez con otro tipo. |
| `type.invalid_void_parameter` | «void» solo puede ser la lista de parámetros entera. |
| `type.function_returning_function` | «{name}» no puede devolver una función. |
| `type.invalid_initializer` | Este inicializador no sirve para lo que inicializa. |
| `type.invalid_main` | «main» debe ser «int main(void)», «int main()» o «int main(int argc, char *argv[])». |
| `type.not_constant` | Esta expresión debe ser una expresión constante. |
| `type.constant_overflow` | Esta expresión constante desborda o queda fuera de rango. |
| `type.duplicate_case` | Dos etiquetas «case» con el valor {value}. |

## Directivas

Una directiva `#error` detiene el programa antes de que empiece, con su texto.

| Código | Mensaje |
|---|---|
| `directive.error` | #error {message} |

## No admitido

C válido que esta versión no ejecuta: una construcción, una cabecera, una función de la biblioteca o una conversión de `printf` fuera del subconjunto ([el C que acepta](../language/)).

| Código | Mensaje |
|---|---|
| `unsupported.function` | La función «{name}» no está admitida. |
| `unsupported.conversion` | La conversión «{conversion}» no está admitida. |
| `unsupported.construct` | No admitido: {construct}. |
| `unsupported.header` | La cabecera «{header}» no está admitida. |

## Comportamiento indefinido

El programa hizo algo que C deja sin definir. Compilado de forma nativa podría imprimir cualquier cosa, fallar o parecer que funciona; el playground lo detiene ahí, durante la ejecución, con la pila de llamadas.

| Código | Mensaje |
|---|---|
| `ub.division_by_zero` | División por cero. |
| `ub.signed_overflow` | Desbordamiento: el resultado no cabe en «{type}». |
| `ub.invalid_shift` | Desplazamiento no válido para el tipo «{type}». |
| `ub.float_conversion` | El valor en coma flotante no cabe en «{type}». |
| `ub.uninitialized_read` | Se lee «{name}» antes de que tenga un valor. |
| `ub.unsequenced` | «{name}» se modifica y se vuelve a usar sin un punto de secuencia entre medias. |
| `ub.out_of_bounds` | Acceso fuera de límites en «{name}»: el desplazamiento {offset} queda fuera de {size} bytes. |
| `ub.null_dereference` | Desreferencia de puntero nulo o aritmética no válida sobre NULL. |
| `ub.invalid_pointer` | Uso de un puntero no válido. |
| `ub.dangling_pointer` | Uso de un puntero a «{name}» después de terminar su tiempo de vida. |
| `ub.string_literal_write` | No se puede escribir en una cadena literal. |
| `ub.const_write` | No se puede escribir en el objeto «const» «{name}». |
| `ub.overlapping_copy` | El origen y el destino se solapan en «{function}». |
| `ub.missing_return` | «{function}» terminó sin «return», pero se usa su valor. |
| `ub.format_mismatch` | «{conversion}» no admite un argumento de tipo «{type}». |
| `ub.format_missing_argument` | «{conversion}» no tiene argumento. |
| `ub.format_invalid` | «{conversion}» no es una conversión válida. |

## Límites

El programa, o su código, superó uno de los [límites de ejecución](../limits/).

| Código | Mensaje |
|---|---|
| `limit.static_data` | Los datos globales y las cadenas superan su límite de {limit} bytes. |
| `limit.stack` | Desbordamiento de pila: esta llamada no cabe en la pila de {limit} bytes. |
| `limit.output` | La salida llegó a su límite de {limit} bytes. |
| `limit.source` | El código supera su límite de {limit} bytes. |
| `limit.steps` | El programa agotó sus {limit} pasos. |
| `limit.nesting` | Anidado más allá del límite de {limit} niveles. |

## Error interno

Un fallo del playground, nunca de tu programa. Recarga la página e inténtalo de nuevo.

| Código | Mensaje |
|---|---|
| `engine.internal` | Error interno del playground, no de tu programa. Recarga la página e inténtalo de nuevo. |
