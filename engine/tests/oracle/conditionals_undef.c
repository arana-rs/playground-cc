#include <stdio.h>

#define VAL 10
#ifdef VAL
#undef VAL
#endif
#define VAL 20

#undef NEVER_DEFINED_MACRO

#undef EOF
#define EOF (-2)

#ifndef GUARD_TEST_H
#define GUARD_TEST_H
#define GUARD_OK 1
#endif

int main(void) {
  printf("val=%d eof=%d guard=%d\n", VAL, EOF, GUARD_OK);

#if 0
  this is not valid C at all @@@
#error should be skipped
#elif defined(MISSING_MACRO)
  puts("wrong1");
#elif defined VAL && VAL == 20
  puts("elif-ok");
#elif 1 / 0
  puts("wrong2");
#else
  puts("wrong3");
#endif

#if 0
#if 1
  puts("nested-skip");
#else
  puts("nested-skip2");
#endif
#else
  puts("outer-else");
#endif

#if UNKNOWN_IDENT == 0 && 'A' == 65
  puts("ident-char-ok");
#endif

#if -0x80000000 < 0
  puts("signed-ok");
#endif
#if -0x80000000U > 0
  puts("unsigned-ok");
#endif
#if -0x8000000000000000 > 0
  puts("big-unsigned-ok");
#endif
#if ((1 ? 0 : 1U) - 1) > 0
  puts("ternary-unsigned-ok");
#endif
#if (0 && (1 / 0)) == 0 && (1 ? 1 : (1 / 0)) == 1
  puts("short-circuit-ok");
#endif

#if ((0x55 & 0x0f) == 5) && ((1 << 4) == 16) && ((32 >> 2) == 8) && ((~0U) > 0)
  puts("bitwise-ok");
#endif

  return 0;
}
