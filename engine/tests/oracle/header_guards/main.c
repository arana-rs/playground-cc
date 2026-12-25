#include "stdio.h"
#include "base.h"
#include "base.h"
#include "derived.h"
#include "derived.h"

int main(void) {
  Pair p = { 12, 30 };
  printf("sum=%d double=%d\n", PAIR_SUM(p), PAIR_DOUBLE(p));
  return 0;
}
