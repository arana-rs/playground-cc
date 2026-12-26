#include <limits.h>
#include <stdio.h>
#include <time.h>

int main(void) {
  double (*dt)(time_t, time_t) = difftime;
  time_t *p = NULL;
  time_t big = (1L << 53);

  printf("sizes %zu %zu %zu\n", sizeof(time_t), sizeof(clock_t), sizeof(size_t));
  printf("cps %ld null %d\n", CLOCKS_PER_SEC, p == NULL);
  printf("normal %a\n", difftime(100, 25));
  printf("neg %a\n", difftime(25, 100));
  printf("zero %a\n", difftime(42, 42));
  printf("fp %a\n", dt(10, 3));
  printf("maxmin %a\n", difftime(LONG_MAX, LONG_MIN));
  printf("minmax %a\n", difftime(LONG_MIN, LONG_MAX));
  printf("round %a\n", difftime(big + 3, big + 1));
  return 0;
}
