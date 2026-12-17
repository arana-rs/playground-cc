#include <float.h>
#include <limits.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

_Static_assert(sizeof(size_t) == 8 && sizeof(ptrdiff_t) == 8 && sizeof(wchar_t) == 4, "stddef");
_Static_assert(sizeof(int8_t) == 1 && sizeof(int16_t) == 2 && sizeof(int32_t) == 4 && sizeof(int64_t) == 8, "stdint");
_Static_assert(FLT_EVAL_METHOD == 0 && FLT_RADIX == 2 && DECIMAL_DIG == 21, "float");

int main(void) {
  bool b = true;
  bool f = false;
  printf("%d %d %d\n", (int)b, (int)f, __bool_true_false_are_defined);
  printf("%d %d %d %d %u %ld %lu %lld %llu\n",
         CHAR_BIT, SCHAR_MIN, CHAR_MAX, INT_MIN, UINT_MAX, LONG_MIN, ULONG_MAX, LLONG_MAX, ULLONG_MAX);
  int32_t a = INT32_MIN;
  uint64_t u = UINT64_MAX;
  int_fast16_t fi = INT_FAST16_MAX;
  size_t sz = SIZE_MAX;
  ptrdiff_t pd = PTRDIFF_MIN;
  printf("%d %llu %ld %zu %td %u %d\n", a, (unsigned long long)u, fi, sz, pd, WINT_MAX, WCHAR_MIN);
  printf("%d %d %d %a %a %a %a\n",
         FLT_MANT_DIG, DBL_MANT_DIG, DBL_DECIMAL_DIG,
         (double)FLT_EPSILON, DBL_EPSILON, (double)FLT_TRUE_MIN, DBL_TRUE_MIN);

  int size_t = 99;
  printf("%d\n", (size_t) + 1);
  return 0;
}
