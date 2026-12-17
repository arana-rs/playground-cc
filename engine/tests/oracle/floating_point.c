#include <stdio.h>

int main(void) {
  /* FLT_EVAL_METHOD == 0: float operations stay in float precision. */
  float f1 = 1.0f;
  float f2 = 1e-8f;
  float fsum = f1 + f2;
  double dsum = 1.0 + 1e-8;
  printf("%d %d\n", fsum == 1.0f, dsum > 1.0);

  /* Single-rounding decimal float constant (1 + 2^-24 + 2^-55). */
  float fround = 1.000000059604644803146242646635f;
  printf("%a\n", (double)fround);

  /* Hex float literals and float/double ++ / -- / compound assignment. */
  double hx = 0x1.8p+1;
  float hf = 0x1.4p+2f;
  hf++;
  hx--;
  int acc = 5;
  acc += 2.75;
  printf("%.1f %.1f %d\n", (double)hf, hx, acc);

  /* Direct bigint->float conversion without double rounding (2^54 + 2^30 + 1). */
  long long big = (1LL << 54) + (1LL << 30) + 1LL;
  long long tie = (1LL << 54) + (1LL << 30);
  printf("%a %a\n", (double)(float)big, (double)(float)tie);

  /* Float->int conversions near 64-bit boundaries and negative fractions. */
  printf("%ld %llu %u\n", (long)9223372036854774784.0, (unsigned long long)18446744073709549568.0, (unsigned int)-0.9);

  /* -0.0, +/-Infinity, and _Bool. */
  double zero = 0.0;
  double neg_zero = -zero;
  double pinf = 1.0 / zero;
  double ninf = -1.0 / zero;
  printf("%g %g %f %F %d %d\n", zero, neg_zero, pinf, ninf, (int)(_Bool)neg_zero, (int)(_Bool)pinf);
  return 0;
}
