#include <stdint.h>
#include <stdio.h>

#define ZERO() 42
#define OBJ (10 + 5)
#define ADD(a, b) ((a) + (b))
#define WRAP(x) [x]

#define STR(x) #x
#define XSTR(x) STR(x)
#define VAL 7

#define GLUE(a, b) a ## b
#define XGLUE(a, b) GLUE(a, b)
#define CHAIN(a, b, c) a ## b ## c
#define PASTE_EXPR(a, b) a ## b

#define ALL(...) #__VA_ARGS__
#define FIRST_AND_STR(a, ...) ((a) + (int)sizeof(#__VA_ARGS__))

#define EMPTY
#define DEFER(id) id EMPTY
#define EXPAND(...) __VA_ARGS__
#define ONE() 1

#define SELF(x) (x)
#define SHOW_SELF(x) #x

#define ID(x) x
#define MUL2(x) ((x) * 2)

#define GET_LINE() __LINE__

int main(void) {
  int xy = 13;
  int ab = 29;

  printf("zero=%d obj=%d add=%d\n",
         ZERO( ),
         OBJ,
         ADD(1 + 2,
             3 + 4));

  int ADD = 99;
  printf("name=%d\n", ADD);

  printf("str=%s xstr=%s empty=[%s]\n",
         STR(a   +   "hi"),
         XSTR(VAL),
         STR());

  printf("glue=%d xglue=%d chain=%d paste=%d\n",
         GLUE(x, y),
         XGLUE(a, b),
         CHAIN(1, , 2),
         PASTE_EXPR(1 + a, b + 2));

  printf("all=[%s] all_empty=[%s] va=%d\n",
         ALL(1, 2, 3),
         ALL(),
         FIRST_AND_STR(5,));

  printf("defer=%d self=%s nested=%d\n",
         EXPAND(DEFER(ONE)()),
         SHOW_SELF(SELF(1)),
         ID(MUL2)(6));

#if ADD_COND_TEST == 0
#define ADD_COND(x, y) ((x) * (y))
#endif
#if ADD_COND(3, 4) == 12
  puts("if-fn-macro-ok");
#endif

  printf("c=%d,%d,%d,%ld,%u,%u,%u,%lu,%ld,%lu\n",
         (int)INT8_C(1),
         (int)INT16_C(2),
         (int)INT32_C(3),
         (long)INT64_C(4),
         (unsigned int)UINT8_C(5),
         (unsigned int)UINT16_C(6),
         (unsigned int)UINT32_C(7),
         (unsigned long)UINT64_C(8),
         (long)INTMAX_C(9),
         (unsigned long)UINTMAX_C(10));
  printf("sz=%zu,%zu,%zu,%zu,%zu,%zu\n",
         sizeof(INT32_C(1)),
         sizeof(INT64_C(1)),
         sizeof(UINT32_C(1)),
         sizeof(UINT64_C(1)),
         sizeof(INTMAX_C(1)),
         sizeof(UINTMAX_C(1)));
  printf("u=%d\n", (UINT32_C(0) - 1) > 0 ? 1 : 0);

  printf("stdc=%d ver=%ld hosted=%d line=%d,%d\n",
         __STDC__,
         __STDC_VERSION__,
         __STDC_HOSTED__,
         __LINE__,
         GET_LINE());

  return 0;
}
